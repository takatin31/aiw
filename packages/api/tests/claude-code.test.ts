import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildClaudeArgs,
  interpretClaude,
  quoteArg,
  runClaudeCode,
} from '../src/providers/claude-code.js';
import type { AgentTask } from '../src/providers/agent.js';

let dossier: string;

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'aiw-claude-'));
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

/**
 * Un faux `claude` qui imite la vraie sortie.
 *
 * Les cas qui comptent — quota épuisé, plantage, JSON illisible — ne se
 * provoquent pas à la demande sur le vrai outil, et les provoquer coûterait du
 * quota à chaque exécution de la suite.
 */
function fauxClaude(corps: string): string {
  const script = join(dossier, 'faux-claude.mjs');
  writeFileSync(
    script,
    `let entrée = '';
process.stdin.on('data', (d) => (entrée += d));
process.stdin.on('end', () => { ${corps} });
`,
  );
  chmodSync(script, 0o755);

  return `node ${JSON.stringify(script)}`;
}

describe('construction de la commande', () => {
  it('demande une sortie JSON en mode non interactif', () => {
    const args = buildClaudeArgs(tache());
    expect(args.slice(0, 3)).toEqual(['-p', '--output-format', 'json']);
  });

  it('ne laisse au juge que de quoi lire', () => {
    // Un juge qui répare ce qu'il devait évaluer rendrait son propre verdict
    // vide de sens.
    const args = buildClaudeArgs(tache({ role: 'review', allowWrite: false }));

    expect(args).toContain('--allowedTools');
    expect(args).toContain('Read');
    expect(args).not.toContain('Edit');
    expect(args).not.toContain('Write');
  });

  it('relaie le modèle et le plafond de tours', () => {
    const args = buildClaudeArgs(tache({ model: 'opus', maxTurns: 12 }));

    expect(args).toContain('--model');
    expect(args).toContain('opus');
    expect(args).toContain('--max-turns');
    expect(args).toContain('12');
  });

  it('ne met JAMAIS le prompt dans les arguments', () => {
    // Windows plafonne une ligne de commande à 8191 caractères : un prompt
    // d'implémentation la dépasse dès que le ticket a du contexte.
    const long = 'x'.repeat(20_000);
    const args = buildClaudeArgs(tache({ prompt: long }));

    expect(args.join(' ')).not.toContain(long);
    expect(args.join(' ').length).toBeLessThan(2_000);
  });
});

describe('échappement des arguments', () => {
  it('protège un chemin qui contient une espace', () => {
    // Sans quotes, « C:\\Mes Projets\\dépôt » couperait la commande en deux.
    const quoté = quoteArg('C:\\Mes Projets\\dépôt');
    expect(quoté.startsWith('"') || quoté.startsWith("'")).toBe(true);
  });

  it('laisse tranquille ce qui n’en a pas besoin', () => {
    expect(quoteArg('--output-format')).toBe('--output-format');
    expect(quoteArg('json')).toBe('json');
  });
});

describe('lecture de la sortie', () => {
  it('lit un succès réel', () => {
    // Forme observée sur claude 2.1.226.
    const sortie = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Travail terminé.',
      session_id: '40e91256-3e59-4b25-af5f-5f4b4ff5981c',
      total_cost_usd: 0.25,
      usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 0 },
    });

    const result = interpretClaude(sortie, '', 1800);

    expect(result.ok).toBe(true);
    expect(result.text).toBe('Travail terminé.');
    expect(result.sessionId).toBe('40e91256-3e59-4b25-af5f-5f4b4ff5981c');
    expect(result.usage.apiEquivalentUsd).toBe(0.25);
    expect(result.usage.inputTokens).toBe(2);
  });

  it('reconnaît un quota épuisé', () => {
    // L'information ne s'obtient que d'un run raté : aucun contrôle de santé
    // préalable ne voit un forfait vide.
    const sortie = JSON.stringify({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'Claude usage limit reached. Your limit will reset at 3pm.',
    });

    const result = interpretClaude(sortie, '', 500);

    expect(result.exhausted).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('reconnaît un épuisement survenu avant toute sortie JSON', () => {
    // Un refus pour quota arrive souvent avant que l'outil ait produit son JSON.
    const result = interpretClaude('', 'Error: rate limit exceeded, retry later', 200);

    expect(result.exhausted).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('ne crie pas à l’épuisement pour un échec ordinaire', () => {
    // Un motif trop large écarterait un fournisseur en parfait état.
    const sortie = JSON.stringify({
      subtype: 'error',
      is_error: true,
      result: 'Le fichier src/total.ts est introuvable.',
    });

    const result = interpretClaude(sortie, '', 500);

    expect(result.exhausted).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/introuvable/);
  });

  it('survit à une sortie qui n’est pas du JSON', () => {
    const result = interpretClaude('Segmentation fault', '', 100);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Segmentation fault/);
  });

  it('masque les secrets qui traverseraient la sortie', () => {
    const result = interpretClaude('', 'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop', 100);

    expect(result.error).not.toMatch(/sk-ant-api03-abcdefghijklmnop/);
  });

  it('traite « pas de succès » comme un échec, même sans is_error', () => {
    const result = interpretClaude(JSON.stringify({ subtype: 'error_max_turns', result: '' }), '', 100);
    expect(result.ok).toBe(false);
  });
});

describe('exécution de bout en bout', () => {
  it('envoie le prompt par l’entrée standard', async () => {
    // Le point vérifié sur le vrai outil avant d'écrire l'adaptateur.
    const commande = fauxClaude(
      `process.stdout.write(JSON.stringify({ subtype: 'success', is_error: false, result: entrée }));`,
    );

    const result = await runClaudeCode(tache({ prompt: 'PROMPT-TÉMOIN' }), undefined, {
      command: commande,
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe('PROMPT-TÉMOIN');
  });

  it('transmet un prompt qu’aucune ligne de commande n’accepterait', async () => {
    const long = 'x'.repeat(20_000);
    const commande = fauxClaude(
      `process.stdout.write(JSON.stringify({ subtype: 'success', is_error: false, result: String(entrée.length) }));`,
    );

    const result = await runClaudeCode(tache({ prompt: long }), undefined, { command: commande });

    expect(result.text).toBe('20000');
  });

  it('rend un échec quand l’exécutable est introuvable', async () => {
    const result = await runClaudeCode(tache(), undefined, {
      command: 'claude-qui-nexiste-pas-du-tout',
    });

    expect(result.ok).toBe(false);
  });

  it('s’arrête quand on l’abandonne', async () => {
    const commande = fauxClaude('setTimeout(() => {}, 30000);');
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    const result = await runClaudeCode(tache(), undefined, { command: commande }, controller.signal);

    expect(result.durationMs).toBeLessThan(15_000);
    expect(result.ok).toBe(false);
  });

  it('relaie ce qui sort en erreur', async () => {
    const activités: string[] = [];
    const commande = fauxClaude(
      `process.stderr.write('lecture de src/total.ts\\n'); process.stdout.write(JSON.stringify({ subtype: 'success', is_error: false, result: 'fini' }));`,
    );

    await runClaudeCode(tache(), (a) => activités.push(a.text), { command: commande });

    expect(activités.join('\n')).toMatch(/lecture de src\/total\.ts/);
  });
});
