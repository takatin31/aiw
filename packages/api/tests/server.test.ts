import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectSnapshot, TicketSnapshot } from '@aiw/core';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { artifacts, comments, events, projects, tickets } from '../src/db/schema.js';
import { addProvider, assignRole } from '../src/config/edit.js';
import { createServer } from '../src/http/server.js';
import { EventFeed } from '../src/http/feed.js';

let handle: Database$;
let app: FastifyInstance;
let projectId: string;
let depot: string;

beforeEach(async () => {
  handle = openTestDatabase();
  depot = mkdtempSync(join(tmpdir(), 'aiw-http-'));

  projectId = handle.db
    .insert(projects)
    .values({ name: 'pilote', repoPath: depot, commands: { tests: 'npm test' } })
    .returning()
    .get()!.id;

  app = createServer({ db: handle.db, projectId });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  handle.close();
  rmSync(depot, { recursive: true, force: true });
});

function ticket(reference: string, extra: Record<string, unknown> = {}): string {
  return handle.db
    .insert(tickets)
    .values({ projectId, reference, title: `Ticket ${reference}`, ...extra })
    .returning()
    .get()!.id;
}

describe('photo du projet', () => {
  it('sert un snapshot autosuffisant', async () => {
    ticket('PP-1', { phase: 'needs_human', holdReason: 'Ajoute des critères.' });

    const réponse = await app.inject({ method: 'GET', url: '/api/snapshot' });
    const snapshot = réponse.json<ProjectSnapshot>();

    expect(réponse.statusCode).toBe(200);
    expect(snapshot.tickets).toHaveLength(1);
    expect(snapshot.attention[0]!.summary).toMatch(/Ajoute des critères/);
    // Sans ordonnanceur branché, il n'y a pas de motif d'inactivité à donner.
    expect(snapshot.idleReason).toBeNull();
  });

  it('donne le détail d’un ticket', async () => {
    ticket('PP-1');

    const réponse = await app.inject({ method: 'GET', url: '/api/tickets/PP-1' });
    const detail = réponse.json<TicketSnapshot>();

    expect(detail.ticket.reference).toBe('PP-1');
    expect(detail.runs).toEqual([]);
    expect(detail.comments).toEqual([]);
  });

  it('répond 404 pour un ticket inconnu', async () => {
    const réponse = await app.inject({ method: 'GET', url: '/api/tickets/PP-404' });
    expect(réponse.statusCode).toBe(404);
  });

  it('expose la configuration du projet', async () => {
    const réponse = await app.inject({ method: 'GET', url: '/api/projet' });

    expect(réponse.json<{ nom: string }>().nom).toBe('pilote');
    expect(réponse.json<{ commandes: Record<string, string> }>().commandes['tests']).toBe('npm test');
  });
});

describe('état des agents', () => {
  it('dit si le juge est indépendant', async () => {
    // La promesse principale du produit : calculée côté serveur pour que deux
    // écrans ne puissent pas se contredire.
    addProvider(handle.db, { id: 'claude', adapter: 'claude-code' });
    addProvider(handle.db, { id: 'agy', adapter: 'antigravity' });
    assignRole(handle.db, { role: 'implement', provider: 'claude' });
    assignRole(handle.db, { role: 'review', provider: 'agy' });

    const réponse = await app.inject({ method: 'GET', url: '/api/agents' });
    const état = réponse.json<{ jugeIndependant: boolean; fournisseurs: unknown[] }>();

    expect(état.jugeIndependant).toBe(true);
    expect(état.fournisseurs).toHaveLength(2);
  });

  it('ne prétend pas à l’indépendance quand un rôle manque', async () => {
    addProvider(handle.db, { id: 'claude', adapter: 'claude-code' });
    assignRole(handle.db, { role: 'implement', provider: 'claude' });

    const réponse = await app.inject({ method: 'GET', url: '/api/agents' });
    expect(réponse.json<{ jugeIndependant: boolean }>().jugeIndependant).toBe(false);
  });
});

describe('actions', () => {
  it('met un ticket en file', async () => {
    ticket('PP-1', { phase: 'needs_human', holdReason: 'un motif' });

    const réponse = await app.inject({ method: 'POST', url: '/api/tickets/PP-1/lancer' });

    expect(réponse.statusCode).toBe(200);
    expect(
      handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!.phase,
    ).toBe('ready');
  });

  it('refuse en 409 quand le ticket travaille déjà', async () => {
    // Un refus attendu n'est pas une panne : il se répond en 4xx, avec sa raison.
    ticket('PP-1', { phase: 'implement' });

    const réponse = await app.inject({ method: 'POST', url: '/api/tickets/PP-1/lancer' });

    expect(réponse.statusCode).toBe(409);
    expect(réponse.json<{ erreur: string }>().erreur).toMatch(/travaille déjà/);
  });

  it('exige un motif pour mettre de côté', async () => {
    ticket('PP-1', { phase: 'ready' });

    const réponse = await app.inject({
      method: 'POST',
      url: '/api/tickets/PP-1/de-cote',
      payload: { motif: '   ' },
    });

    expect(réponse.statusCode).toBe(409);
    expect(réponse.json<{ erreur: string }>().erreur).toMatch(/doit dire pourquoi/);
  });

  it('ajoute une note au fil', async () => {
    ticket('PP-1');

    await app.inject({
      method: 'POST',
      url: '/api/tickets/PP-1/commentaires',
      payload: { texte: 'attention au cas limite' },
    });

    const detail = (
      await app.inject({ method: 'GET', url: '/api/tickets/PP-1' })
    ).json<TicketSnapshot>();

    expect(detail.comments).toHaveLength(1);
    expect(detail.comments[0]!.body).toBe('attention au cas limite');
  });

  it('répond à une décision et la résout', async () => {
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

    const réponse = await app.inject({
      method: 'POST',
      url: `/api/decisions/${demande.id}/reponse`,
      payload: { reponse: 'En base.' },
    });

    expect(réponse.statusCode).toBe(200);

    const snapshot = (await app.inject({ method: 'GET', url: '/api/snapshot' })).json<ProjectSnapshot>();
    // La demande résolue disparaît de la liste d'attention.
    expect(snapshot.attention.filter((i) => i.kind === 'decision')).toHaveLength(0);
  });

  it('accepte les accents dans les corps de requete', async () => {
    // Tout le produit est en francais : un motif ou une note sans accent
    // n'existe pas. Un corps mal mesure serait rejete avant d'arriver.
    ticket('PP-1', { phase: 'ready' });

    const reponse = await app.inject({
      method: 'POST',
      url: '/api/tickets/PP-1/de-cote',
      payload: { motif: 'essai termine — critères à préciser' },
    });

    expect(reponse.statusCode).toBe(200);
    expect(
      handle.db.select().from(tickets).where(eq(tickets.reference, 'PP-1')).all()[0]!.holdReason,
    ).toBe('essai termine — critères à préciser');
  });

  it('dit que rien ne tournait quand on arrête un ticket au repos', async () => {
    ticket('PP-1');

    const réponse = await app.inject({ method: 'POST', url: '/api/tickets/PP-1/arreter' });
    expect(réponse.json<{ message: string }>().message).toMatch(/Rien ne tournait/);
  });
});

describe('contenu d’un artefact', () => {
  it('sert l’image depuis le dépôt', async () => {
    mkdirSync(join(depot, 'assets'), { recursive: true });
    writeFileSync(join(depot, 'assets', 'logo.svg'), '<svg/>');

    const id = ticket('PP-1', { kind: 'asset' });
    const artefact = handle.db
      .insert(artifacts)
      .values({ ticketId: id, kind: 'image', path: 'assets/logo.svg' })
      .returning()
      .get()!;

    const réponse = await app.inject({ method: 'GET', url: `/api/artefacts/${artefact.id}/contenu` });

    expect(réponse.statusCode).toBe(200);
    expect(réponse.headers['content-type']).toMatch(/svg/);
  });

  it('refuse un chemin qui sort du dépôt', async () => {
    // Un « ../ » glissé en base servirait n'importe quel fichier de la machine.
    const id = ticket('PP-1', { kind: 'asset' });
    const artefact = handle.db
      .insert(artifacts)
      .values({ ticketId: id, kind: 'image', path: '../../../etc/passwd' })
      .returning()
      .get()!;

    const réponse = await app.inject({ method: 'GET', url: `/api/artefacts/${artefact.id}/contenu` });

    expect(réponse.statusCode).toBe(400);
  });

  it('répond 404 quand le fichier a disparu du dépôt', async () => {
    const id = ticket('PP-1', { kind: 'asset' });
    const artefact = handle.db
      .insert(artifacts)
      .values({ ticketId: id, kind: 'image', path: 'assets/absent.png' })
      .returning()
      .get()!;

    const réponse = await app.inject({ method: 'GET', url: `/api/artefacts/${artefact.id}/contenu` });
    expect(réponse.statusCode).toBe(404);
  });
});

describe('journal relu en flux', () => {
  it('ne rejoue pas le passé pour un flux qui démarre', () => {
    // Une interface qui se connecte veut la suite, pas l'historique entier.
    const id = ticket('PP-1');
    handle.db
      .insert(events)
      .values({ projectId, ticketId: id, type: 'run.started', payload: { role: 'spec' } })
      .run();

    const feed = new EventFeed(handle.db, projectId);
    expect(feed.since(feed.head()).events).toHaveLength(0);
  });

  it('rend les événements survenus depuis le curseur', () => {
    const id = ticket('PP-1');
    const feed = new EventFeed(handle.db, projectId);
    const départ = feed.head();

    handle.db
      .insert(events)
      .values({
        projectId,
        ticketId: id,
        type: 'ticket.phase_changed',
        payload: { from: 'ready', to: 'implement' },
      })
      .run();

    const page = feed.since(départ);

    expect(page.events).toHaveLength(1);
    expect(page.events[0]!.event).toEqual({
      type: 'ticket.phase_changed',
      ticketReference: 'PP-1',
      from: 'ready',
      to: 'implement',
    });
    expect(page.cursor).toBeGreaterThan(départ);
  });

  it('avance le curseur même sur un type qu’il ignore', () => {
    // Sans cela, une ligne inconnue serait relue à chaque tour, indéfiniment.
    const id = ticket('PP-1');
    const feed = new EventFeed(handle.db, projectId);
    const départ = feed.head();

    handle.db
      .insert(events)
      .values({ projectId, ticketId: id, type: 'type.inconnu', payload: {} })
      .run();

    const page = feed.since(départ);

    expect(page.events).toHaveLength(0);
    expect(page.cursor).toBeGreaterThan(départ);
  });

  it('porte un événement d’ordonnanceur sans ticket', () => {
    const feed = new EventFeed(handle.db, projectId);
    const départ = feed.head();

    handle.db
      .insert(events)
      .values({ projectId, type: 'provider.exhausted', payload: { provider: 'claude' } })
      .run();

    const page = feed.since(départ);
    expect(page.events[0]!.event).toEqual({ type: 'provider.exhausted', provider: 'claude' });
  });

  it('ouvre le flux en annonçant son curseur', async () => {
    // Le client doit savoir d'où il repart avant qu'un événement n'arrive.
    const réponse = await app.inject({
      method: 'GET',
      url: '/api/flux',
      // `inject` attend une fin de réponse : on coupe dès la première écriture.
      payloadAsStream: true,
    });

    // Un événement SSE arrive en plusieurs morceaux : on accumule jusqu'à la
    // ligne vide qui le termine.
    const morceau: string = await new Promise((resolve) => {
      let vu = '';
      réponse.stream().on('data', (chunk: Buffer) => {
        vu += chunk.toString();
        if (vu.includes('\n\n')) resolve(vu);
      });
    });

    expect(réponse.headers['content-type']).toMatch(/text\/event-stream/);
    expect(morceau).toMatch(/event: ouvert/);
    expect(morceau).toMatch(/"cursor"/);
  });
});
