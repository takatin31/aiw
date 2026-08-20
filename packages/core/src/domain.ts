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

/**
 * Statut d'un artefact produit par un ticket d'asset.
 *
 * Pas de « remplacé » : la version fait ce travail. L'interface affiche la
 * dernière version, et `rejected` dit « ne pas utiliser ».
 */
export const ARTIFACT_STATUSES = ['draft', 'approved', 'rejected'] as const;
export type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number];

/**
 * Nature d'un message dans le fil d'un ticket.
 *
 * Le fil est bidirectionnel : c'est la seule surface d'échange entre l'humain
 * et les agents. Un agent qui bute sur un choix qu'il n'a pas le droit de
 * trancher ne peut pas attendre au milieu d'un run — il dépose sa demande, le
 * run se termine, l'orchestrateur la publie ici et le ticket s'arrête.
 *
 * - `note` : texte libre humain. Ne bloque rien, et repart dans le prochain
 *   prompt du ticket quel que soit le rôle qui tourne ensuite.
 * - `decision_request` : posté au nom de l'agent. Tant qu'il n'est pas résolu,
 *   le ticket est retenu et la demande apparaît dans la liste d'attention.
 * - `decision_answer` : la réponse humaine. Elle résout la demande et libère
 *   le ticket.
 */
export const COMMENT_TYPES = ['note', 'decision_request', 'decision_answer'] as const;
export type CommentType = (typeof COMMENT_TYPES)[number];

/** Qui a écrit un message du fil. */
export const COMMENT_AUTHORS = ['human', 'agent'] as const;
export type CommentAuthor = (typeof COMMENT_AUTHORS)[number];

/**
 * Éditeur derrière un fournisseur.
 *
 * À distinguer de l'identifiant d'instance : deux abonnements Claude donnent
 * `claude-code` et `claude-code-2`, deux identifiants pour un seul éditeur —
 * donc un seul modèle. C'est le VENDOR qui dit si un juge est indépendant de
 * l'implémenteur ; les opposer par identifiant laisserait passer de
 * l'auto-évaluation.
 *
 * `openai` figure ici pour être reconnu et REFUSÉ comme agent : son quota est
 * réservé au cadrage, qui se fait hors de l'outil (ADR-0002).
 */
export const PROVIDER_VENDORS = ['anthropic', 'google', 'openai'] as const;
export type ProviderVendor = (typeof PROVIDER_VENDORS)[number];

/**
 * Éditeurs que l'outil ne doit jamais faire travailler.
 *
 * Un agent lancé sur ce compte consommerait le quota du cadrage — le plus rare
 * et le plus cher, et le seul qui ne se rattrape pas : sans cadrage, il n'y a
 * pas de ticket à exécuter.
 */
export const AGENT_FORBIDDEN_VENDORS: readonly ProviderVendor[] = ['openai'] as const;
