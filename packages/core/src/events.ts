/**
 * Événements diffusés par l'API vers l'interface (flux temps réel).
 *
 * Un événement dit ce qui vient de changer ; l'interface décide si elle
 * redemande un snapshot. On ne fait pas transiter d'état métier ici.
 */
import type { TicketPhase } from './domain.js';

export type DomainEvent =
  | { type: 'ticket.phase_changed'; ticketReference: string; from: TicketPhase; to: TicketPhase }
  | { type: 'ticket.activity'; ticketReference: string; text: string }
  | { type: 'run.started'; ticketReference: string; role: string; provider: string }
  | { type: 'run.finished'; ticketReference: string; role: string; ok: boolean }
  | { type: 'attention.changed' }
  | { type: 'provider.exhausted'; provider: string }
  | { type: 'artifact.created'; ticketReference: string; artifactId: string };
