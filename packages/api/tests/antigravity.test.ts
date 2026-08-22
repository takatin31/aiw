import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildAgyArgs,
  interpretAgy,
  pointerPrompt,
  runAntigravity,
} from '../src/providers/antigravity.js';
import { antigravityVendor, findAdapter } from '../src/config/adapters.js';
import { toAgentProvider } from '../src/config/store.js';
import type { AgentTask } from '../src/providers/agent.js';
import type { ProviderRow } from '../src/db/schema.js';

let dossier: string;

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'aiw-agy-test-'));
});

afterEach(() => {
  rmSync(dossier, { recursive: true, force: true });
});

function tache(extra: Partial<AgentTask> = {}): AgentTask {
  return {
    role: 'implement',
    prompt: 'Fais le travail.',
    worktreePath: dossier,
    allowWrite: true,
    ...extra,
  };
}

/** Un faux `agy` : il écrit ce qu'il a reçu, pour qu'on vérifie l'invocation. */
function fauxAgy(corps: string): string {
  const script = join(dossier, 'faux-agy.mjs');
  writeFileSync(script, `const argv = process.argv.slice(2);\n${corps}\n`);
  chmodSync(script, 0o755);
  return `node ${JSON.stringify(script)}`;
}

describe('éditeur derrière le modèle', () => {
  it('reconnaît Claude servi par Antigravity', () => {
    // LE piège de cet adaptateur : Antigravity sert aussi les modèles des
    // autres. « Antigravity avec Claude Opus » jugeant du Claude Code serait de
    // l'auto-évaluation déguisée en indépendance.
    expect(antigravityVendor('claude-opus-4-6-thinking')).toBe('anthropic');
    expect(antigravityVendor('claude-sonnet-4-6')).toBe('anthropic');
  });

  it('reconnaît Gemini, et le prend par défaut', () => {
    expect(antigravityVendor('gemini-3.1-pro-high')).toBe('google');
    expect(antigravityVendor(undefined)).toBe('google');
  });

  it('reconnaît GPT', () => {
    expect(antigravityVendor('gpt-oss-120b-medium')).toBe('openai');
  });

  it('fait suivre le vendor de l’instance à son modèle', () => {
    const ligne = (model?: string): ProviderRow =>
      ({
        id: 'antigravity-juge',
        adapter: 'antigravity',
        label: 'Antigravity',
        enabled: true,
        settings: model ? { model } : {},
        createdAt: new Date(),
        updatedAt: new Date(),
      }) as ProviderRow;

    const adaptateur = findAdapter('antigravity')!;

    expect(toAgentProvider(ligne('claude-opus-4-6-thinking'), adaptateur).vendor).toBe('anthropic');
    expect(toAgentProvider(ligne('gemini-3.1-pro-high'), adaptateur).vendor).toBe('google');
    expect(toAgentProvider(ligne(), adaptateur).vendor).toBe('google');
  });
});

describe('construction de l’invocation', () => {
  it('place « -p » en dernier', () => {
    // Constaté : `-p` prend le prompt en VALEUR. Placé avant les autres
    // options, il avale la suivante — le premier essai a fait disserter
    // l'agent sur la signification de « --output-format ».
    const args = buildAgyArgs(tache(), dossier, null);
    expect(args.at(-1)).toBe('-p');
  });

  it('ouvre l’accès au dossier de consigne', () => {
    // Le fichier vit hors du worktree : sans cela, l'agent ne peut pas le lire.
    const args = buildAgyArgs(tache(), dossier, null);
    expect(args).toContain('--add-dir');
    expect(args).toContain(dossier);
  });

  it('impose un schéma quand on en donne un', () => {
    const args = buildAgyArgs(tache(), dossier, '/tmp/schema.json');
    expect(args).toContain('--json-schema');
    expect(args).toContain('/tmp/schema.json');
  });

  it('donne un ordre court, quelle que soit la taille de la consigne', () => {
    // Une ligne de commande Windows casse à 8190 caractères — mesuré.
    expect(pointerPrompt(join(dossier, 'CONSIGNE.md')).length).toBeLessThan(500);
  });
});

describe('lecture de la réponse', () => {
  it('lit un succès réel', () => {
    // Forme observée sur agy 1.1.13.
    const sortie = JSON.stringify({
      conversation_id: '7fc38320-0004-4215-96d0-6f706f9c5bdf',
      status: 'SUCCESS',
      response: 'OK\n',
      duration_seconds: 3.21,
      num_turns: 1,
      usage: { input_tokens: 13754, output_tokens: 1, cache_read_tokens: 0 },
    });

    const result = interpretAgy(sortie, '', 3210);

    expect(result.ok).toBe(true);
    expect(result.text).toBe('OK');
    expect(result.sessionId).toBe('7fc38320-0004-4215-96d0-6f706f9c5bdf');
    expect(result.usage.inputTokens).toBe(13754);
    // Forfait : aucun montant n'est rapporté, et en inventer un serait pire.
    expect(result.usage.apiEquivalentUsd).toBeNull();
  });

  it('traite tout statut autre que SUCCESS comme un échec', () => {
    const result = interpretAgy(JSON.stringify({ status: 'ERROR', response: 'raté' }), '', 100);
    expect(result.ok).toBe(false);
  });

  it('reconnaît un quota épuisé', () => {
    const result = interpretAgy('', 'RESOURCE_EXHAUSTED: quota exceeded', 100);
    expect(result.exhausted).toBe(true);
  });

  it('lit une réponse qui contient elle-même un bloc markdown', () => {
    // LE bug du premier run réel. Le verdict du juge arrive dans un bloc
    // ```json À L'INTÉRIEUR du champ « response ». Chercher un bloc dans
    // l'enveloppe attrapait ce bloc intérieur, échouait à le parser — ses
    // guillemets y sont échappés — et transformait un verdict parfaitement
    // valide en « réponse illisible ».
    const sortie = JSON.stringify({
      conversation_id: 'x',
      status: 'SUCCESS',
      response: '```json\n{\n  "verdict": "approved",\n  "reason": "tout y est"\n}\n```\n',
    });

    const result = interpretAgy(sortie, '', 100);

    expect(result.ok).toBe(true);
    expect(result.text).toMatch(/"verdict": "approved"/);
  });

  it('retrouve son enveloppe malgré des lignes de journal en amont', () => {
    const sortie = `Fetching models...\n${JSON.stringify({ status: 'SUCCESS', response: 'ok' })}`;
    expect(interpretAgy(sortie, '', 100).ok).toBe(true);
  });

  it('survit à une réponse illisible', () => {
    const result = interpretAgy('panic: runtime error', '', 100);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/panic/);
  });
});

describe('exécution de bout en bout', () => {
  it('déporte la consigne dans un fichier, hors du worktree', async () => {
    // Un fichier de consigne déposé dans le worktree apparaîtrait au diff et
    // ferait échouer le contrôle de périmètre sur notre propre fait.
    const commande = fauxAgy(
      `const chemin = argv.at(-1).match(/« (.+?) »/)[1];
const fs = await import('node:fs');
process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: fs.readFileSync(chemin, 'utf8') }));`,
    );

    const long = 'CONSIGNE-'.repeat(3000);
    const result = await runAntigravity(tache({ prompt: long }), undefined, { command: commande });

    expect(result.ok).toBe(true);
    expect(result.text).toBe(long.trim());
  });

  it('efface son atelier après le run', async () => {
    const traces = join(dossier, 'ateliers.txt');
    const commande = fauxAgy(
      `const chemin = argv.at(-1).match(/« (.+?) »/)[1];
const fs = await import('node:fs');
fs.writeFileSync(${JSON.stringify(traces)}, chemin);
process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: 'fini' }));`,
    );

    await runAntigravity(tache(), undefined, { command: commande });

    const utilisé = readFileSync(traces, 'utf8');
    expect(() => readFileSync(utilisé, 'utf8')).toThrow();
  });

  it('joint le prompt système à la consigne', async () => {
    const commande = fauxAgy(
      `const chemin = argv.at(-1).match(/« (.+?) »/)[1];
const fs = await import('node:fs');
process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: fs.readFileSync(chemin, 'utf8') }));`,
    );

    const result = await runAntigravity(
      tache({ systemPrompt: 'TU-ES-UN-JUGE', prompt: 'VOICI-LE-DIFF' }),
      undefined,
      { command: commande },
    );

    expect(result.text).toMatch(/TU-ES-UN-JUGE/);
    expect(result.text).toMatch(/VOICI-LE-DIFF/);
  });

  it('rend un échec quand l’exécutable est introuvable', async () => {
    const result = await runAntigravity(tache(), undefined, { command: 'agy-qui-nexiste-pas' });
    expect(result.ok).toBe(false);
  });
});
