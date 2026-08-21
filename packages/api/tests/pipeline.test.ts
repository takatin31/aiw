import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunRole } from '@aiw/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addWorktree, currentCommit } from '../src/execution/git.js';
import {
  MAX_CORRECTIONS,
  ProviderExhausted,
  runPipeline,
  type PipelineConfig,
  type PipelineTicket,
} from '../src/orchestrator/pipeline.js';
import type { AgentProvider } from '../src/providers/types.js';
import type { AgentResult, AgentTask } from '../src/providers/agent.js';

let racine: string;
let depot: string;
let travail: string;
let base: string;

const TICKET: PipelineTicket = {
  id: 'ticket-1',
  kind: 'code',
  reference: 'PP-1',
  title: 'Vider le panier',
  description: 'Le bouton existe mais ne fait rien.',
  acceptanceCriteria: ['le panier se vide', 'le total repasse à zéro'],
  testIntentions: ['vider un panier à trois articles'],
};

beforeEach(async () => {
  racine = mkdtempSync(join(tmpdir(), 'aiw-pipe-'));
  depot = join(racine, 'depot');

  mkdirSync(join(depot, 'src'), { recursive: true });
  mkdirSync(join(depot, 'tests'), { recursive: true });
  writeFileSync(join(depot, 'src', 'panier.ts'), 'export const vider = () => {};\n');

  const git = (...args: string[]) => execFileSync('git', args, { cwd: depot });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@exemple.fr');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-q', '-m', 'départ');

  travail = join(racine, 'travail');
  base = (await addWorktree(depot, travail, 'ticket/PP-1')).baseCommit;
});

afterEach(() => {
  rmSync(racine, { recursive: true, force: true });
});

/** Écrit dans le worktree, comme le ferait un agent. */
function ecrire(relatif: string, contenu: string): void {
  const chemin = join(travail, relatif);
  mkdirSync(join(chemin, '..'), { recursive: true });
  writeFileSync(chemin, contenu);
}

type Comportement = (task: AgentTask) => void | AgentResult;

/** Un agent scripté : il fait ce qu'on lui dit de faire, pas ce qu'on espère. */
function agent(id: string, vendor: 'anthropic' | 'google', faire: Comportement): AgentProvider {
  return {
    id,
    vendor,
    label: id,
    capabilities: () => ['CODE_WRITE', 'FILE_EDIT', 'TERMINAL', 'CODE_REVIEW', 'STRUCTURED_OUTPUT'],
    health: async () => ({ available: true, detail: '' }),
    execute: async (task) => {
      const forcé = faire(task);
      if (forcé) return forcé;

      return {
        ok: true,
        text: '',
        usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
        sessionId: null,
        error: null,
        exhausted: false,
        resetsAt: null,
        durationMs: 1,
      };
    },
  };
}

function verdict(v: 'approved' | 'rejected', reason = 'motif', unmet: number[] = []): AgentResult {
  return {
    ok: true,
    text: JSON.stringify({ verdict: v, reason, unmet_criteria: unmet }),
    usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
    sessionId: null,
    error: null,
    exhausted: false,
    resetsAt: null,
    durationMs: 1,
  };
}

const CONFIG: PipelineConfig = {
  commands: { tests: 'exit 0' },
  protectedPaths: ['tests/**'],
  writeScope: { allow: ['src/**', 'tests/**'] },
};

interface Scenario {
  spec?: Comportement;
  implement?: Comportement;
  review?: Comportement;
  config?: Partial<PipelineConfig>;
}

function lancer(scenario: Scenario) {
  const roles: Record<RunRole, AgentProvider> = {
    spec: agent('claude', 'anthropic', scenario.spec ?? (() => {})),
    implement: agent('claude', 'anthropic', scenario.implement ?? (() => {})),
    review: agent('agy', 'google', scenario.review ?? (() => verdict('approved'))),
  };

  const départs: { role: RunRole; attempt: number }[] = [];

  return {
    départs,
    résultat: runPipeline(TICKET, {
      worktreePath: travail,
      baseCommit: base,
      providerFor: async (role) => roles[role],
      config: { ...CONFIG, ...scenario.config },
      onRunStart: (role, _p, attempt) => départs.push({ role, attempt }),
    }),
  };
}

describe('parcours nominal', () => {
  it('mène un ticket jusqu’au bout', async () => {
    const { départs, résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const vider = () => 0;\n'),
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('done');
    expect(départs.map((d) => d.role)).toEqual(['spec', 'implement', 'review']);
  });

  it('fige les tests à la fin de spec, pas au départ du ticket', async () => {
    // Spec écrit les tests : les protéger dès le départ la ferait échouer sur
    // son propre travail.
    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const vider = () => 0;\n'),
    });

    expect((await résultat).phase).toBe('done');
  });
});

describe('tentatives de contournement', () => {
  it('arrête net quand l’implémentation réécrit les tests', async () => {
    // La façon la plus simple de faire passer les tests est de les réécrire.
    const { départs, résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('tests/panier.test.ts', 'export const attendu = 42;\n'),
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('needs_human');
    // Pas de correction : une règle contournée n'est pas un bug à réparer.
    expect(départs.filter((d) => d.role === 'implement')).toHaveLength(1);
    expect(départs.some((d) => d.role === 'review')).toBe(false);
  });

  it('dit que ce contrôle ne repart jamais en correction', async () => {
    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('tests/panier.test.ts', 'export const attendu = 42;\n'),
    });

    const outcome = await résultat;
    if (outcome.phase === 'done') throw new Error('aurait dû s’arrêter');
    expect(outcome.holdReason).toMatch(/ne repart jamais en correction/);
  });

  it('refuse un ticket où rien n’a bougé', async () => {
    // Les contrôles seraient verts parce qu'ils l'étaient déjà : le vert ne
    // prouverait rien du travail.
    const { départs, résultat } = lancer({});

    const outcome = await résultat;

    expect(outcome.phase).toBe('needs_human');
    if (outcome.phase !== 'done') expect(outcome.holdReason).toMatch(/aucun fichier/);
    // On n'a pas dépensé un jugement pour ça.
    expect(départs.some((d) => d.role === 'review')).toBe(false);
  });

  it('sort du périmètre en phase spec sans aller plus loin', async () => {
    const { départs, résultat } = lancer({
      spec: () => ecrire('ailleurs/note.txt', 'hors périmètre\n'),
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('needs_human');
    expect(départs.some((d) => d.role === 'implement')).toBe(false);
  });
});

describe('corrections', () => {
  it('renvoie l’agent tant que les contrôles échouent, dans la limite', async () => {
    let essais = 0;

    const { départs, résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => {
        essais += 1;
        ecrire('src/panier.ts', `export const essai = ${essais};\n`);
      },
      config: { commands: { tests: 'exit 1' } },
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('needs_human');
    // Une tentative, puis MAX_CORRECTIONS reprises.
    expect(départs.filter((d) => d.role === 'implement')).toHaveLength(MAX_CORRECTIONS + 1);
    if (outcome.phase !== 'done') {
      expect(outcome.holdReason).toMatch(new RegExp(`après ${MAX_CORRECTIONS} corrections`));
    }
  });

  it('s’arrête dès que les contrôles passent', async () => {
    let essais = 0;

    const { départs, résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => {
        essais += 1;
        ecrire('src/panier.ts', `export const essai = ${essais};\n`);
      },
      config: { commands: { tests: process.platform === 'win32' ? 'exit 0' : 'exit 0' } },
    });

    expect((await résultat).phase).toBe('done');
    expect(départs.filter((d) => d.role === 'implement')).toHaveLength(1);
  });
});

describe('jugement', () => {
  it('retient le ticket quand le juge rejette', async () => {
    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const vider = () => 0;\n'),
      review: () => verdict('rejected', 'le total ne repasse pas à zéro', [2]),
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('needs_human');
    if (outcome.phase !== 'done') {
      expect(outcome.holdReason).toMatch(/critères 2/);
      expect(outcome.holdReason).toMatch(/total ne repasse pas/);
      expect(outcome.verdict?.verdict).toBe('rejected');
    }
  });

  it('ne laisse pas le juge écrire', async () => {
    // Un juge qui répare ce qu'il devait évaluer rendrait son verdict vide de
    // sens.
    let droitDÉcriture: boolean | null = null;

    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const vider = () => 0;\n'),
      review: (task) => {
        droitDÉcriture = task.allowWrite;
        return verdict('approved');
      },
    });

    await résultat;
    expect(droitDÉcriture).toBe(false);
  });

  it('rejette quand le juge répond à côté du format', async () => {
    // Le doute profite au ticket, pas à l'agent : une réponse illisible ne
    // vaut jamais approbation.
    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const vider = () => 0;\n'),
      review: () => ({
        ok: true,
        text: 'Ça me semble très bien !',
        usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
        sessionId: null,
        error: null,
        exhausted: false,
        resetsAt: null,
        durationMs: 1,
      }),
    });

    expect((await résultat).phase).toBe('needs_human');
  });

  it('donne au juge un diff qui contient le travail', async () => {
    let vu = '';

    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const MARQUEUR = 1;\n'),
      review: (task) => {
        vu = task.prompt;
        return verdict('approved');
      },
    });

    await résultat;
    expect(vu).toMatch(/MARQUEUR/);
    expect(vu).toMatch(/le panier se vide/);
  });
});

describe('quota épuisé', () => {
  it('remonte comme tel, sans consommer les tentatives', async () => {
    // Un quota vide n'est pas un échec du ticket : le rabattre sur « l'agent
    // n'a pas réussi » brûlerait trois tentatives pour rien, puis accuserait
    // le travail.
    const { départs, résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ({
        ok: false,
        text: '',
        usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
        sessionId: null,
        error: 'usage limit reached',
        exhausted: true,
        resetsAt: null,
        durationMs: 1,
      }),
    });

    await expect(résultat).rejects.toThrow(ProviderExhausted);
    expect(départs.filter((d) => d.role === 'implement')).toHaveLength(1);
  });
});

describe('échec d’un agent', () => {
  it('retient le ticket avec un motif qui dit quoi faire', async () => {
    const { résultat } = lancer({
      spec: () => ({
        ok: false,
        text: '',
        usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
        sessionId: null,
        error: 'la commande a planté',
        exhausted: false,
        resetsAt: null,
        durationMs: 1,
      }),
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('needs_human');
    if (outcome.phase !== 'done') {
      expect(outcome.holdReason).toMatch(/la commande a planté/);
      expect(outcome.holdReason).toMatch(/Relance|précise/);
    }
  });
});

describe('travail conservé', () => {
  it('laisse un commit derrière lui quand tout passe', async () => {
    const { résultat } = lancer({
      spec: () => ecrire('tests/panier.test.ts', 'export const attendu = 0;\n'),
      implement: () => ecrire('src/panier.ts', 'export const vider = () => 0;\n'),
    });

    const outcome = await résultat;

    expect(outcome.phase).toBe('done');
    if (outcome.phase === 'done') {
      expect(outcome.headCommit).toBe(await currentCommit(travail));
      expect(outcome.headCommit).not.toBe(base);
    }
  });
});
