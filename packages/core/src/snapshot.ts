/**
 * Ce que l'API envoie à l'interface pour peindre un écran.
 *
 * Un snapshot est autosuffisant : l'interface ne recalcule rien, elle affiche.
 * Toute règle de décision (« ce ticket attend une action ») est tranchée côté
 * serveur et arrive déjà résolue.
 */
import type {
  ArtifactStatus,
  CommentAuthor,
  CommentType,
  GateKind,
  JudgeVerdict,
  RunRole,
  TicketKind,
  TicketPhase,
} from './domain.js';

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
  status: ArtifactStatus;
  version: number;
}

/** Une option proposée par un agent quand il demande une décision. */
export interface DecisionOption {
  title: string;
  description: string;
}

/**
 * Un message du fil d'un ticket, humain ou agent.
 *
 * `options` et `recommended` ne sont renseignés que sur une
 * `decision_request` : l'interface y affiche des boutons plutôt qu'un champ
 * libre, pour que répondre coûte un clic. Une `decision_request` dont
 * `resolvedAt` est nul retient le ticket.
 */
export interface CommentView {
  id: string;
  type: CommentType;
  author: CommentAuthor;
  /** Qui parle, tel qu'affiché : « toi », « claude-code », « gemini »… */
  authorLabel: string;
  body: string;
  options: DecisionOption[] | null;
  /** Titre de l'option conseillée par l'agent, s'il en désigne une. */
  recommended: string | null;
  resolvedAt: string | null;
  createdAt: string;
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
  comments: CommentView[];
}

/** Photo complète d'un projet à un instant. */
export interface ProjectSnapshot {
  attention: AttentionItem[];
  tickets: TicketView[];
  /** Pourquoi l'ordonnanceur ne lance rien, quand c'est le cas. */
  idleReason: string | null;
}
