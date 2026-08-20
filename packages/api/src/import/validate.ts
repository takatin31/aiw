import type { TicketPhase } from '@aiw/core';
import { ImportError, type ImportedBatch, type ImportedTicket } from './contract.js';

/**
 * Décide ce que devient chaque ticket d'un lot, et refuse le lot entier plutôt
 * que d'en écrire la moitié.
 *
 * Rien ici ne touche la base : on reçoit l'état existant, on rend un plan. Un
 * import à moitié appliqué serait pire qu'un import refusé — on ne saurait plus
 * ce qui est passé, et le lot ne serait plus rejouable.
 */

/** Ce qu'on a besoin de savoir d'un ticket déjà en base. */
export interface ExistingTicket {
  id: string;
  reference: string;
  phase: TicketPhase;
  dependsOn: string[];
}

export interface SkippedTicket {
  reference: string;
  reason: string;
}

export interface ImportPlan {
  create: ImportedTicket[];
  update: { ticketId: string; ticket: ImportedTicket }[];
  skip: SkippedTicket[];
}

/**
 * Un ticket déjà lancé ne se réécrit pas depuis un import.
 *
 * `ready` est une décision de lancement, et l'ordonnanceur peut le réserver à
 * tout instant. Mettre à jour un ticket `ready` sous son nez reviendrait à
 * changer les critères d'un run sur le point de partir : en réservant la mise
 * à jour à `spec`, la course disparaît au lieu d'être gérée.
 */
const UPDATABLE_PHASE: TicketPhase = 'spec';

function skipReason(phase: TicketPhase): string {
  const où =
    phase === 'ready'
      ? 'il est prêt à partir et l’ordonnanceur peut le prendre à tout instant'
      : `il est en phase « ${phase} »`;

  return `${où}. Remets-le en « spec » pour pouvoir le réimporter.`;
}

/**
 * Construit le plan d'import et vérifie sa cohérence.
 *
 * @throws ImportError avec TOUS les problèmes trouvés, jamais le premier seul.
 */
export function buildPlan(
  batch: ImportedBatch,
  existing: ExistingTicket[],
  options: { projectName?: string } = {},
): ImportPlan {
  const problems: string[] = [];

  // Garde-fou contre l'erreur de manipulation la plus coûteuse : verser le lot
  // d'un projet dans un autre. Rien ne le rattraperait ensuite.
  if (options.projectName && batch.project && batch.project !== options.projectName) {
    problems.push(
      `ce lot vise le projet « ${batch.project} », tu l'importes dans « ${options.projectName} ».`,
    );
  }

  const seen = new Set<string>();
  for (const ticket of batch.tickets) {
    if (seen.has(ticket.ref)) problems.push(`référence en double dans le lot : ${ticket.ref}`);
    seen.add(ticket.ref);
  }

  const byReference = new Map(existing.map((ticket) => [ticket.reference, ticket]));

  // Le lot est validé en entier, y compris les tickets qui seront écartés : un
  // lot est un document, il est juste ou il ne l'est pas. Faire dépendre ses
  // règles de l'état de la base rendrait les refus imprévisibles.
  for (const ticket of batch.tickets) {
    if (ticket.kind === 'code' && ticket.acceptance_criteria.length === 0) {
      problems.push(
        `${ticket.ref} n'a aucun critère d'acceptation : rien ne permettrait de vérifier le travail.`,
      );
    }

    if (ticket.kind === 'asset' && !ticket.asset) {
      problems.push(`${ticket.ref} est un ticket d'asset sans contrat d'usage (champ « asset »).`);
    }

    if (ticket.depends_on.includes(ticket.ref)) {
      problems.push(`${ticket.ref} dépend de lui-même.`);
    }
  }

  // Une dépendance est valide si sa cible existe dans le lot OU en base : le
  // graphe se construit par morceaux (ADR-0002), et exiger le lot complet
  // obligerait à réinclure tout l'historique à chaque import.
  const known = new Set([...seen, ...byReference.keys()]);
  for (const ticket of batch.tickets) {
    for (const dependency of ticket.depends_on) {
      if (!known.has(dependency)) {
        problems.push(
          `${ticket.ref} dépend de ${dependency}, qui n'est ni dans le lot ni déjà en base.`,
        );
      }
    }
  }

  const plan: ImportPlan = { create: [], update: [], skip: [] };

  for (const ticket of batch.tickets) {
    const current = byReference.get(ticket.ref);

    if (!current) {
      plan.create.push(ticket);
    } else if (current.phase === UPDATABLE_PHASE) {
      plan.update.push({ ticketId: current.id, ticket });
    } else {
      plan.skip.push({ reference: ticket.ref, reason: skipReason(current.phase) });
    }
  }

  const cycle = findCycle(resultingGraph(plan, existing));
  if (cycle) {
    problems.push(`dépendances circulaires : ${cycle.join(' → ')}`);
  }

  if (problems.length > 0) throw new ImportError(problems);

  return plan;
}

/**
 * Le graphe des dépendances TEL QU'IL SERA après l'import.
 *
 * Vérifier le lot seul ne suffit plus dès lors qu'un réimport peut modifier un
 * ticket existant : PP-7, déjà en base, réimporté pour dépendre de PP-12, qui
 * dépend de PP-7 — chaque moitié est saine, le résultat tourne en rond. Un
 * cycle ne se voit qu'en regardant les deux ensemble.
 *
 * Les tickets écartés gardent leurs dépendances actuelles : le lot ne
 * s'appliquera pas à eux, ce serait mesurer un graphe qui n'existera jamais.
 */
function resultingGraph(plan: ImportPlan, existing: ExistingTicket[]): Map<string, string[]> {
  const graph = new Map<string, string[]>();

  for (const ticket of existing) graph.set(ticket.reference, ticket.dependsOn);
  for (const ticket of plan.create) graph.set(ticket.ref, ticket.depends_on);
  for (const { ticket } of plan.update) graph.set(ticket.ref, ticket.depends_on);

  return graph;
}

/**
 * Cherche un cycle et rend le chemin qui le forme.
 *
 * Sans ce contrôle, l'ordonnanceur ne trouverait jamais de ticket éligible et
 * tournerait à vide en silence — le pire mode d'échec, parce qu'il ressemble
 * à « il ne se passe rien ».
 */
function findCycle(graph: Map<string, string[]>): string[] | null {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const walk = (reference: string): string[] | null => {
    if (state.get(reference) === 'done') return null;
    if (state.get(reference) === 'visiting') {
      return [...stack.slice(stack.indexOf(reference)), reference];
    }

    state.set(reference, 'visiting');
    stack.push(reference);

    for (const dependency of graph.get(reference) ?? []) {
      const found = walk(dependency);
      if (found) return found;
    }

    stack.pop();
    state.set(reference, 'done');
    return null;
  };

  for (const reference of graph.keys()) {
    const found = walk(reference);
    if (found) return found;
  }

  return null;
}
