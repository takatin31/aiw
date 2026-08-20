import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { projects, tickets } from '../db/schema.js';
import { ImportError, parseBatch, type ImportedBatch, type ImportedTicket } from './contract.js';
import {
  buildPlan,
  type ExistingTicket,
  type ImportPlan,
  type SkippedTicket,
} from './validate.js';

/**
 * Application d'un lot : tout ou rien.
 *
 * L'ordre est le contrat — lire, valider ENTIÈREMENT, puis écrire en une seule
 * transaction. Un lot à moitié appliqué serait pire qu'un lot refusé : on ne
 * saurait plus ce qui est passé, et rejouer le lot corrigé deviendrait
 * hasardeux.
 */

export interface ImportReport {
  created: string[];
  updated: string[];
  skipped: SkippedTicket[];
}

/** Ce qu'un import écrit. Le reste appartient à l'outil, pas au cadrage. */
function fieldsFrom(ticket: ImportedTicket) {
  return {
    title: ticket.title,
    description: ticket.description,
    kind: ticket.kind,
    priority: ticket.priority,
    acceptanceCriteria: ticket.acceptance_criteria,
    testIntentions: ticket.test_intentions,
    dependsOn: ticket.depends_on,
    ...(ticket.asset ? { assetContract: ticket.asset } : { assetContract: null }),
  };
}

/**
 * Écrit un plan, en une seule transaction.
 *
 * Séparée de la validation pour être éprouvable : par construction, un plan
 * issu de `buildPlan` ne peut plus rien faire échouer ici, si bien que la
 * transaction ne protège que d'un futur — une contrainte ajoutée, un bug. Ce
 * futur mérite quand même un test, et il ne s'en écrit un que si l'écriture
 * s'appelle toute seule.
 */
export function applyPlan(db: Db, projectId: string, plan: ImportPlan): void {
  db.transaction((tx) => {
    for (const ticket of plan.create) {
      tx.insert(tickets)
        .values({
          projectId,
          reference: ticket.ref,
          ...fieldsFrom(ticket),
          // Un ticket importé arrive toujours en « spec ». L'amener en « ready »
          // est une décision humaine : l'import ne lance pas de travail.
          phase: 'spec',
        })
        .run();
    }

    for (const { ticketId, ticket } of plan.update) {
      tx.update(tickets)
        .set({
          ...fieldsFrom(ticket),
          // Le motif de blocage portait sur la version précédente du ticket :
          // le garder afficherait un reproche déjà corrigé.
          holdReason: null,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, ticketId))
        .run();
    }
  });
}

export function importBatch(db: Db, projectId: string, batch: ImportedBatch): ImportReport {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).all()[0];
  if (!project) throw new ImportError([`projet inconnu : ${projectId}`]);

  const existing: ExistingTicket[] = db
    .select({
      id: tickets.id,
      reference: tickets.reference,
      phase: tickets.phase,
      dependsOn: tickets.dependsOn,
    })
    .from(tickets)
    .where(eq(tickets.projectId, projectId))
    .all();

  // Lève si quoi que ce soit cloche. Aucune écriture n'a eu lieu à ce stade.
  const plan = buildPlan(batch, existing, { projectName: project.name });

  applyPlan(db, projectId, plan);

  return {
    created: plan.create.map((ticket) => ticket.ref),
    updated: plan.update.map(({ ticket }) => ticket.ref),
    skipped: plan.skip,
  };
}

/** Importe un lot depuis son texte JSON — la forme dans laquelle il arrive du chat. */
export function importFromText(db: Db, projectId: string, raw: string): ImportReport {
  return importBatch(db, projectId, parseBatch(raw));
}
