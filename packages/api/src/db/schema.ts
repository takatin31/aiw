import { randomUUID } from 'node:crypto';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * Schéma de persistance. SQLite, fichier local — voir ADR-0001.
 *
 * Les listes de valeurs ci-dessous redisent le vocabulaire de `@aiw/core` au
 * lieu de l'importer : drizzle-kit charge ce fichier avec son propre
 * résolveur, qui ne suit pas les imports entre paquets. La cohérence n'est pas
 * laissée à la vigilance — `schema.guards.ts` la vérifie au typecheck, donc
 * toute divergence casse la compilation.
 */

export const TICKET_PHASE_VALUES = [
  'spec',
  'ready',
  'implement',
  'verify',
  'done',
  'needs_human',
  'blocked',
] as const;
export const TICKET_KIND_VALUES = ['code', 'asset', 'decision', 'doc'] as const;
export const RUN_ROLE_VALUES = ['spec', 'implement', 'review'] as const;
export const RUN_STATUS_VALUES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export const GATE_KIND_VALUES = [
  'tests',
  'typecheck',
  'build',
  'lint',
  'protected_paths',
  'write_scope',
] as const;
export const JUDGE_VERDICT_VALUES = ['approved', 'rejected'] as const;
export const ARTIFACT_STATUS_VALUES = ['draft', 'approved', 'rejected'] as const;
export const COMMENT_TYPE_VALUES = ['note', 'decision_request', 'decision_answer'] as const;
export const COMMENT_AUTHOR_VALUES = ['human', 'agent'] as const;

const id = () => text('id').primaryKey().$defaultFn(randomUUID);
const now = (name: string) =>
  integer(name, { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date());

/** Une option proposée par un agent qui demande une décision. */
export interface DecisionOptionRow {
  title: string;
  description: string;
}

export const projects = sqliteTable('projects', {
  id: id(),
  name: text('name').notNull(),
  /** Chemin du dépôt piloté, en absolu. */
  repoPath: text('repo_path').notNull(),
  /**
   * Commandes des contrôles mécaniques. Une entrée absente = contrôle SAUTÉ.
   *
   * Tout contrôle configuré est bloquant : un contrôle qu'on peut ignorer
   * n'est pas un contrôle, et c'est toute la promesse de l'outil. Pour ne pas
   * bloquer sur le lint, il suffit de ne pas le configurer.
   */
  commands: text('commands', { mode: 'json' })
    .$type<Partial<Record<'tests' | 'typecheck' | 'build' | 'lint', string>>>()
    .notNull()
    .default({}),
  /**
   * Motifs figés APRÈS la phase spec : l'agent d'implémentation ne peut plus y
   * toucher. Sans eux, rien n'empêcherait de réécrire les tests pour les faire
   * passer — la façon la plus simple de rendre vert n'importe quoi.
   */
  protectedPaths: text('protected_paths', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default([]),
  /** Où chaque nature de ticket a le droit d'écrire. Vérifié sur le diff. */
  writeScope: text('write_scope', { mode: 'json' })
    .$type<Record<string, { allow?: string[]; deny?: string[] }>>()
    .notNull()
    .default({}),
  createdAt: now('created_at'),
});

export const tickets = sqliteTable(
  'tickets',
  {
    id: id(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    /** Référence lisible, unique dans le projet. Par exemple PP-42. */
    reference: text('reference').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    kind: text('kind', { enum: TICKET_KIND_VALUES }).notNull().default('code'),
    phase: text('phase', { enum: TICKET_PHASE_VALUES }).notNull().default('spec'),
    priority: integer('priority').notNull().default(100),
    /**
     * Sans critère, rien ne permet de vérifier le travail : un ticket de code
     * qui en manque s'arrête plutôt que de laisser un agent inventer les siens.
     */
    acceptanceCriteria: text('acceptance_criteria', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default([]),
    /**
     * Intentions de test, en TEXTE et jamais en code : écrites au cadrage sans
     * voir le dépôt, des tests réels ne compileraient contre rien. La phase
     * SPEC les traduit sur place.
     */
    testIntentions: text('test_intentions', { mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Références des tickets attendus, pas leurs identifiants : le lot d'import se relit. */
    dependsOn: text('depends_on', { mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Renseigné pour une anomalie : le ticket dont elle découle. */
    parentTicketId: text('parent_ticket_id').references((): AnySQLiteColumn => tickets.id, {
      onDelete: 'set null',
    }),
    /** Au-delà de deux, plus d'anomalie automatique : on arrête la récursion. */
    anomalyDepth: integer('anomaly_depth').notNull().default(0),
    /** Contrat d'usage d'un ticket d'asset : à quoi il sert, où il se branche. */
    assetContract: text('asset_contract', { mode: 'json' }).$type<Record<string, unknown>>(),
    /**
     * Réservation par l'ordonnanceur. NULL = libre.
     *
     * C'est le support de la réservation atomique : le départ se joue par un
     * `UPDATE … WHERE claimed_at IS NULL`, jamais par une lecture suivie d'une
     * écriture. Deux inspections concurrentes ne peuvent pas retenir le même
     * ticket, et un processus mort laisse une réservation qu'un TTL libère.
     */
    claimedAt: integer('claimed_at', { mode: 'timestamp_ms' }),
    /**
     * Pourquoi ce ticket n'avance pas, en une phrase qui dit quoi faire.
     * Un ticket retenu sans motif visible est inutilisable : on ne sait ni
     * quoi corriger, ni si l'outil a simplement échoué en silence.
     */
    holdReason: text('hold_reason'),
    branch: text('branch'),
    /** Commit de référence, cible du retour arrière. */
    baseCommit: text('base_commit'),
    createdAt: now('created_at'),
    updatedAt: now('updated_at'),
  },
  (t) => [
    uniqueIndex('tickets_project_reference_idx').on(t.projectId, t.reference),
    index('tickets_project_phase_idx').on(t.projectId, t.phase),
  ],
);

/**
 * Un ticket n'a pas un agent : il accumule des runs. C'est ce qui rend l'audit,
 * la reprise et l'annulation triviaux.
 */
export const runs = sqliteTable(
  'runs',
  {
    id: id(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    role: text('role', { enum: RUN_ROLE_VALUES }).notNull(),
    /** Instance appelée : `claude-code`, `claude-code-2`… */
    providerId: text('provider_id').notNull(),
    /**
     * Éditeur derrière l'instance : `anthropic`, `google`…
     *
     * Recopié dans la ligne plutôt que relu depuis la configuration, parce que
     * c'est lui qui porte la preuve « le juge n'est pas l'implémenteur » :
     * `claude-code` et `claude-code-2` ont deux identifiants mais un seul
     * modèle, et les opposer serait de l'auto-évaluation. Une preuve qui
     * dépendrait de la configuration courante se périmerait à la première
     * édition de celle-ci.
     */
    providerVendor: text('provider_vendor').notNull(),
    status: text('status', { enum: RUN_STATUS_VALUES }).notNull().default('pending'),
    attempt: integer('attempt').notNull().default(1),
    /** Renseignés au démarrage : permettent la reprise après un arrêt brutal. */
    pid: integer('pid'),
    worktreePath: text('worktree_path'),
    baseCommit: text('base_commit'),
    headCommit: text('head_commit'),
    summary: text('summary'),
    error: text('error'),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }),
    endedAt: integer('ended_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('runs_ticket_idx').on(t.ticketId)],
);

/**
 * Contrôles exécutés par l'orchestrateur sur le diff, jamais déclarés par un
 * agent. Un résultat est un fait mesuré, attaché au run qui l'a subi.
 */
export const gates = sqliteTable(
  'gates',
  {
    id: id(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: GATE_KIND_VALUES }).notNull(),
    passed: integer('passed', { mode: 'boolean' }).notNull(),
    exitCode: integer('exit_code'),
    output: text('output').notNull().default(''),
    ranAt: now('ran_at'),
  },
  (t) => [index('gates_run_idx').on(t.runId)],
);

/**
 * Verdict de l'agent juge. Table à part plutôt que colonnes sur `runs` : seul
 * un run de relecture en produit un, et il en produit exactement un.
 */
export const verdicts = sqliteTable('verdicts', {
  id: id(),
  runId: text('run_id')
    .notNull()
    .unique()
    .references(() => runs.id, { onDelete: 'cascade' }),
  verdict: text('verdict', { enum: JUDGE_VERDICT_VALUES }).notNull(),
  reason: text('reason').notNull().default(''),
  /** Indices, dans la liste du ticket, des critères que le juge estime non tenus. */
  unmetCriteria: text('unmet_criteria', { mode: 'json' }).$type<number[]>().notNull().default([]),
  createdAt: now('created_at'),
});

export const artifacts = sqliteTable(
  'artifacts',
  {
    id: id(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    path: text('path').notNull(),
    status: text('status', { enum: ARTIFACT_STATUS_VALUES }).notNull().default('draft'),
    /** L'interface affiche la dernière version ; c'est ce qui remplace un statut « remplacé ». */
    version: integer('version').notNull().default(1),
    reviewNote: text('review_note'),
    createdAt: now('created_at'),
    reviewedAt: integer('reviewed_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('artifacts_ticket_idx').on(t.ticketId)],
);

/**
 * Le fil d'un ticket : une seule surface d'échange entre l'humain et les agents.
 *
 * Un agent ne peut pas attendre une réponse au milieu d'un run. Quand il bute
 * sur un choix qu'il n'a pas le droit de trancher, il dépose sa demande, le run
 * se termine, l'orchestrateur la publie ici en `decision_request` et retient le
 * ticket. La réponse humaine arrive en `decision_answer`, résout la demande, et
 * repart dans le prompt du run suivant.
 *
 * Une `decision_request` dont `resolved_at` est nul est un item d'attention.
 */
export const comments = sqliteTable(
  'comments',
  {
    id: id(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    type: text('type', { enum: COMMENT_TYPE_VALUES }).notNull().default('note'),
    author: text('author', { enum: COMMENT_AUTHOR_VALUES }).notNull(),
    /** Qui parle, tel qu'affiché. */
    authorLabel: text('author_label').notNull(),
    body: text('body').notNull().default(''),
    /** Renseignés sur une `decision_request` seule : répondre doit coûter un clic. */
    options: text('options', { mode: 'json' }).$type<DecisionOptionRow[]>(),
    /** Titre de l'option conseillée par l'agent, s'il en désigne une. */
    recommended: text('recommended'),
    resolvedAt: integer('resolved_at', { mode: 'timestamp_ms' }),
    createdAt: now('created_at'),
  },
  (t) => [index('comments_ticket_created_idx').on(t.ticketId, t.createdAt)],
);

/**
 * Ce qu'on sait de l'état d'un fournisseur, et qu'on ne peut pas redécouvrir.
 *
 * Aucun contrôle de santé ne voit un quota vide : la commande répond, elle
 * s'annonce disponible, et c'est le run qui échoue. L'information ne vient donc
 * que d'un échec réel — la perdre, c'est la repayer d'un run à chaque fois.
 * Elle vivait en mémoire dans la version précédente, donc mourait à chaque
 * redémarrage ; en développement le service redémarre à chaque sauvegarde.
 *
 * Sans `project_id` : un quota appartient à un compte, pas à un dépôt.
 */
export const providerState = sqliteTable('provider_state', {
  providerId: text('provider_id').primaryKey(),
  vendor: text('vendor').notNull(),
  /** NULL = le fournisseur est utilisable. */
  exhaustedAt: integer('exhausted_at', { mode: 'timestamp_ms' }),
  /** Quand le quota revient. NULL = le fournisseur ne l'a pas dit. */
  resetsAt: integer('resets_at', { mode: 'timestamp_ms' }),
  detail: text('detail').notNull().default(''),
  updatedAt: now('updated_at'),
});

/**
 * Journal des événements. Une écriture, deux usages : la piste d'audit et le
 * flux temps réel. Un flux qui ne vivrait qu'en mémoire n'aurait rien à montrer
 * après un redémarrage, et l'écran de détail d'un ticket serait vide.
 *
 * `ticket_id` est facultatif — un événement d'ordonnanceur n'appartient à aucun
 * ticket — mais `project_id` ne l'est jamais.
 */
export const events = sqliteTable(
  'events',
  {
    id: id(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    ticketId: text('ticket_id').references(() => tickets.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
    createdAt: now('created_at'),
  },
  (t) => [
    index('events_project_created_idx').on(t.projectId, t.createdAt),
    index('events_ticket_created_idx').on(t.ticketId, t.createdAt),
  ],
);

export type ProjectRow = typeof projects.$inferSelect;
export type TicketRow = typeof tickets.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type GateRow = typeof gates.$inferSelect;
export type VerdictRow = typeof verdicts.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type CommentRow = typeof comments.$inferSelect;
export type ProviderStateRow = typeof providerState.$inferSelect;
export type EventRow = typeof events.$inferSelect;

/**
 * Instances de fournisseur déclarées par l'utilisateur, éditables depuis
 * l'interface.
 *
 * Une INSTANCE est un compte, pas un modèle : deux abonnements Claude donnent
 * deux lignes ici et un seul adaptateur. C'est ce qui rend le multi-comptes
 * exprimable sans mentir sur l'indépendance du juge.
 *
 * Ni le vendor ni les capacités ne sont stockés : ils appartiennent à
 * l'adaptateur, donc au code. Les rendre éditables laisserait déclarer que
 * Gemini sait tenir un terminal, et la validation ne vérifierait plus qu'une
 * affirmation de l'utilisateur contre elle-même.
 */
export const providers = sqliteTable('providers', {
  /** Choisi par l'utilisateur : « claude-perso », « claude-boulot ». */
  id: text('id').primaryKey(),
  /** Adaptateur dont cette instance dépend. Porte le vendor et les capacités. */
  adapter: text('adapter').notNull(),
  label: text('label').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  /** Ce qui distingue deux comptes du même adaptateur : profil, variable d'environnement. */
  settings: text('settings', { mode: 'json' }).$type<Record<string, string>>().notNull().default({}),
  createdAt: now('created_at'),
  updatedAt: now('updated_at'),
});

/**
 * Qui tient quel rôle. Une ligne par rôle, éditable depuis l'interface.
 *
 * `restrict` sur le titulaire : supprimer un fournisseur qui tient un rôle
 * laisserait la chaîne sans agent, et l'erreur n'apparaîtrait qu'au prochain
 * départ de ticket. Le code refuse avant, avec un message ; la contrainte est
 * le filet.
 */
export const roleBindings = sqliteTable('role_bindings', {
  role: text('role', { enum: RUN_ROLE_VALUES }).primaryKey(),
  providerId: text('provider_id')
    .notNull()
    .references(() => providers.id, { onDelete: 'restrict' }),
  /** Remplaçants, dans l'ordre. Des identifiants d'instance, vérifiés par le code. */
  fallback: text('fallback', { mode: 'json' }).$type<string[]>().notNull().default([]),
  updatedAt: now('updated_at'),
});

/** Réglages simples, un par clé. Édités depuis l'interface, lus au démarrage. */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull(),
  updatedAt: now('updated_at'),
});

export type ProviderRow = typeof providers.$inferSelect;
export type RoleBindingRow = typeof roleBindings.$inferSelect;
export type SettingRow = typeof settings.$inferSelect;
