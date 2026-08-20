import type {
  ArtifactStatus,
  CommentAuthor,
  CommentType,
  GateKind,
  JudgeVerdict,
  RunRole,
  RunStatus,
  TicketKind,
  TicketPhase,
} from '@aiw/core';
import type { DecisionOption } from '@aiw/core';
import type { DecisionOptionRow } from './schema.js';
import type {
  ARTIFACT_STATUS_VALUES,
  COMMENT_AUTHOR_VALUES,
  COMMENT_TYPE_VALUES,
  GATE_KIND_VALUES,
  JUDGE_VERDICT_VALUES,
  RUN_ROLE_VALUES,
  RUN_STATUS_VALUES,
  TICKET_KIND_VALUES,
  TICKET_PHASE_VALUES,
} from './schema.js';

/**
 * Vérifie au typecheck que le schéma couvre EXACTEMENT le vocabulaire partagé.
 *
 * Ce fichier n'est jamais exécuté. Il existe pour qu'une divergence entre la
 * base et `@aiw/core` casse la compilation, plutôt que de se révéler par une
 * ligne illisible en base six semaines plus tard. `schema.ts` doit redire les
 * valeurs — drizzle-kit ne suit pas les imports entre paquets — et c'est ici
 * qu'on paie le prix de cette redite.
 *
 * `Exact` échoue dans les deux sens : une valeur en trop côté base est une
 * erreur autant qu'une valeur manquante.
 */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

type Values<T extends readonly unknown[]> = T[number];

const _phases: Exact<Values<typeof TICKET_PHASE_VALUES>, TicketPhase> = true;
const _kinds: Exact<Values<typeof TICKET_KIND_VALUES>, TicketKind> = true;
const _roles: Exact<Values<typeof RUN_ROLE_VALUES>, RunRole> = true;
const _statuses: Exact<Values<typeof RUN_STATUS_VALUES>, RunStatus> = true;
const _gates: Exact<Values<typeof GATE_KIND_VALUES>, GateKind> = true;
const _verdicts: Exact<Values<typeof JUDGE_VERDICT_VALUES>, JudgeVerdict> = true;
const _artifacts: Exact<Values<typeof ARTIFACT_STATUS_VALUES>, ArtifactStatus> = true;
const _commentTypes: Exact<Values<typeof COMMENT_TYPE_VALUES>, CommentType> = true;
const _commentAuthors: Exact<Values<typeof COMMENT_AUTHOR_VALUES>, CommentAuthor> = true;

/** La colonne `options` doit rendre exactement ce que l'interface sait afficher. */
const _decisionOptions: Exact<DecisionOptionRow, DecisionOption> = true;

export type { Exact };
void _phases;
void _kinds;
void _roles;
void _statuses;
void _gates;
void _verdicts;
void _artifacts;
void _commentTypes;
void _commentAuthors;
void _decisionOptions;
