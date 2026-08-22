import { and, desc, eq, inArray } from 'drizzle-orm';
import type {
  AttentionItem,
  CommentView,
  DecisionOption,
  GateView,
  ProjectSnapshot,
  RunView,
  TicketSnapshot,
  TicketView,
  VerdictView,
} from '@aiw/core';
import type { Db } from '../db/client.js';
import {
  artifacts,
  comments,
  gates,
  runs,
  tickets,
  verdicts,
  type TicketRow,
} from '../db/schema.js';
import { ExhaustionStore } from '../providers/exhaustion.js';

/**
 * Ce que l'API envoie à l'interface.
 *
 * Un snapshot est autosuffisant : l'interface affiche, elle ne décide de rien.
 * Toute question du genre « ce ticket attend-il une action ? » est tranchée
 * ici, une fois, plutôt que réinventée à chaque écran — deux réponses
 * différentes à la même question seraient pires qu'une réponse imparfaite.
 */

function iso(date: Date | null): string {
  return (date ?? new Date()).toISOString();
}

function toTicketView(row: TicketRow): TicketView {
  return {
    reference: row.reference,
    title: row.title,
    phase: row.phase,
    kind: row.kind,
    priority: row.priority,
    holdReason: row.holdReason,
    dependsOn: row.dependsOn,
    updatedAt: iso(row.updatedAt),
  };
}

/**
 * L'ordre de la liste « à toi de jouer ».
 *
 * Une décision demandée bloque un agent qui attend ; un quota épuisé arrête
 * toute la file. Le reste peut patienter. Trier ici plutôt que dans
 * l'interface évite que deux écrans classent la même urgence différemment.
 */
const URGENCE: Record<AttentionItem['kind'], number> = {
  decision: 0,
  provider_exhausted: 1,
  blocked: 2,
  asset_review: 3,
};

/**
 * Tout ce qui attend une action humaine.
 *
 * C'est la seule liste que l'utilisateur doit lire pour savoir quoi faire.
 * Un élément qui n'y figure pas n'existe pas pour lui.
 */
export function attentionItems(db: Db, projectId: string): AttentionItem[] {
  const items: AttentionItem[] = [];

  const parRéférence = new Map(
    db.select().from(tickets).where(eq(tickets.projectId, projectId)).all().map((t) => [t.id, t]),
  );

  // Une demande de décision : un agent a buté sur un choix qu'il n'avait pas
  // le droit de trancher, et le ticket ne repartira pas sans réponse.
  for (const comment of db
    .select()
    .from(comments)
    .where(and(eq(comments.projectId, projectId), eq(comments.type, 'decision_request')))
    .all()) {
    if (comment.resolvedAt !== null) continue;

    const ticket = parRéférence.get(comment.ticketId);
    if (!ticket) continue;

    items.push({
      ticketReference: ticket.reference,
      ticketTitle: ticket.title,
      kind: 'decision',
      summary: comment.body.split('\n')[0] ?? 'Une décision est attendue.',
    });
  }

  for (const ticket of parRéférence.values()) {
    if (ticket.phase !== 'needs_human' && ticket.phase !== 'blocked') continue;

    items.push({
      ticketReference: ticket.reference,
      ticketTitle: ticket.title,
      kind: 'blocked',
      // Le motif, jamais la phase seule : « needs_human » ne dit pas quoi faire.
      summary: ticket.holdReason?.split('\n')[0] ?? 'Le ticket est arrêté sans motif enregistré.',
    });
  }

  for (const artifact of db.select().from(artifacts).all()) {
    if (artifact.status !== 'draft') continue;

    const ticket = parRéférence.get(artifact.ticketId);
    if (!ticket) continue;

    items.push({
      ticketReference: ticket.reference,
      ticketTitle: ticket.title,
      kind: 'asset_review',
      summary: `Image à juger : ${artifact.path}`,
    });
  }

  // Un quota épuisé n'appartient à aucun ticket, mais arrête toute la file :
  // il doit se voir au même endroit que le reste.
  for (const état of new ExhaustionStore(db).listExhausted()) {
    items.push({
      ticketReference: '',
      ticketTitle: état.providerId,
      kind: 'provider_exhausted',
      summary: état.detail || `Le quota de « ${état.providerId} » est épuisé.`,
    });
  }

  return items.sort((a, b) => URGENCE[a.kind] - URGENCE[b.kind]);
}

export function projectSnapshot(
  db: Db,
  projectId: string,
  idleReason: string | null,
): ProjectSnapshot {
  const rows = db.select().from(tickets).where(eq(tickets.projectId, projectId)).all();

  return {
    attention: attentionItems(db, projectId),
    tickets: rows.map(toTicketView).sort((a, b) => b.priority - a.priority),
    idleReason,
  };
}

/** Sortie tronquée pour l'affichage : un rapport de test entier noierait l'écran. */
function extrait(texte: string, max = 4_000): string {
  return texte.length <= max ? texte : `…${texte.slice(-max)}`;
}

export function ticketSnapshot(db: Db, projectId: string, reference: string): TicketSnapshot | null {
  const ticket = db
    .select()
    .from(tickets)
    .where(and(eq(tickets.projectId, projectId), eq(tickets.reference, reference)))
    .all()[0];

  if (!ticket) return null;

  const lignes = db
    .select()
    .from(runs)
    .where(eq(runs.ticketId, ticket.id))
    .orderBy(runs.startedAt)
    .all();

  const runViews: RunView[] = lignes.map((run) => ({
    role: run.role,
    provider: run.providerId,
    ok: run.status === 'succeeded',
    durationMs:
      run.startedAt && run.endedAt ? run.endedAt.getTime() - run.startedAt.getTime() : 0,
    startedAt: iso(run.startedAt),
  }));

  const ids = lignes.map((run) => run.id);

  /*
   * Les contrôles du dernier run QUI EN A.
   *
   * Pas simplement du dernier run : celui-ci est presque toujours la relecture,
   * qui ne lance aucun contrôle. Prendre le dernier tout court rendait une
   * liste vide sur un ticket parfaitement vérifié — constaté sur le premier
   * ticket mené jusqu'à « done ».
   *
   * Ceux des tentatives précédentes restent écartés : ils ont été corrigés, et
   * les afficher ferait croire à des échecs en cours.
   */
  let gateViews: GateView[] = [];

  for (const run of [...lignes].reverse()) {
    const trouvés = db.select().from(gates).where(eq(gates.runId, run.id)).all();

    if (trouvés.length > 0) {
      gateViews = trouvés.map((gate) => ({
        kind: gate.kind,
        ok: gate.passed,
        detail: extrait(gate.output),
      }));
      break;
    }
  }

  const verdictRow =
    ids.length > 0
      ? db
          .select()
          .from(verdicts)
          .where(inArray(verdicts.runId, ids))
          .orderBy(desc(verdicts.createdAt))
          .all()[0]
      : undefined;

  const verdict: VerdictView | null = verdictRow
    ? {
        verdict: verdictRow.verdict,
        reason: verdictRow.reason,
        unmetCriteria: verdictRow.unmetCriteria,
      }
    : null;

  const commentViews: CommentView[] = db
    .select()
    .from(comments)
    .where(eq(comments.ticketId, ticket.id))
    .orderBy(comments.createdAt)
    .all()
    .map((comment) => ({
      id: comment.id,
      type: comment.type,
      author: comment.author,
      authorLabel: comment.authorLabel,
      body: comment.body,
      options: (comment.options as DecisionOption[] | null) ?? null,
      recommended: comment.recommended,
      resolvedAt: comment.resolvedAt ? iso(comment.resolvedAt) : null,
      createdAt: iso(comment.createdAt),
    }));

  return {
    ticket: toTicketView(ticket),
    runs: runViews,
    gates: gateViews,
    artifacts: db
      .select()
      .from(artifacts)
      .where(eq(artifacts.ticketId, ticket.id))
      .all()
      .map((artifact) => ({
        id: artifact.id,
        kind: artifact.kind,
        url: `/api/artefacts/${artifact.id}/contenu`,
        status: artifact.status,
        version: artifact.version,
      })),
    verdict,
    comments: commentViews,
  };
}
