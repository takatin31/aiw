import { and, eq } from 'drizzle-orm';
import type { TicketPhase } from '@aiw/core';
import type { Db } from '../db/client.js';
import { comments, events, tickets, type TicketRow } from '../db/schema.js';

/**
 * Ce que l'utilisateur peut déclencher.
 *
 * Chaque action dit ce qu'elle a fait, ou refuse en expliquant. Aucune ne
 * réussit à moitié : une action qui laisserait le ticket dans un état qu'on ne
 * sait pas nommer serait pire qu'un refus.
 */

export class ActionRefusee extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionRefusee';
  }
}

function trouver(db: Db, projectId: string, reference: string): TicketRow {
  const ticket = db
    .select()
    .from(tickets)
    .where(and(eq(tickets.projectId, projectId), eq(tickets.reference, reference)))
    .all()[0];

  if (!ticket) throw new ActionRefusee(`Aucun ticket « ${reference} ».`);
  return ticket;
}

function journaliser(db: Db, ticket: TicketRow, type: string, payload: Record<string, unknown>) {
  db.insert(events)
    .values({ projectId: ticket.projectId, ticketId: ticket.id, type, payload })
    .run();
}

/** Les phases depuis lesquelles un ticket peut être remis en file. */
const RELANÇABLES: readonly TicketPhase[] = ['spec', 'needs_human', 'blocked', 'done'];

/**
 * Met un ticket en file.
 *
 * C'est LA décision humaine du système : l'ordonnanceur ne prend que `ready`,
 * et rien d'autre ne l'y amène. Un ticket déjà en cours n'est pas relançable
 * sans être arrêté d'abord — deux agents sur le même worktree se marcheraient
 * dessus.
 */
export function lancer(db: Db, projectId: string, reference: string): string {
  const ticket = trouver(db, projectId, reference);

  if (ticket.phase === 'ready') return `« ${reference} » est déjà en file.`;

  if (!RELANÇABLES.includes(ticket.phase)) {
    throw new ActionRefusee(
      `« ${reference} » est en « ${ticket.phase} » : il travaille déjà. ` +
        'Mets-le de côté avant de le relancer.',
    );
  }

  db.update(tickets)
    .set({ phase: 'ready', holdReason: null, claimedAt: null, updatedAt: new Date() })
    .where(eq(tickets.id, ticket.id))
    .run();

  journaliser(db, ticket, 'ticket.phase_changed', { from: ticket.phase, to: 'ready' });

  return `« ${reference} » passe de « ${ticket.phase} » à « ready ».`;
}

/**
 * Met un ticket de côté.
 *
 * Le motif est obligatoire : un ticket retenu sans raison visible est
 * inutilisable — on ne sait ni quoi corriger, ni si l'outil a simplement
 * échoué.
 */
export function mettreDeCote(
  db: Db,
  projectId: string,
  reference: string,
  motif: string,
): string {
  const ticket = trouver(db, projectId, reference);

  if (!motif.trim()) {
    throw new ActionRefusee('Un ticket mis de côté doit dire pourquoi.');
  }

  db.update(tickets)
    .set({ phase: 'needs_human', holdReason: motif.trim(), claimedAt: null, updatedAt: new Date() })
    .where(eq(tickets.id, ticket.id))
    .run();

  journaliser(db, ticket, 'ticket.phase_changed', { from: ticket.phase, to: 'needs_human' });

  return `« ${reference} » est mis de côté.`;
}

/** Ajoute une note au fil. Elle repart dans le prompt du prochain run. */
export function commenter(
  db: Db,
  projectId: string,
  reference: string,
  texte: string,
): string {
  const ticket = trouver(db, projectId, reference);

  if (!texte.trim()) throw new ActionRefusee('Une note vide n’apprend rien à personne.');

  db.insert(comments)
    .values({
      projectId,
      ticketId: ticket.id,
      type: 'note',
      author: 'human',
      authorLabel: 'toi',
      body: texte.trim(),
    })
    .run();

  journaliser(db, ticket, 'ticket.activity', { text: 'note ajoutée' });

  return 'Note ajoutée.';
}

/**
 * Répond à une demande de décision, et libère le ticket.
 *
 * La réponse et la résolution vont ensemble, dans une transaction : une
 * demande marquée résolue sans réponse enregistrée laisserait le prochain run
 * sans l'information pour laquelle il s'était arrêté.
 */
export function repondre(
  db: Db,
  projectId: string,
  commentId: string,
  reponse: string,
): string {
  const demande = db.select().from(comments).where(eq(comments.id, commentId)).all()[0];

  if (!demande) throw new ActionRefusee('Cette demande n’existe pas.');
  if (demande.projectId !== projectId) throw new ActionRefusee('Cette demande est d’un autre projet.');
  if (demande.type !== 'decision_request') {
    throw new ActionRefusee('Ce message n’est pas une demande de décision.');
  }
  if (demande.resolvedAt !== null) throw new ActionRefusee('Cette demande est déjà résolue.');
  if (!reponse.trim()) throw new ActionRefusee('Une réponse vide ne débloque rien.');

  db.transaction(() => {
    db.insert(comments)
      .values({
        projectId,
        ticketId: demande.ticketId,
        type: 'decision_answer',
        author: 'human',
        authorLabel: 'toi',
        body: reponse.trim(),
      })
      .run();

    db.update(comments)
      .set({ resolvedAt: new Date() })
      .where(eq(comments.id, commentId))
      .run();
  });

  const ticket = db.select().from(tickets).where(eq(tickets.id, demande.ticketId)).all()[0];
  if (ticket) journaliser(db, ticket, 'ticket.activity', { text: 'décision tranchée' });

  return 'Réponse enregistrée. Le ticket peut repartir.';
}
