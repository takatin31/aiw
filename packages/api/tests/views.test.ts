import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { artifacts, comments, gates, projects, runs, tickets, verdicts } from '../src/db/schema.js';
import { ExhaustionStore } from '../src/providers/exhaustion.js';
import { attentionItems, projectSnapshot, ticketSnapshot } from '../src/views/snapshot.js';
import {
  ActionRefusee,
  commenter,
  lancer,
  mettreDeCote,
  repondre,
} from '../src/views/actions.js';

let handle: Database$;
let projectId: string;

beforeEach(() => {
  handle = openTestDatabase();
  projectId = handle.db
    .insert(projects)
    .values({ name: 'pilote', repoPath: '/depot' })
    .returning()
    .get()!.id;
});

afterEach(() => {
  handle.close();
});

function ticket(reference: string, extra: Record<string, unknown> = {}): string {
  return handle.db
    .insert(tickets)
    .values({ projectId, reference, title: `Ticket ${reference}`, ...extra })
    .returning()
    .get()!.id;
}

describe('liste « à toi de jouer »', () => {
  it('met une décision demandée avant tout le reste', () => {
    // Un agent attend cette réponse pour repartir ; le reste peut patienter.
    const bloque = ticket('PP-1', { phase: 'blocked', holdReason: 'cassé' });
    const decide = ticket('PP-2');

    handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId: decide,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude',
        body: 'Cache en mémoire ou en base ?',
      })
      .run();

    const liste = attentionItems(handle.db, projectId);

    expect(liste[0]!.kind).toBe('decision');
    expect(liste[0]!.ticketReference).toBe('PP-2');
    expect(liste.some((i) => i.ticketReference === 'PP-1')).toBe(true);
    void bloque;
  });

  it('affiche le motif du blocage, jamais la phase seule', () => {
    // « needs_human » ne dit pas quoi faire.
    ticket('PP-1', { phase: 'needs_human', holdReason: 'Aucun critère : ajoute-les.' });

    expect(attentionItems(handle.db, projectId)[0]!.summary).toMatch(/ajoute-les/i);
  });

  it('signale un ticket arrêté sans motif enregistré', () => {
    // Un ticket retenu sans raison visible est le pire cas : autant le dire.
    ticket('PP-1', { phase: 'blocked' });

    expect(attentionItems(handle.db, projectId)[0]!.summary).toMatch(/sans motif/);
  });

  it('oublie une demande une fois résolue', () => {
    const id = ticket('PP-1');
    handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId: id,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude',
        body: 'une question',
        resolvedAt: new Date(),
      })
      .run();

    expect(attentionItems(handle.db, projectId)).toHaveLength(0);
  });

  it('remonte un quota épuisé, qui n’appartient à aucun ticket', () => {
    // Il arrête toute la file : il doit se voir au même endroit que le reste.
    new ExhaustionStore(handle.db).markExhausted({
      providerId: 'claude-perso',
      vendor: 'anthropic',
      detail: 'limite de forfait atteinte',
    });

    const liste = attentionItems(handle.db, projectId);
    expect(liste[0]!.kind).toBe('provider_exhausted');
    expect(liste[0]!.summary).toMatch(/forfait/);
  });

  it('réclame le jugement d’une image en brouillon', () => {
    const id = ticket('PP-1', { kind: 'asset' });
    handle.db.insert(artifacts).values({ ticketId: id, kind: 'image', path: 'a/logo.png' }).run();

    expect(attentionItems(handle.db, projectId).some((i) => i.kind === 'asset_review')).toBe(true);
  });

  it('ne réclame rien pour une image déjà jugée', () => {
    const id = ticket('PP-1', { kind: 'asset' });
    handle.db
      .insert(artifacts)
      .values({ ticketId: id, kind: 'image', path: 'a/logo.png', status: 'approved' })
      .run();

    expect(attentionItems(handle.db, projectId)).toHaveLength(0);
  });
});

describe('photo du projet', () => {
  it('range les tickets par priorité', () => {
    ticket('PP-1', { priority: 50 });
    ticket('PP-2', { priority: 300 });

    const snapshot = projectSnapshot(handle.db, projectId, null);
    expect(snapshot.tickets.map((t) => t.reference)).toEqual(['PP-2', 'PP-1']);
  });

  it('porte le motif d’inactivité tel qu’on le lui donne', () => {
    expect(projectSnapshot(handle.db, projectId, 'Aucun ticket en file.').idleReason).toBe(
      'Aucun ticket en file.',
    );
  });
});

describe('détail d’un ticket', () => {
  it('rend null pour une référence inconnue', () => {
    expect(ticketSnapshot(handle.db, projectId, 'PP-404')).toBeNull();
  });

  it('n’affiche que les contrôles du dernier run', () => {
    // Ceux des tentatives précédentes ont été corrigés : les montrer ferait
    // croire à des échecs en cours.
    const id = ticket('PP-1');

    const premier = handle.db
      .insert(runs)
      .values({
        ticketId: id,
        role: 'implement',
        providerId: 'claude',
        providerVendor: 'anthropic',
        startedAt: new Date(1),
      })
      .returning()
      .get()!;
    handle.db
      .insert(gates)
      .values({ runId: premier.id, kind: 'tests', passed: false, output: 'ÉCHEC ANCIEN' })
      .run();

    const second = handle.db
      .insert(runs)
      .values({
        ticketId: id,
        role: 'implement',
        providerId: 'claude',
        providerVendor: 'anthropic',
        startedAt: new Date(2),
      })
      .returning()
      .get()!;
    handle.db
      .insert(gates)
      .values({ runId: second.id, kind: 'tests', passed: true, output: 'ok' })
      .run();

    const snapshot = ticketSnapshot(handle.db, projectId, 'PP-1')!;

    expect(snapshot.gates).toHaveLength(1);
    expect(snapshot.gates[0]!.ok).toBe(true);
    expect(snapshot.runs).toHaveLength(2);
  });

  it("trouve les controles meme quand le dernier run est la relecture", () => {
    // Le run de relecture ne lance aucun controle. Prendre « le dernier run »
    // au sens strict rendait une liste vide sur un ticket parfaitement
    // verifie — constate sur le premier ticket mene jusqu'a « done ».
    const id = ticket('PP-1');

    const implementation = handle.db
      .insert(runs)
      .values({
        ticketId: id,
        role: 'implement',
        providerId: 'claude',
        providerVendor: 'anthropic',
        startedAt: new Date(1),
      })
      .returning()
      .get()!;
    handle.db
      .insert(gates)
      .values({ runId: implementation.id, kind: 'tests', passed: true, output: 'ok' })
      .run();

    handle.db
      .insert(runs)
      .values({
        ticketId: id,
        role: 'review',
        providerId: 'agy',
        providerVendor: 'google',
        startedAt: new Date(2),
      })
      .run();

    const snapshot = ticketSnapshot(handle.db, projectId, 'PP-1')!;

    expect(snapshot.runs.at(-1)!.role).toBe('review');
    expect(snapshot.gates).toHaveLength(1);
    expect(snapshot.gates[0]!.kind).toBe('tests');
  });

  it('rend le verdict le plus récent', () => {
    const id = ticket('PP-1');
    const run = handle.db
      .insert(runs)
      .values({
        ticketId: id,
        role: 'review',
        providerId: 'agy',
        providerVendor: 'google',
        startedAt: new Date(1),
      })
      .returning()
      .get()!;

    handle.db
      .insert(verdicts)
      .values({ runId: run.id, verdict: 'rejected', reason: 'critère 2 non tenu', unmetCriteria: [2] })
      .run();

    const snapshot = ticketSnapshot(handle.db, projectId, 'PP-1')!;
    expect(snapshot.verdict).toEqual({
      verdict: 'rejected',
      reason: 'critère 2 non tenu',
      unmetCriteria: [2],
    });
  });

  it('rend le fil dans l’ordre, avec les options de décision', () => {
    const id = ticket('PP-1');

    handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId: id,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude',
        body: 'Quelle stratégie ?',
        options: [
          { title: 'En mémoire', description: 'simple' },
          { title: 'En base', description: 'durable' },
        ],
        recommended: 'En base',
      })
      .run();

    const snapshot = ticketSnapshot(handle.db, projectId, 'PP-1')!;

    expect(snapshot.comments).toHaveLength(1);
    expect(snapshot.comments[0]!.options).toHaveLength(2);
    expect(snapshot.comments[0]!.recommended).toBe('En base');
  });
});

describe('actions', () => {
  it('met un ticket en file', () => {
    ticket('PP-1', { phase: 'needs_human', holdReason: 'un motif' });

    expect(lancer(handle.db, projectId, 'PP-1')).toMatch(/ready/);

    const relu = handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!;
    expect(relu.phase).toBe('ready');
    // Le motif tombe : il portait sur l'état d'avant.
    expect(relu.holdReason).toBeNull();
  });

  it('refuse de relancer un ticket qui travaille déjà', () => {
    // Deux agents sur le même worktree se marcheraient dessus.
    ticket('PP-1', { phase: 'implement' });

    expect(() => lancer(handle.db, projectId, 'PP-1')).toThrow(/travaille déjà/);
  });

  it('exige un motif pour mettre de côté', () => {
    // Un ticket retenu sans raison visible est inutilisable.
    ticket('PP-1', { phase: 'ready' });

    expect(() => mettreDeCote(handle.db, projectId, 'PP-1', '  ')).toThrow(ActionRefusee);
    expect(mettreDeCote(handle.db, projectId, 'PP-1', 'je reprends la main')).toMatch(/de côté/);
  });

  it('refuse une note vide', () => {
    ticket('PP-1');
    expect(() => commenter(handle.db, projectId, 'PP-1', '   ')).toThrow(ActionRefusee);
  });

  it('enregistre la réponse ET résout la demande, ensemble', () => {
    // Une demande résolue sans réponse enregistrée laisserait le prochain run
    // sans l'information pour laquelle il s'était arrêté.
    const id = ticket('PP-1');
    const demande = handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId: id,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude',
        body: 'Quelle stratégie ?',
      })
      .returning()
      .get()!;

    repondre(handle.db, projectId, demande.id, 'En base.');

    const fil = handle.db.select().from(comments).where(eq(comments.ticketId, id)).all();
    expect(fil).toHaveLength(2);
    expect(fil.find((c) => c.type === 'decision_answer')!.body).toBe('En base.');
    expect(fil.find((c) => c.type === 'decision_request')!.resolvedAt).not.toBeNull();
  });

  it('refuse de répondre deux fois', () => {
    const id = ticket('PP-1');
    const demande = handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId: id,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude',
        body: 'une question',
      })
      .returning()
      .get()!;

    repondre(handle.db, projectId, demande.id, 'première réponse');
    expect(() => repondre(handle.db, projectId, demande.id, 'seconde')).toThrow(/déjà résolue/);
  });

  it('refuse de répondre à ce qui n’est pas une demande', () => {
    const id = ticket('PP-1');
    const note = handle.db
      .insert(comments)
      .values({ projectId, ticketId: id, author: 'human', authorLabel: 'toi', body: 'une note' })
      .returning()
      .get()!;

    expect(() => repondre(handle.db, projectId, note.id, 'réponse')).toThrow(/pas une demande/);
  });
});
