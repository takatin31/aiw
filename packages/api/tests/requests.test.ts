import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { comments, projects, tickets } from '../src/db/schema.js';
import { changedFiles, addWorktree, commitAll } from '../src/execution/git.js';
import { FICHIER_DEMANDES, formaterDemande, lireDemandes } from '../src/orchestrator/requests.js';
import { executeTicket } from '../src/orchestrator/service.js';
import { implementPrompt, specPrompt } from '../src/orchestrator/prompts.js';
import { ExhaustionStore } from '../src/providers/exhaustion.js';
import { ProviderLock } from '../src/providers/lock.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import type { AgentProvider } from '../src/providers/types.js';
import type { AgentResult, AgentTask } from '../src/providers/agent.js';

let racine: string;
let depot: string;
let handle: Database$;
let projectId: string;

beforeEach(() => {
  racine = mkdtempSync(join(tmpdir(), 'aiw-dem-'));
  depot = join(racine, 'depot');

  mkdirSync(join(depot, 'src'), { recursive: true });
  writeFileSync(join(depot, 'src', 'panier.ts'), 'export const vider = () => {};\n');

  const git = (...args: string[]) => execFileSync('git', args, { cwd: depot });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@exemple.fr');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-q', '-m', 'départ');

  handle = openTestDatabase();
  projectId = handle.db
    .insert(projects)
    .values({ name: 'pilote', repoPath: depot, commands: {}, protectedPaths: [] })
    .returning()
    .get()!.id;
});

afterEach(async () => {
  handle.close();

  for (let essai = 0; essai < 20; essai += 1) {
    try {
      rmSync(racine, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

/** Dépose une demande là où un agent l'écrirait. */
function deposer(worktree: string, contenu: unknown): void {
  const chemin = join(worktree, FICHIER_DEMANDES);
  mkdirSync(join(chemin, '..'), { recursive: true });
  writeFileSync(chemin, typeof contenu === 'string' ? contenu : JSON.stringify(contenu));
}

describe('lecture des demandes', () => {
  it('lit la forme complète', () => {
    const worktree = join(racine, 'wt1');
    mkdirSync(worktree, { recursive: true });

    deposer(worktree, {
      question: 'Cache en mémoire ou en base ?',
      why_it_matters: 'Le cache en mémoire est perdu au redémarrage.',
      options: [
        { title: 'En mémoire', description: 'simple' },
        { title: 'En base', description: 'durable' },
      ],
      recommended: 'En base',
    });

    const { demandes, probleme } = lireDemandes(worktree);

    expect(probleme).toBeNull();
    expect(demandes).toHaveLength(1);
    expect(demandes[0]!.question).toBe('Cache en mémoire ou en base ?');
    expect(demandes[0]!.options).toHaveLength(2);
    expect(demandes[0]!.recommended).toBe('En base');
  });

  it('efface le fichier après lecture', () => {
    // Sans cela, la demande d'un run se rejouerait au suivant, et le ticket
    // s'arrêterait indéfiniment sur une question déjà tranchée.
    const worktree = join(racine, 'wt2');
    mkdirSync(worktree, { recursive: true });
    deposer(worktree, { question: 'une question' });

    lireDemandes(worktree);

    expect(existsSync(join(worktree, FICHIER_DEMANDES))).toBe(false);
    expect(lireDemandes(worktree).demandes).toHaveLength(0);
  });

  it('accepte plusieurs questions, sous enveloppe ou en liste nue', () => {
    const a = join(racine, 'wt3');
    const b = join(racine, 'wt4');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });

    deposer(a, { requests: [{ question: 'une' }, { question: 'deux' }] });
    deposer(b, [{ question: 'une' }, { question: 'deux' }]);

    expect(lireDemandes(a).demandes).toHaveLength(2);
    expect(lireDemandes(b).demandes).toHaveLength(2);
  });

  it('écarte une recommandation qui ne désigne aucune option', () => {
    // L'interface ne saurait pas laquelle mettre en avant.
    const worktree = join(racine, 'wt5');
    mkdirSync(worktree, { recursive: true });

    deposer(worktree, {
      question: 'Laquelle ?',
      options: [{ title: 'A', description: '' }],
      recommended: 'Z',
    });

    expect(lireDemandes(worktree).demandes[0]!.recommended).toBeNull();
  });

  it('dit clairement qu’une demande est illisible, et l’efface quand même', () => {
    // Un fichier cassé qui resterait bloquerait le ticket à chaque tentative.
    const worktree = join(racine, 'wt6');
    mkdirSync(worktree, { recursive: true });
    deposer(worktree, '{ ceci n’est pas du json');

    const { demandes, probleme } = lireDemandes(worktree);

    expect(demandes).toHaveLength(0);
    expect(probleme).toMatch(/illisible/);
    expect(existsSync(join(worktree, FICHIER_DEMANDES))).toBe(false);
  });

  it('refuse une demande sans question', () => {
    const worktree = join(racine, 'wt7');
    mkdirSync(worktree, { recursive: true });
    deposer(worktree, { why_it_matters: 'sans question' });

    expect(lireDemandes(worktree).probleme).toMatch(/incomplète|vide/);
  });

  it('joint la question et son enjeu dans le message publié', () => {
    expect(
      formaterDemande({
        question: 'Cache où ?',
        pourquoi: 'Perdu au redémarrage sinon.',
        options: [],
        recommended: null,
      }),
    ).toBe('Cache où ?\n\nPerdu au redémarrage sinon.');
  });
});

describe('le canal reste hors du travail livré', () => {
  it('n’apparaît pas dans le diff', async () => {
    // Le compter ferait échouer le contrôle de périmètre sur un fichier que
    // l'outil a lui-même demandé.
    const worktree = join(racine, 'wt-diff');
    const { baseCommit } = await addWorktree(depot, worktree, 'essai/diff');

    deposer(worktree, { question: 'une question' });
    writeFileSync(join(worktree, 'src', 'panier.ts'), 'export const vider = () => 0;\n');

    expect(await changedFiles(worktree, baseCommit)).toEqual(['src/panier.ts']);
  });

  it('n’est jamais commité', async () => {
    const worktree = join(racine, 'wt-commit');
    const { baseCommit } = await addWorktree(depot, worktree, 'essai/commit');

    deposer(worktree, { question: 'une question' });
    writeFileSync(join(worktree, 'src', 'panier.ts'), 'export const vider = () => 0;\n');
    await commitAll(worktree, 'travail');

    const suivis = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: worktree,
      encoding: 'utf8',
    });

    expect(suivis).not.toMatch(/\.aiw/);
    expect(suivis).toMatch(/src\/panier\.ts/);
  });
});

describe('les prompts disent comment demander', () => {
  const brief = {
    reference: 'PP-1',
    title: 'Un ticket',
    description: '',
    acceptanceCriteria: ['un critère'],
    testIntentions: [],
  };

  it('indique le fichier à écrire, en spec comme en implémentation', () => {
    for (const prompt of [specPrompt(brief), implementPrompt(brief)]) {
      expect(prompt).toMatch(/\.aiw\/requests\.json/);
      expect(prompt).toMatch(/Ne tranche pas à ma place/);
      expect(prompt).toMatch(/"recommended"/);
    }
  });

  it('rend à l’agent ce qui a déjà été dit', () => {
    // Un agent n'a aucune mémoire d'un run à l'autre : sans cela, il
    // reposerait la question pour laquelle le ticket s'était arrêté.
    const prompt = implementPrompt({
      ...brief,
      fil: [{ auteur: 'toi', texte: 'En base, pas en mémoire.' }],
    });

    expect(prompt).toMatch(/En base, pas en mémoire/);
    expect(prompt).toMatch(/ne repose pas les mêmes questions/);
  });
});

describe('cycle complet', () => {
  function agent(
    id: string,
    vendor: 'anthropic' | 'google',
    faire: (task: AgentTask) => void | AgentResult,
  ): AgentProvider {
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
          text:
            task.role === 'review'
              ? JSON.stringify({ verdict: 'approved', reason: 'ok', unmet_criteria: [] })
              : '',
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

  it('arrête le ticket et publie la question dans le fil', async () => {
    const ticketId = handle.db
      .insert(tickets)
      .values({
        projectId,
        reference: 'PP-1',
        title: 'Un ticket',
        acceptanceCriteria: ['un critère'],
        phase: 'ready',
      })
      .returning()
      .get()!.id;

    const registry = new ProviderRegistry(new ExhaustionStore(handle.db));
    registry.register(
      agent('claude', 'anthropic', (task) => {
        if (task.role === 'spec') {
          deposer(task.worktreePath, {
            question: 'Cache en mémoire ou en base ?',
            why_it_matters: 'Perdu au redémarrage sinon.',
            options: [
              { title: 'En mémoire', description: 'simple' },
              { title: 'En base', description: 'durable' },
            ],
            recommended: 'En base',
          });
        }
      }),
    );
    registry.register(agent('agy', 'google', () => {}));

    const résultat = await executeTicket({
      db: handle.db,
      ticketId,
      registry,
      providersConfig: {
        roles: {
          spec: { provider: 'claude' },
          implement: { provider: 'claude' },
          review: { provider: 'agy' },
        },
      },
      lock: new ProviderLock(),
      worktreeRoot: join(racine, 'worktrees'),
    });

    expect(résultat.phase).toBe('needs_human');
    // Le motif NOMME la question : la liste d'attention n'affiche que sa
    // première ligne, et « une décision est attendue » n'apprendrait rien.
    expect(résultat.holdReason).toMatch(/Cache en mémoire ou en base/);

    const fil = handle.db.select().from(comments).where(eq(comments.ticketId, ticketId)).all();

    expect(fil).toHaveLength(1);
    expect(fil[0]!.type).toBe('decision_request');
    expect(fil[0]!.authorLabel).toBe('claude');
    expect(fil[0]!.options).toHaveLength(2);
    expect(fil[0]!.recommended).toBe('En base');
    expect(fil[0]!.resolvedAt).toBeNull();
  }, 30_000);
});
