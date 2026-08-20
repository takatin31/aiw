/**
 * Vocabulaire du domaine, partagé par l'orchestrateur et l'interface.
 *
 * Toute valeur qu'affiche l'interface a son type ici. C'est le seul paquet sans
 * dépendance : il ne connaît ni la base, ni le serveur, ni Vue.
 */

/**
 * Phase d'un ticket.
 *
 *   spec → ready → implement → verify → done
 *                ↘ needs_human / blocked
 *
 * `ready` est la seule phase où l'ordonnanceur a le droit d'agir : y amener un
 * ticket est une décision humaine. Voir docs/02_ARCHITECTURE.md.
 */
export const TICKET_PHASES = [
  'spec',
  'ready',
  'implement',
  'verify',
  'done',
  'needs_human',
  'blocked',
] as const;
export type TicketPhase = (typeof TICKET_PHASES)[number];

/** Les phases où un ticket est encore vivant : ni terminé, ni mis de côté. */
export const ACTIVE_PHASES: readonly TicketPhase[] = [
  'spec',
  'ready',
  'implement',
  'verify',
] as const;

/** Nature d'un ticket : ce qu'il produit décide de qui peut le tenir. */
export const TICKET_KINDS = ['code', 'asset', 'decision', 'doc'] as const;
export type TicketKind = (typeof TICKET_KINDS)[number];

/** Rôle tenu par un agent pendant un run. */
export const RUN_ROLES = ['spec', 'implement', 'review'] as const;
export type RunRole = (typeof RUN_ROLES)[number];

export const RUN_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * Contrôles mécaniques exécutés par l'orchestrateur, jamais par un agent.
 *
 * `protected_paths` est à part : son échec signale une tentative de contourner
 * les fichiers figés, et ne repart jamais en correction automatique — c'est un
 * arrêt, pas un bug à corriger.
 */
export const GATE_KINDS = [
  'tests',
  'typecheck',
  'build',
  'lint',
  'protected_paths',
  'write_scope',
] as const;
export type GateKind = (typeof GATE_KINDS)[number];

/** Verdict rendu par l'agent juge. Rien d'autre n'est accepté. */
export const JUDGE_VERDICTS = ['approved', 'rejected'] as const;
export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

/** Ce qu'un agent peut faire. Sert à vérifier qu'un rôle est tenable. */
export const CAPABILITIES = [
  'REASONING',
  'STRUCTURED_OUTPUT',
  'TERMINAL',
  'CODE_WRITE',
  'FILE_EDIT',
  'CODE_REVIEW',
  'VISION',
  'IMAGE_GENERATION',
] as const;
export type Capability = (typeof CAPABILITIES)[number];
