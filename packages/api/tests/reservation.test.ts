import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Database$ } from '../src/db/client.js';
import { projects, tickets } from '../src/db/schema.js';

/**
 * La réservation d'un ticket, éprouvée sur une base FICHIER ouverte deux fois.
 *
 * Deux connexions distinctes sur le même fichier, c'est ce que sont deux
 * processus — un service relancé pendant que l'ancien n'est pas encore mort,
 * ou une commande lancée à la main à côté du serveur. Une base en mémoire ne
 * saurait pas reproduire ce cas : chaque ouverture y est une base à part.
 *
 * L'étape 2 ne fournit que la colonne et sa garantie. L'ordonnanceur qui s'en
 * sert vient plus tard.
 */

/** Au-delà, une réservation est tenue pour abandonnée par un processus mort. */
const CLAIM_TTL_MS = 60 * 60 * 1000;

let dossier: string;
let fichier: string;
let a: Database$;
let b: Database$;

beforeEach(() => {
  dossier = mkdtempSync(join(tmpdir(), 'aiw-claim-'));
  fichier = join(dossier, 'aiw.db');
  a = openDatabase({ file: fichier });
  // La deuxième connexion ne rejoue pas les migrations : elles sont déjà là.
  b = openDatabase({ file: fichier, migrateOnOpen: false });
});

afterEach(() => {
  a.close();
  b.close();
  rmSync(dossier, { recursive: true, force: true });
});

function seedReadyTicket(reference = 'PP-1'): { projectId: string; ticketId: string } {
  const project = a.db.insert(projects).values({ name: 'pilote', repoPath: './p' }).returning().get();
  const ticket = a.db
    .insert(tickets)
    .values({ projectId: project!.id, reference, title: 'Prêt à partir', phase: 'ready' })
    .returning().get();

  return { projectId: project!.id, ticketId: ticket!.id };
}

/** Le geste exact de l'ordonnanceur : réserver, ou repartir les mains vides. */
function claim(handle: Database$, ticketId: string): boolean {
  const claimed = handle.db
    .update(tickets)
    .set({ claimedAt: new Date() })
    .where(and(eq(tickets.id, ticketId), isNull(tickets.claimedAt)))
    .returning()
    .all();

  return claimed.length === 1;
}

describe('réservation atomique', () => {
  it('n’accorde le ticket qu’à un seul demandeur', () => {
    const { ticketId } = seedReadyTicket();

    expect(claim(a, ticketId)).toBe(true);
    // Le second arrive après : il repart sans ticket plutôt que de lancer un
    // deuxième agent sur le même worktree.
    expect(claim(b, ticketId)).toBe(false);
  });

  it('rend le ticket au suivant une fois la réservation levée', () => {
    const { ticketId } = seedReadyTicket();

    expect(claim(a, ticketId)).toBe(true);

    // Un run se termine, bien ou mal : la réservation tombe quoi qu'il arrive.
    a.db.update(tickets).set({ claimedAt: null }).where(eq(tickets.id, ticketId)).run();

    expect(claim(b, ticketId)).toBe(true);
  });

  it('ne laisse jamais le compteur de réservations dépasser un', () => {
    const { ticketId } = seedReadyTicket();

    const gagnants = [claim(a, ticketId), claim(b, ticketId), claim(a, ticketId)];
    expect(gagnants.filter(Boolean)).toHaveLength(1);
  });
});

describe('réservations abandonnées', () => {
  it('libère celles d’un processus mort et garde les vivantes', () => {
    // Sans ce nettoyage, un arrêt brutal laisse des tickets réservés pour
    // toujours : l'ordonnanceur les ignore sans rien signaler et la file
    // s'arrête en silence — le mode d'échec le plus dur à diagnostiquer,
    // parce qu'il ressemble à « il ne se passe rien ».
    const project = a.db.insert(projects).values({ name: 'pilote', repoPath: './p' }).returning().get();

    const perime = a.db
      .insert(tickets)
      .values({
        projectId: project!.id,
        reference: 'PP-1',
        title: 'Réservé par un mort',
        phase: 'ready',
        claimedAt: new Date(Date.now() - CLAIM_TTL_MS - 60_000),
      })
      .returning().get();

    const vivant = a.db
      .insert(tickets)
      .values({
        projectId: project!.id,
        reference: 'PP-2',
        title: 'En cours pour de vrai',
        phase: 'ready',
        claimedAt: new Date(Date.now() - 60_000),
      })
      .returning().get();

    const seuil = new Date(Date.now() - CLAIM_TTL_MS);
    a.db.update(tickets).set({ claimedAt: null }).where(lt(tickets.claimedAt, seuil)).run();

    const relu = (id: string) => a.db.select().from(tickets).where(eq(tickets.id, id)).all()[0]!;

    expect(relu(perime!.id).claimedAt).toBeNull();
    expect(relu(vivant!.id).claimedAt).not.toBeNull();

    // Et le ticket libéré repart normalement.
    expect(claim(b, perime!.id)).toBe(true);
  });
});
