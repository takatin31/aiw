import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, openTestDatabase, type Database$ } from '../src/db/client.js';
import {
  artifacts,
  comments,
  events,
  gates,
  projects,
  providerState,
  runs,
  tickets,
  verdicts,
} from '../src/db/schema.js';

let handle: Database$;

beforeEach(() => {
  handle = openTestDatabase();
});

afterEach(() => {
  handle.close();
});

/** Projet minimal : tout le reste en descend. */
function seedProject(name = 'pilote'): string {
  const row = handle.db
    .insert(projects)
    .values({ name, repoPath: `./depots/${name}` })
    .returning().get();
  return row!.id;
}

function seedTicket(projectId: string, reference = 'PP-1'): string {
  const row = handle.db
    .insert(tickets)
    .values({ projectId, reference, title: `Ticket ${reference}` })
    .returning().get();
  return row!.id;
}

describe('ouverture et migrations', () => {
  it('crée le schéma complet sur une base en mémoire', () => {
    const names = handle.db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    );

    expect(names.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        'artifacts',
        'comments',
        'events',
        'gates',
        'projects',
        'provider_state',
        'runs',
        'tickets',
        'verdicts',
      ]),
    );
  });

  it('applique les valeurs par défaut du domaine', () => {
    const projectId = seedProject();
    const ticket = handle.db
      .insert(tickets)
      .values({ projectId, reference: 'PP-1', title: 'Un titre' })
      .returning().get();

    expect(ticket!.phase).toBe('spec');
    expect(ticket!.kind).toBe('code');
    expect(ticket!.priority).toBe(100);
    expect(ticket!.acceptanceCriteria).toEqual([]);
    expect(ticket!.dependsOn).toEqual([]);
    // Un ticket neuf est libre : rien ne le retient, personne ne l'a réservé.
    expect(ticket!.claimedAt).toBeNull();
    expect(ticket!.holdReason).toBeNull();
    expect(ticket!.createdAt).toBeInstanceOf(Date);
  });

  it('rend les colonnes JSON telles qu’on les a écrites', () => {
    const projectId = seedProject();
    const ticket = handle.db
      .insert(tickets)
      .values({
        projectId,
        reference: 'PP-2',
        title: 'Avec des listes',
        acceptanceCriteria: ['le panier se vide', 'le total repasse à zéro'],
        testIntentions: ['vider un panier à deux articles'],
        dependsOn: ['PP-1'],
      })
      .returning().get();

    expect(ticket!.acceptanceCriteria).toEqual(['le panier se vide', 'le total repasse à zéro']);
    expect(ticket!.testIntentions).toEqual(['vider un panier à deux articles']);
    expect(ticket!.dependsOn).toEqual(['PP-1']);
  });
});

describe('intégrité référentielle', () => {
  // Le schéma annonce des cascades ; ces tests vérifient qu'elles s'appliquent
  // vraiment. Sans clés étrangères actives, elles seraient purement
  // décoratives et la base accumulerait des orphelins en silence.
  it('refuse un ticket rattaché à un projet inexistant', () => {
    expect(() =>
      handle.db
        .insert(tickets)
        .values({ projectId: 'projet-fantome', reference: 'PP-1', title: 'Orphelin' })
        .run(),
    ).toThrow(/FOREIGN KEY/i);
  });

  it('efface tout ce qui pend à un ticket supprimé', () => {
    const projectId = seedProject();
    const ticketId = seedTicket(projectId);

    const run = handle.db
      .insert(runs)
      .values({ ticketId, role: 'implement', providerId: 'claude-code', providerVendor: 'anthropic' })
      .returning().get();

    handle.db.insert(gates).values({ runId: run!.id, kind: 'tests', passed: true }).run();
    handle.db.insert(verdicts).values({ runId: run!.id, verdict: 'approved' }).run();
    handle.db.insert(artifacts).values({ ticketId, kind: 'image', path: 'assets/a.png' }).run();
    handle.db
      .insert(comments)
      .values({ projectId, ticketId, author: 'human', authorLabel: 'toi', body: 'note' })
      .run();
    handle.db.insert(events).values({ projectId, ticketId, type: 'ticket.activity' }).run();

    handle.db.delete(tickets).where(eq(tickets.id, ticketId)).run();

    expect(handle.db.select().from(runs).all()).toHaveLength(0);
    expect(handle.db.select().from(gates).all()).toHaveLength(0);
    expect(handle.db.select().from(verdicts).all()).toHaveLength(0);
    expect(handle.db.select().from(artifacts).all()).toHaveLength(0);
    expect(handle.db.select().from(comments).all()).toHaveLength(0);
    expect(handle.db.select().from(events).all()).toHaveLength(0);
  });

  it('garde les événements de projet qui n’appartiennent à aucun ticket', () => {
    const projectId = seedProject();
    const ticketId = seedTicket(projectId);

    handle.db.insert(events).values({ projectId, type: 'scheduler.idle' }).run();
    handle.db.insert(events).values({ projectId, ticketId, type: 'ticket.activity' }).run();

    handle.db.delete(tickets).where(eq(tickets.id, ticketId)).run();

    const survivants = handle.db.select().from(events).all();
    expect(survivants).toHaveLength(1);
    expect(survivants[0]!.type).toBe('scheduler.idle');
  });

  it('interdit deux fois la même référence dans un projet', () => {
    const projectId = seedProject();
    seedTicket(projectId, 'PP-7');

    expect(() =>
      handle.db.insert(tickets).values({ projectId, reference: 'PP-7', title: 'Doublon' }).run(),
    ).toThrow(/UNIQUE/i);
  });

  it('laisse deux projets porter la même référence', () => {
    // La référence vient du cadrage, pas de l'outil : deux dépôts numérotent
    // chacun à partir de 1 sans avoir à se concerter.
    seedTicket(seedProject('alpha'), 'PP-1');
    expect(() => seedTicket(seedProject('beta'), 'PP-1')).not.toThrow();
  });

  it('n’accepte qu’un verdict par run', () => {
    const ticketId = seedTicket(seedProject());
    const run = handle.db
      .insert(runs)
      .values({ ticketId, role: 'review', providerId: 'gemini', providerVendor: 'google' })
      .returning().get();

    handle.db.insert(verdicts).values({ runId: run!.id, verdict: 'rejected' }).run();

    expect(() =>
      handle.db.insert(verdicts).values({ runId: run!.id, verdict: 'approved' }).run(),
    ).toThrow(/UNIQUE/i);
  });
});

describe('séparation implémenteur / juge', () => {
  it('conserve l’éditeur dans le run, pas seulement l’instance', () => {
    // Deux instances d'un même modèle ont deux identifiants et un seul
    // éditeur : c'est le vendor qui dit si le juge est indépendant. Le lire
    // depuis la ligne, et non depuis la configuration courante, garde la
    // preuve valable même après une réécriture de celle-ci.
    const ticketId = seedTicket(seedProject());

    handle.db
      .insert(runs)
      .values({ ticketId, role: 'implement', providerId: 'claude-code', providerVendor: 'anthropic' })
      .run();
    handle.db
      .insert(runs)
      .values({ ticketId, role: 'review', providerId: 'claude-code-2', providerVendor: 'anthropic' })
      .run();

    const [implement] = handle.db
      .select()
      .from(runs)
      .where(and(eq(runs.ticketId, ticketId), eq(runs.role, 'implement')))
      .all();
    const [review] = handle.db
      .select()
      .from(runs)
      .where(and(eq(runs.ticketId, ticketId), eq(runs.role, 'review')))
      .all();

    expect(implement!.providerId).not.toBe(review!.providerId);
    expect(implement!.providerVendor).toBe(review!.providerVendor);
  });
});

describe('fil de commentaires', () => {
  it('repère une demande de décision non résolue', () => {
    const projectId = seedProject();
    const ticketId = seedTicket(projectId);

    handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude-code',
        body: 'Quelle stratégie de cache pour le panier ?',
        options: [
          { title: 'En mémoire', description: 'Simple, perdu au redémarrage.' },
          { title: 'En base', description: 'Survit au redémarrage, une table de plus.' },
        ],
        recommended: 'En base',
      })
      .run();

    handle.db
      .insert(comments)
      .values({ projectId, ticketId, author: 'human', authorLabel: 'toi', body: 'note libre' })
      .run();

    const ouvertes = handle.db
      .select()
      .from(comments)
      .where(and(eq(comments.type, 'decision_request'), isNull(comments.resolvedAt)))
      .all();

    expect(ouvertes).toHaveLength(1);
    expect(ouvertes[0]!.options).toHaveLength(2);
    expect(ouvertes[0]!.recommended).toBe('En base');
  });

  it('cesse de retenir le ticket une fois la réponse enregistrée', () => {
    const projectId = seedProject();
    const ticketId = seedTicket(projectId);

    const demande = handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId,
        type: 'decision_request',
        author: 'agent',
        authorLabel: 'claude-code',
        body: 'Quelle stratégie de cache ?',
      })
      .returning().get();

    handle.db
      .insert(comments)
      .values({
        projectId,
        ticketId,
        type: 'decision_answer',
        author: 'human',
        authorLabel: 'toi',
        body: 'En base.',
      })
      .run();
    handle.db
      .update(comments)
      .set({ resolvedAt: new Date() })
      .where(eq(comments.id, demande!.id))
      .run();

    const ouvertes = handle.db
      .select()
      .from(comments)
      .where(and(eq(comments.type, 'decision_request'), isNull(comments.resolvedAt)))
      .all();

    expect(ouvertes).toHaveLength(0);
  });
});

describe('état des fournisseurs', () => {
  it('survit à la fermeture de la base', () => {
    // L'invariant que cette table existe pour tenir : un quota épuisé ne se
    // redécouvre pas. Aucun contrôle de santé ne le voit — la commande répond
    // et s'annonce disponible — seul un run raté le révèle. Le garder en
    // mémoire, c'est le repayer d'un run à chaque redémarrage du service.
    const dossier = mkdtempSync(join(tmpdir(), 'aiw-test-'));
    const fichier = join(dossier, 'aiw.db');

    try {
      const premier = openDatabase({ file: fichier });
      premier.db
        .insert(providerState)
        .values({
          providerId: 'claude-code',
          vendor: 'anthropic',
          exhaustedAt: new Date('2026-08-20T10:00:00Z'),
          resetsAt: new Date('2026-08-20T15:00:00Z'),
          detail: 'limite de forfait atteinte',
        })
        .run();
      premier.close();

      const second = openDatabase({ file: fichier });
      const [etat] = second.db
        .select()
        .from(providerState)
        .where(eq(providerState.providerId, 'claude-code'))
        .all();
      second.close();

      expect(etat!.vendor).toBe('anthropic');
      expect(etat!.exhaustedAt).toEqual(new Date('2026-08-20T10:00:00Z'));
      expect(etat!.resetsAt).toEqual(new Date('2026-08-20T15:00:00Z'));
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  });

  it('n’est pas rattaché à un projet', () => {
    // Un quota appartient à un compte, pas à un dépôt : deux projets qui
    // tapent dans le même forfait doivent voir le même épuisement.
    handle.db.insert(providerState).values({ providerId: 'gemini', vendor: 'google' }).run();

    const [etat] = handle.db.select().from(providerState).all();
    expect(etat!.exhaustedAt).toBeNull();
    expect(Object.keys(etat!)).not.toContain('projectId');
  });
});
