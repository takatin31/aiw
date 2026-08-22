import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { projects, runs, tickets } from '../src/db/schema.js';
import { ExhaustionStore } from '../src/providers/exhaustion.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import type { AgentProvider, ProvidersConfig } from '../src/providers/types.js';
import type { AgentResult, AgentTask } from '../src/providers/agent.js';
import {
  CLAIM_TTL_MS,
  MOTIF_SANS_CRITÈRE,
  Scheduler,
  parPriorité,
} from '../src/orchestrator/scheduler.js';

let handle: Database$;
let racine: string;
let depot: string;
let projectId: string;

const CONFIG: ProvidersConfig = {
  roles: {
    spec: { provider: 'claude' },
    implement: { provider: 'claude' },
    review: { provider: 'agy' },
  },
};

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

beforeEach(() => {
  handle = openTestDatabase();
  racine = mkdtempSync(join(tmpdir(), 'aiw-sched-'));
  depot = join(racine, 'depot');

  mkdirSync(join(depot, 'src'), { recursive: true });
  writeFileSync(join(depot, 'src', 'panier.ts'), 'export const vider = () => {};\n');

  const git = (...args: string[]) => execFileSync('git', args, { cwd: depot });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@exemple.fr');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-q', '-m', 'départ');

  projectId = handle.db
    .insert(projects)
    .values({ name: 'pilote', repoPath: depot, commands: {}, protectedPaths: [] })
    .returning()
    .get()!.id;
});

afterEach(async () => {
  handle.close();

  // Windows garde brievement des poignees sur les worktrees que git vient de
  // manipuler : le premier retrait echoue en EBUSY sans que rien ne soit
  // casse. On reessaie plutot que de rendre le test dependant du timing de
  // l'OS.
  for (let essai = 0; essai < 20; essai += 1) {
    try {
      rmSync(racine, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

function ticket(reference: string, extra: Record<string, unknown> = {}): string {
  return handle.db
    .insert(tickets)
    .values({
      projectId,
      reference,
      title: `Ticket ${reference}`,
      acceptanceCriteria: ['un critère'],
      phase: 'ready',
      ...extra,
    })
    .returning()
    .get()!.id;
}

function scheduler(agents: AgentProvider[], options: Record<string, unknown> = {}): Scheduler {
  const registry = new ProviderRegistry(new ExhaustionStore(handle.db));
  for (const a of agents) registry.register(a);

  return new Scheduler({
    db: handle.db,
    projectId,
    registry,
    providersConfig: CONFIG,
    worktreeRoot: join(racine, 'worktrees'),
    pollMs: 20,
    ...options,
  });
}

/** Attend qu'une condition se vérifie, sans dormir à l'aveugle. */
async function jusqua(condition: () => boolean, limiteMs = 15_000): Promise<void> {
  const fin = Date.now() + limiteMs;

  while (Date.now() < fin) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 20));
  }

  throw new Error('condition jamais atteinte');
}

function phaseDe(reference: string): string {
  return handle.db.select().from(tickets).where(eq(tickets.reference, reference)).all()[0]!.phase;
}

describe('ordre de service', () => {
  it('sert les anomalies avant tout le reste', () => {
    // Une anomalie corrige du travail déjà livré : la laisser derrière ferait
    // avancer le projet sur des fondations fausses.
    const base = { priority: 100, createdAt: new Date(1), parentTicketId: null } as never;
    const anomalie = { ...(base as object), parentTicketId: 'parent', priority: 1 } as never;

    expect(parPriorité(anomalie, base)).toBeLessThan(0);
  });

  it('sert la priorité la plus haute d’abord', () => {
    const a = { priority: 200, createdAt: new Date(2), parentTicketId: null } as never;
    const b = { priority: 100, createdAt: new Date(1), parentTicketId: null } as never;

    expect(parPriorité(a, b)).toBeLessThan(0);
  });

  it('départage à l’ancienneté', () => {
    const vieux = { priority: 100, createdAt: new Date(1), parentTicketId: null } as never;
    const neuf = { priority: 100, createdAt: new Date(2), parentTicketId: null } as never;

    expect(parPriorité(vieux, neuf)).toBeLessThan(0);
  });
});

describe('ce qui empêche un départ', () => {
  it('retient un ticket de code sans critere, en disant quoi faire', async () => {
    ticket('PP-1', { acceptanceCriteria: [] });

    // Un agent qui proteste si on l'appelle : le ticket ne doit pas seulement
    // etre marque, il ne doit pas partir. Le marquer sans l'ecarter de la
    // selection le laisserait travailler malgre le motif qui dit l'inverse.
    const refus = () => {
      throw new Error('cet agent n’aurait jamais du etre appele');
    };

    const s = scheduler([agent('claude', 'anthropic', refus), agent('agy', 'google', refus)]);
    await s.start();
    await jusqua(() => phaseDe('PP-1') === 'needs_human');

    // On laisse tourner plusieurs cycles : sans cette attente, l'assertion
    // passerait avant meme qu'un depart ait eu le temps de se produire.
    await new Promise((r) => setTimeout(r, 300));
    await s.stop();

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.phase).toBe('needs_human');
    expect(relu.holdReason).toBe(MOTIF_SANS_CRITÈRE);
    expect(handle.db.select().from(runs).all()).toHaveLength(0);
  });

  it('ne prend pas un ticket dont la dépendance n’est pas terminée', async () => {
    ticket('PP-1', { phase: 'spec' });
    ticket('PP-2', { dependsOn: ['PP-1'] });

    const s = scheduler([agent('claude', 'anthropic', () => {}), agent('agy', 'google', () => {})]);
    await s.start();
    await jusqua(() => s.idleReason !== null);
    await s.stop();

    expect(s.idleReason).toMatch(/dépendances/);
    expect(phaseDe('PP-2')).toBe('ready');
  });

  it('dit qu’il n’y a rien à faire quand la file est vide', async () => {
    const s = scheduler([agent('claude', 'anthropic', () => {}), agent('agy', 'google', () => {})]);
    await s.start();
    await jusqua(() => s.idleReason !== null);
    await s.stop();

    expect(s.idleReason).toMatch(/Aucun ticket/);
  });

  it('ne réserve rien quand aucun agent n’est disponible', async () => {
    // Réserver puis échouer ferait tourner le ticket en boucle entre « ready »
    // et l'échec, en consommant une tentative à chaque passage.
    ticket('PP-1');

    const mort = agent('claude', 'anthropic', () => {});
    const s = scheduler([{ ...mort, health: async () => ({ available: false, detail: 'hors ligne' }) }]);

    await s.start();
    await jusqua(() => s.idleReason !== null);
    await s.stop();

    expect(s.idleReason).toMatch(/hors ligne|Aucun fournisseur/);
    expect(phaseDe('PP-1')).toBe('ready');
    // Et le ticket n'a pas été retenu au passage.
    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.claimedAt).toBeNull();
  });
});

describe('reprise après un arrêt brutal', () => {
  it('sort les tickets restés en cours, sans les relancer', async () => {
    // Les remettre en file fabriquerait une boucle : chaque redémarrage tue le
    // run, la reprise le remet en file, l'ordonnanceur le relance — et le quota
    // se consomme sans jamais aboutir.
    ticket('PP-1', { phase: 'implement' });

    const s = scheduler([agent('claude', 'anthropic', () => {}), agent('agy', 'google', () => {})]);
    await s.start();
    await s.stop();

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.phase).toBe('needs_human');
    expect(relu.holdReason).toMatch(/interrompu/);
    expect(relu.holdReason).toMatch(/Remets-le en « ready »/);
  });

  it('libère une réservation abandonnée par un processus mort', async () => {
    // Sans cela, le ticket resterait retenu pour toujours et la file
    // s'arrêterait en silence.
    const id = ticket('PP-1', { claimedAt: new Date(Date.now() - CLAIM_TTL_MS - 60_000) });

    const s = scheduler([agent('claude', 'anthropic', () => {}), agent('agy', 'google', () => {})]);
    await s.start();
    await jusqua(() => phaseDe('PP-1') !== 'ready');
    await s.stop();

    expect(handle.db.select().from(tickets).where(eq(tickets.id, id)).all()[0]!.phase).not.toBe(
      'ready',
    );
  });

  it('garde une réservation récente', async () => {
    const récent = new Date(Date.now() - 60_000);
    ticket('PP-1', { claimedAt: récent });

    const s = scheduler([agent('claude', 'anthropic', () => {}), agent('agy', 'google', () => {})]);
    await s.start();
    await s.stop();

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.claimedAt).not.toBeNull();
  });
});

describe('exécution complète', () => {
  it('mène un ticket jusqu’à done et garde la trace des runs', async () => {
    ticket('PP-1');

    const s = scheduler([
      agent('claude', 'anthropic', (task) => {
        const cible = task.role === 'spec' ? 'tests/panier.test.ts' : 'src/panier.ts';
        const chemin = join(task.worktreePath, cible);
        mkdirSync(join(chemin, '..'), { recursive: true });
        writeFileSync(chemin, `export const x = ${task.role === 'spec' ? 0 : 1};\n`);
      }),
      agent('agy', 'google', () => {}),
    ]);

    await s.start();
    await jusqua(() => phaseDe('PP-1') === 'done', 20_000);
    await s.stop();

    const lignes = handle.db.select().from(runs).all();
    expect(lignes.map((r) => r.role)).toEqual(['spec', 'implement', 'review']);
    expect(lignes.every((r) => r.status === 'succeeded')).toBe(true);

    // Le vendor est recopié dans la ligne : c'est lui qui prouve l'indépendance.
    const juge = lignes.find((r) => r.role === 'review')!;
    const auteur = lignes.find((r) => r.role === 'implement')!;
    expect(juge.providerVendor).not.toBe(auteur.providerVendor);
  });

  it('rend la réservation quand le ticket est terminé', async () => {
    ticket('PP-1');

    const s = scheduler([
      agent('claude', 'anthropic', (task) => {
        const chemin = join(task.worktreePath, 'src', 'panier.ts');
        writeFileSync(chemin, `export const x = "${task.role}";\n`);
      }),
      agent('agy', 'google', () => {}),
    ]);

    await s.start();
    await jusqua(() => phaseDe('PP-1') === 'done', 20_000);
    await s.stop();

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.claimedAt).toBeNull();
  });
});

describe('quota épuisé', () => {
  it('remet le ticket en file au lieu de l’accuser', async () => {
    // Le quota reviendra ; le ticket, lui, n'a rien fait de mal.
    ticket('PP-1');

    const épuisé = agent('claude', 'anthropic', () => ({
      ok: false,
      text: '',
      usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
      sessionId: null,
      error: 'usage limit reached',
      exhausted: true,
      resetsAt: null,
      durationMs: 1,
    }));

    const s = scheduler([épuisé, agent('agy', 'google', () => {})]);
    await s.start();
    await jusqua(() => new ExhaustionStore(handle.db).isExhausted('claude'), 20_000);
    await s.stop();

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.phase).toBe('ready');
    expect(relu.holdReason).toMatch(/quota/);
    // Et l'épuisement est mémorisé : il ne se redécouvre pas.
    expect(new ExhaustionStore(handle.db).isExhausted('claude')).toBe(true);
  });
});

describe('deux ordonnanceurs', () => {
  // La réservation atomique elle-même est éprouvée dans reservation.test.ts,
  // sur deux connexions distinctes — ce que sont réellement deux processus.
  // Ici on vérifie la conséquence visible : le ticket ne part qu'une fois.
  it('ne font pas travailler le même ticket deux fois', async () => {
    ticket('PP-1');

    const lent = (id: string, vendor: 'anthropic' | 'google') =>
      agent(id, vendor, (task) => {
        const chemin = join(task.worktreePath, 'src', 'panier.ts');
        writeFileSync(chemin, `export const x = "${task.role}";\n`);
      });

    const a = scheduler([lent('claude', 'anthropic'), lent('agy', 'google')]);
    const b = scheduler([lent('claude', 'anthropic'), lent('agy', 'google')]);

    await Promise.all([a.start(), b.start()]);
    await jusqua(() => phaseDe('PP-1') === 'done', 20_000);
    await Promise.all([a.stop(), b.stop()]);

    // Un seul jeu de runs : le ticket n'est parti qu'une fois.
    const spec = handle.db
      .select()
      .from(runs)
      .where(and(eq(runs.role, 'spec')))
      .all();

    expect(spec).toHaveLength(1);
  });
});

describe('relance d’un ticket', () => {
  it('repart proprement quand la branche du run précédent existe', async () => {
    // Le bug du premier run réel : « a branch named aiw/PP-1 already exists ».
    // Le service levait, l'ordonnanceur avalait, relachait la reservation et
    // retentait au cycle suivant — dix minutes de boucle silencieuse.
    ticket('PP-1');

    const travailleur = (id: string, vendor: 'anthropic' | 'google') =>
      agent(id, vendor, (task) => {
        const chemin = join(task.worktreePath, 'src', 'panier.ts');
        writeFileSync(chemin, `export const x = "${task.role}";
`);
      });

    const premier = scheduler([travailleur('claude', 'anthropic'), travailleur('agy', 'google')]);
    await premier.start();
    await jusqua(() => phaseDe('PP-1') === 'done', 20_000);
    await premier.stop();

    // On remet le ticket en file, exactement comme le ferait « aiw ready ».
    handle.db
      .update(tickets)
      .set({ phase: 'ready', claimedAt: null })
      .where(eq(tickets.reference, 'PP-1'))
      .run();

    const second = scheduler([travailleur('claude', 'anthropic'), travailleur('agy', 'google')]);
    await second.start();
    await jusqua(() => phaseDe('PP-1') === 'done', 20_000);
    await second.stop();

    // Et le travail de la premiere passe n'a pas disparu : il a ete range.
    const branches = execFileSync('git', ['branch', '--list', 'aiw/PP-1-precedent-*'], {
      cwd: depot,
      encoding: 'utf8',
    });
    expect(branches).toMatch(/precedent-1/);
    // Deux passes completes : le delai par defaut de vitest ne suffit pas.
  }, 60_000);

  it('arrete un ticket qu’il ne parvient pas a lancer, au lieu de boucler', async () => {
    // Une file qui echoue en boucle est indiscernable d'une file a l'arret.
    ticket('PP-1');

    const s = scheduler([agent('claude', 'anthropic', () => {}), agent('agy', 'google', () => {})], {
      // Un dossier de travail impossible a creer : le worktree ne s'ouvrira pas.
      worktreeRoot: join(depot, 'src', 'panier.ts', 'sous-dossier'),
    });

    await s.start();
    await jusqua(() => phaseDe('PP-1') !== 'ready', 20_000);
    await s.stop();

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(['needs_human', 'blocked']).toContain(relu.phase);
    expect(relu.holdReason).toBeTruthy();
  }, 30_000);
});
