import { sql } from 'drizzle-orm';
import type { DomainEvent, TicketPhase } from '@aiw/core';
import type { Db } from '../db/client.js';

/**
 * Le journal relu en flux.
 *
 * Les événements ne sont pas diffusés par celui qui les écrit : ils sont RELUS
 * depuis la table. Un bus en mémoire aurait été plus direct, mais il n'aurait
 * rien à montrer après un redémarrage, et l'ordonnanceur peut très bien tourner
 * dans un autre processus que le serveur. La table est déjà la source de
 * vérité — autant n'en avoir qu'une.
 */

export interface FeedPage {
  /** À redonner tel quel au prochain appel. */
  cursor: number;
  events: { id: number; event: DomainEvent }[];
}

interface LigneJournal {
  seq: number;
  type: string;
  payload: string | null;
  reference: string | null;
}

function objet(payload: string | null): Record<string, unknown> {
  if (!payload) return {};

  try {
    return JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Traduit une ligne du journal en événement du domaine.
 *
 * Rend `null` pour ce que l'interface ne sait pas interpréter : un type
 * inconnu vaut mieux ignoré qu'envoyé à moitié rempli.
 */
export function toDomainEvent(ligne: LigneJournal): DomainEvent | null {
  const p = objet(ligne.payload);
  const reference = ligne.reference ?? '';

  switch (ligne.type) {
    case 'ticket.phase_changed':
      return {
        type: 'ticket.phase_changed',
        ticketReference: reference,
        from: p['from'] as TicketPhase,
        to: p['to'] as TicketPhase,
      };

    case 'ticket.activity':
      return {
        type: 'ticket.activity',
        ticketReference: reference,
        text: String(p['text'] ?? ''),
      };

    case 'run.started':
      return {
        type: 'run.started',
        ticketReference: reference,
        role: String(p['role'] ?? ''),
        provider: String(p['provider'] ?? ''),
      };

    case 'run.finished':
      return {
        type: 'run.finished',
        ticketReference: reference,
        role: String(p['role'] ?? ''),
        ok: p['ok'] === true,
      };

    case 'provider.exhausted':
      return { type: 'provider.exhausted', provider: String(p['provider'] ?? '') };

    case 'artifact.created':
      return {
        type: 'artifact.created',
        ticketReference: reference,
        artifactId: String(p['artifactId'] ?? ''),
      };

    default:
      return null;
  }
}

export class EventFeed {
  constructor(
    private readonly db: Db,
    private readonly projectId: string,
  ) {}

  /** Le curseur d'un flux qui démarre maintenant : rien du passé ne sera rejoué. */
  head(): number {
    const ligne = this.db.get<{ seq: number | null }>(
      sql`SELECT MAX(rowid) AS seq FROM events WHERE project_id = ${this.projectId}`,
    );

    return ligne?.seq ?? 0;
  }

  /**
   * Ce qui s'est passé depuis le curseur. Le curseur rendu remplace l'ancien.
   *
   * `rowid` sert de curseur : SQLite l'attribue de façon croissante à chaque
   * insertion, ce que ni un UUID ni un horodatage ne garantissent. Deux
   * événements écrits dans la même milliseconde seraient indiscernables, et
   * l'un des deux se perdrait à la reconnexion.
   */
  since(cursor: number): FeedPage {
    const lignes = this.db.all<LigneJournal>(
      sql`
        SELECT e.rowid AS seq, e.type AS type, e.payload AS payload, t.reference AS reference
        FROM events e
        LEFT JOIN tickets t ON t.id = e.ticket_id
        WHERE e.project_id = ${this.projectId} AND e.rowid > ${cursor}
        ORDER BY e.rowid
        LIMIT 200
      `,
    );

    const events: FeedPage['events'] = [];
    let dernier = cursor;

    for (const ligne of lignes) {
      dernier = ligne.seq;

      const event = toDomainEvent(ligne);
      // Le curseur avance même sur un type ignoré : sans cela, une ligne
      // inconnue serait relue à chaque tour, indéfiniment.
      if (event) events.push({ id: ligne.seq, event });
    }

    return { cursor: dernier, events };
  }
}
