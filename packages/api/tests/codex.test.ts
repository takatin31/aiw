import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCodexArgs, interpretCodex, runCodex } from '../src/providers/codex.js';
import type { AgentTask } from '../src/providers/agent.js';
import { findAdapter } from '../src/config/adapters.js';

let dossier: string;

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'aiw-codex-'));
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

/** Un faux `codex` qui imite le JSONL de la vraie commande. */
function fauxCodex(corps: string): string {
  const script = join(dossier, 'faux-codex.mjs');
  writeFileSync(
    script,
    `const argv = process.argv.slice(2);
let entrée = '';
process.stdin.on('data', (d) => (entrée += d));
process.stdin.on('end', () => { ${corps} });
`,
  );
  return `node ${JSON.stringify(script)}`;
}

describe('construction de l’invocation', () => {
  it('demande le flux JSONL en mode non interactif', () => {
    const args = buildCodexArgs(tache());
    expect(args.slice(0, 3)).toEqual(['exec', '--json', '--skip-git-repo-check']);
  });

  it('place « - » en dernier pour lire le prompt sur l’entrée standard', () => {
    // Une ligne de commande Windows casse à 8190 caractères : un prompt
    // d'implémentation la dépasse dès que le ticket a du contexte.
    expect(buildCodexArgs(tache()).at(-1)).toBe('-');
  });

  it('enferme le juge en lecture seule', () => {
    // Un juge qui répare ce qu'il devait évaluer rendrait son verdict vide de
    // sens. Le bac à sable le lui interdit, en plus du prompt.
    const args = buildCodexArgs(tache({ role: 'review', allowWrite: false }));

    expect(args).toContain('read-only');
    expect(args).not.toContain('workspace-write');
    expect(args).not.toContain('--approve-for-me');
  });

  it('ouvre l’écriture au seul espace de travail', () => {
    // Plus étroit que de tout désactiver, et suffisant : le worktree est
    // jetable et le diff est vérifié ensuite.
    const args = buildCodexArgs(tache());

    expect(args).toContain('workspace-write');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('travaille dans le worktree du ticket', () => {
    const args = buildCodexArgs(tache());
    expect(args).toContain('--cd');
    expect(args).toContain(dossier);
  });
});

describe('lecture du flux', () => {
  it('lit un tour réussi', () => {
    // Forme observée sur codex-cli 0.147.0.
    const sortie = [
      JSON.stringify({ type: 'thread.started', thread_id: '01a02aaa-bdab-7d22' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'item_0', type: 'agent_message', text: 'Travail terminé.' },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 14644, cached_input_tokens: 11008, output_tokens: 7 },
      }),
    ].join('\n');

    const result = interpretCodex(sortie, '', 1200);

    expect(result.ok).toBe(true);
    expect(result.text).toBe('Travail terminé.');
    expect(result.sessionId).toBe('01a02aaa-bdab-7d22');
    expect(result.usage.inputTokens).toBe(14644);
    expect(result.usage.cachedTokens).toBe(11008);
    // Forfait : aucun montant n'est rapporté, et en inventer un serait pire.
    expect(result.usage.apiEquivalentUsd).toBeNull();
  });

  it('garde le DERNIER message de l’agent', () => {
    const sortie = [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'premier' } }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'dernier' } }),
      JSON.stringify({ type: 'turn.completed', usage: {} }),
    ].join('\n');

    expect(interpretCodex(sortie, '', 100).text).toBe('dernier');
  });

  it('échoue quand le tour ne s’est jamais terminé', () => {
    // Un flux coupé en route n'est pas un succès, même si un message a transité.
    const sortie = [
      JSON.stringify({ type: 'thread.started', thread_id: 'x' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'à moitié' } }),
    ].join('\n');

    expect(interpretCodex(sortie, '', 100).ok).toBe(false);
  });

  it('remonte une erreur du flux', () => {
    const sortie = [
      JSON.stringify({ type: 'turn.failed', error: { message: 'le modèle a refusé' } }),
      JSON.stringify({ type: 'turn.completed', usage: {} }),
    ].join('\n');

    const result = interpretCodex(sortie, '', 100);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/a refusé/);
  });

  it('reconnaît un quota épuisé', () => {
    // L'information ne vient que d'un run raté : aucun contrôle de santé ne
    // voit un forfait vide.
    const result = interpretCodex('', 'Error: usage limit reached for this account', 100);

    expect(result.exhausted).toBe(true);
    expect(result.ok).toBe(false);
  });

  it('ignore les lignes illisibles au lieu d’échouer', () => {
    // Le flux mêle des types qu'on ne connaît pas tous : une ligne étrangère
    // ne doit pas faire échouer un run réussi.
    const sortie = [
      'ceci n’est pas du JSON',
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fini' } }),
      JSON.stringify({ type: 'turn.completed', usage: {} }),
    ].join('\n');

    const result = interpretCodex(sortie, '', 100);
    expect(result.ok).toBe(true);
    expect(result.text).toBe('fini');
  });

  it('masque les secrets de la sortie d’erreur', () => {
    const result = interpretCodex('', 'OPENAI_API_KEY=sk-proj-abcdefghijklmnop', 100);
    expect(result.error).not.toMatch(/sk-proj-abcdefghijklmnop/);
  });
});

describe('exécution de bout en bout', () => {
  it('envoie le prompt par l’entrée standard', async () => {
    const commande = fauxCodex(
      `process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: entrée } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: {} }) + '\\n');`,
    );

    const result = await runCodex(tache({ prompt: 'PROMPT-TÉMOIN' }), undefined, {
      command: commande,
    });

    expect(result.ok).toBe(true);
    expect(result.text).toBe('PROMPT-TÉMOIN');
  });

  it('transmet un prompt qu’aucune ligne de commande n’accepterait', async () => {
    const long = 'x'.repeat(20_000);
    const commande = fauxCodex(
      `process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: String(entrée.length) } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: {} }) + '\\n');`,
    );

    const result = await runCodex(tache({ prompt: long }), undefined, { command: commande });
    expect(result.text).toBe('20000');
  });

  it('joint le prompt système au prompt', async () => {
    const commande = fauxCodex(
      `process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: entrée } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: {} }) + '\\n');`,
    );

    const result = await runCodex(
      tache({ systemPrompt: 'TU-ES-UN-JUGE', prompt: 'VOICI-LE-DIFF' }),
      undefined,
      { command: commande },
    );

    expect(result.text).toMatch(/TU-ES-UN-JUGE/);
    expect(result.text).toMatch(/VOICI-LE-DIFF/);
  });

  it('rend un échec quand l’exécutable est introuvable', async () => {
    const result = await runCodex(tache(), undefined, { command: 'codex-qui-nexiste-pas' });
    expect(result.ok).toBe(false);
  });
});

describe('place au catalogue', () => {
  it('sait produire une image, contrairement aux autres', () => {
    // C'est la raison de sa présence : ni Claude Code ni Antigravity n'exposent
    // la génération d'images en ligne de commande sur cette machine.
    const codex = findAdapter('codex-cli')!;

    expect(codex.capabilities).toContain('IMAGE_GENERATION');
    expect(findAdapter('claude-code')!.capabilities).not.toContain('IMAGE_GENERATION');
    expect(findAdapter('antigravity')!.capabilities).not.toContain('IMAGE_GENERATION');
  });

  it('reste rattaché à son éditeur', () => {
    expect(findAdapter('codex-cli')!.vendor).toBe('openai');
  });
});
