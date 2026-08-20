/**
 * Ce que l'API envoie à l'interface pour peindre un écran.
 *
 * Un snapshot est autosuffisant : l'interface ne recalcule rien, elle affiche.
 * Toute règle de décision (« ce ticket attend une action ») est tranchée côté
 * serveur et arrive déjà résolue.
 */
import type { GateKind, JudgeVerdict, RunRole, TicketKind, TicketPhase } from './domain.js';

export interface TicketView {
  reference: string;
  title: string;
  phase: TicketPhase;
  kind: TicketKind;
  priority: number;
  /** Pourquoi le ticket n'avance pas, en une phrase actionnable. Sinon null. */
  holdReason: string | null;
  dependsOn: string[];
  updatedAt: string;
}

export interface GateView {
  kind: GateKind;
  ok: boolean;
  detail: string;
}

export interface RunView {
  role: RunRole;
  provider: string;
  ok: boolean;
  durationMs: number;
  startedAt: string;
}

export interface ArtifactView {
  id: string;
  kind: string;
  /** URL relative servie par l'API pour afficher l'image. */
  url: string;
  status: 'draft' | 'approved' | 'rejected';
  version: number;
}

/** Une chose qui attend une action de l'utilisateur. La liste unique de l'UI. */
export interface AttentionItem {
  ticketReference: string;
  ticketTitle: string;
  /** Trié par l'API, du plus urgent au moins urgent. */
  kind: 'decision' | 'blocked' | 'asset_review' | 'provider_exhausted';
  summary: string;
}

/** Verdict du juge, tel qu'affiché. */
export interface VerdictView {
  verdict: JudgeVerdict;
  reason: string;
  unmetCriteria: number[];
}

/** Détail d'un ticket ouvert dans l'interface. */
export interface TicketSnapshot {
  ticket: TicketView;
  runs: RunView[];
  gates: GateView[];
  artifacts: ArtifactView[];
  verdict: VerdictView | null;
}

/** Photo complète d'un projet à un instant. */
export interface ProjectSnapshot {
  attention: AttentionItem[];
  tickets: TicketView[];
  /** Pourquoi l'ordonnanceur ne lance rien, quand c'est le cas. */
  idleReason: string | null;
}
