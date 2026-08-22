import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import type { RunRole } from '@aiw/core';
import type { Db } from '../db/client.js';
import { events, tickets, type TicketRow } from '../db/schema.js';
import { ExhaustionStore } from '../providers/exhaustion.js';
import { ProviderLock } from '../providers/lock.js';
import { NoProviderAvailable, type ProviderRegistry } from '../providers/registry.js';
import type { ProvidersConfig } from '../providers/types.js';
import { executeTicket } from './service.js';

/**
 * Décide quel ticket part, et quand.
 *
 * Seule la phase `ready` est prise : y amener un ticket est une décision
 * humaine. L'ordonnanceur ne relance donc jamais de lui-même un travail qu'on
 * n'a pas explicitement remis en file.
 */

/** Au-delà, une réservation est tenue pour abandonnée par un processus mort. */
export const CLAIM_TTL_MS = 60 * 60 * 1000;

/**
 * Un motif de blocage doit dire QUOI FAIRE, pas seulement ce qui manque.
 *
 * Sans critère, la phase spec n'aurait rien à traduire et inventerait les
 * siens — précisément ce que toute la chaîne cherche à éviter.
 */
export const MOTIF_SANS_CRITÈRE = [
  "Aucun critère d'acceptation : rien ne permettrait de vérifier le travail.",
  '',
  'Ajoute-les au ticket, puis remets-le en « ready ».',
].join('\n');

export interface SchedulerOptions {
  db: Db;
  projectId: string;
  registry: ProviderRegistry;
  providersConfig: ProvidersConfig;
  worktreeRoot: string;
  /** Intervalle entre deux inspections de la file. */
  pollMs?: number;
  /** Tickets menés de front. Un seul par défaut : les quotas se partagent. */
  maxConcurrent?: number;
}

export class Scheduler {
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly actifs = new Map<string, AbortController>();
  /** Les exécutions en vol, pour pouvoir les attendre à l'arrêt. */
  private readonly enCours = new Set<Promise<void>>();
  private readonly lock = new ProviderLock();
  private readonly exhaustion: ExhaustionStore;

  /** Pourquoi rien ne part, quand rien ne part. Affiché tel quel. */
  private motifInactivité: string | null = null;

  constructor(private readonly options: SchedulerOptions) {
    this.exhaustion = new ExhaustionStore(options.db);
  }

  get enVol(): number {
    return this.actifs.size;
  }

  get idleReason(): string | null {
    return this.actifs.size > 0 ? null : this.motifInactivité;
  }

  /** Interrompt le travail d'un ticket. Vrai si quelque chose tournait. */
  cancel(ticketId: string): boolean {
    const controller = this.actifs.get(ticketId);
    if (!controller) return false;

    controller.abort();
    this.actifs.delete(ticketId);
    return true;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await this.recoverInterrupted();
    this.releaseStaleClaims();

    void this.tick();
  }

  /**
   * Arrête la file et ATTEND ce qui tourne encore.
   *
   * Rendre la main pendant qu'une exécution est en vol laissait celle-ci écrire
   * dans une base que l'appelant venait de fermer — « the database connection
   * is not open », une exception hors de toute pile de test, impossible à
   * rattacher à son ticket. L'abandon tue les processus d'agent, donc l'attente
   * est courte ; elle est plafonnée pour qu'un adaptateur récalcitrant ne
   * bloque jamais un arrêt.
   */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);

    for (const controller of this.actifs.values()) controller.abort();

    const plafond = new Promise<void>((resolve) => setTimeout(resolve, 10_000));
    await Promise.race([Promise.allSettled([...this.enCours]), plafond]);

    this.actifs.clear();
    this.enCours.clear();
  }

  /**
   * Répare ce qu'un arrêt brutal a laissé.
   *
   * Un ticket resté en phase active alors que le processus a disparu n'avance
   * plus : le laisser tel quel fait croire à l'interface qu'un agent travaille,
   * et rien ne le relancera jamais.
   *
   * Il attend une reprise EXPLICITE et ne repart pas seul. Remettre
   * automatiquement en file paraissait serviable, mais fabriquait une boucle :
   * chaque redémarrage tuait le run, la reprise le remettait en file,
   * l'ordonnanceur le relançait, et le redémarrage suivant le tuait encore. En
   * développement, où le service redémarre à chaque fichier enregistré, cela
   * consomme du quota sans jamais aboutir.
   */
  private async recoverInterrupted(): Promise<void> {
    const { db, projectId } = this.options;

    const bloqués = db
      .update(tickets)
      .set({
        phase: 'needs_human',
        claimedAt: null,
        holdReason:
          "Le travail a été interrompu par un arrêt du service.\n\n" +
          'Ce qui avait été fait est conservé dans la branche du ticket. ' +
          'Remets-le en « ready » pour repartir du début.',
        updatedAt: new Date(),
      })
      .where(and(eq(tickets.projectId, projectId), inArray(tickets.phase, ['implement', 'verify'])))
      .returning()
      .all();

    for (const ticket of bloqués) {
      db.insert(events)
        .values({
          projectId,
          ticketId: ticket.id,
          type: 'ticket.phase_changed',
          payload: { from: 'implement', to: 'needs_human' },
        })
        .run();
    }

    // Le verrou vit en mémoire : après un redémarrage, plus rien ne tourne.
    this.lock.reset();
  }

  /**
   * Libère les réservations d'un processus disparu.
   *
   * Sans cela, un arrêt brutal laisserait des tickets réservés pour toujours :
   * l'ordonnanceur les ignorerait sans rien dire, et la file s'arrêterait en
   * silence — le mode d'échec le plus difficile à diagnostiquer, parce qu'il
   * ressemble à « il ne se passe rien ».
   */
  private releaseStaleClaims(): void {
    const seuil = new Date(Date.now() - CLAIM_TTL_MS);

    this.options.db
      .update(tickets)
      .set({ claimedAt: null })
      .where(and(eq(tickets.projectId, this.options.projectId), lt(tickets.claimedAt, seuil)))
      .run();
  }

  private schedule(): void {
    if (!this.running) return;
    this.timer = setTimeout(() => void this.tick(), this.options.pollMs ?? 3_000);
  }

  private async tick(): Promise<void> {
    if (!this.running) return;

    try {
      const candidat = await this.claimNext();
      if (candidat) {
        const travail = this.execute(candidat);
        this.enCours.add(travail);
        void travail.finally(() => this.enCours.delete(travail));
      }
    } catch {
      // Une inspection ratée ne doit pas arrêter la file : on réessaiera.
    }

    this.schedule();
  }

  /** Références des tickets terminés : ce dont les autres peuvent dépendre. */
  private completedReferences(): Set<string> {
    const rows = this.options.db
      .select({ reference: tickets.reference })
      .from(tickets)
      .where(and(eq(tickets.projectId, this.options.projectId), eq(tickets.phase, 'done')))
      .all();

    return new Set(rows.map((row) => row.reference));
  }

  /**
   * Y a-t-il de quoi travailler ?
   *
   * Vérifié AVANT de réserver : réserver puis échouer ferait tourner le ticket
   * en boucle entre `ready` et l'échec, en consommant une tentative à chaque
   * passage.
   */
  private async agentsDisponibles(): Promise<string | null> {
    for (const role of ['spec', 'implement', 'review'] as RunRole[]) {
      try {
        await this.options.registry.resolveChain(role, this.options.providersConfig);
      } catch (error) {
        if (error instanceof NoProviderAvailable) return error.message;
        throw error;
      }
    }

    return null;
  }

  /**
   * Sélectionne et réserve le prochain ticket, de façon atomique.
   *
   * La réservation se joue par un UPDATE conditionnel : deux inspections
   * concurrentes — ou deux processus — ne peuvent pas retenir le même ticket.
   */
  private async claimNext(): Promise<TicketRow | null> {
    const { db, projectId } = this.options;

    if (this.actifs.size >= (this.options.maxConcurrent ?? 1)) {
      this.motifInactivité = null;
      return null;
    }

    const prêts = db
      .select()
      .from(tickets)
      .where(
        and(eq(tickets.projectId, projectId), eq(tickets.phase, 'ready'), isNull(tickets.claimedAt)),
      )
      .all();

    if (prêts.length === 0) {
      this.motifInactivité = 'Aucun ticket en « ready ». Mets-en un en file pour lancer du travail.';
      return null;
    }

    // Un ticket de code sans critère ne part pas : la phase spec n'aurait rien
    // à traduire et inventerait les siens.
    for (const ticket of prêts) {
      if (ticket.kind !== 'code' || ticket.acceptanceCriteria.length > 0) continue;

      db.update(tickets)
        .set({ phase: 'needs_human', holdReason: MOTIF_SANS_CRITÈRE, updatedAt: new Date() })
        .where(eq(tickets.id, ticket.id))
        .run();
    }

    const terminés = this.completedReferences();

    const éligibles = prêts
      .filter((t) => t.kind !== 'code' || t.acceptanceCriteria.length > 0)
      .filter((t) => t.dependsOn.every((ref) => terminés.has(ref)))
      .sort(parPriorité);

    if (éligibles.length === 0) {
      this.motifInactivité =
        'Les tickets en file attendent des dépendances qui ne sont pas terminées.';
      return null;
    }

    const manque = await this.agentsDisponibles();
    if (manque) {
      this.motifInactivité = manque;
      return null;
    }

    for (const ticket of éligibles) {
      const réservé = db
        .update(tickets)
        .set({ claimedAt: new Date() })
        .where(and(eq(tickets.id, ticket.id), isNull(tickets.claimedAt)))
        .returning()
        .all();

      if (réservé.length === 1) {
        this.motifInactivité = null;
        return réservé[0]!;
      }
    }

    return null;
  }

  private async execute(ticket: TicketRow): Promise<void> {
    const controller = new AbortController();
    this.actifs.set(ticket.id, controller);

    try {
      // Le ticket repart : son motif de blocage n'a plus lieu d'être.
      this.options.db
        .update(tickets)
        .set({ holdReason: null })
        .where(eq(tickets.id, ticket.id))
        .run();

      await executeTicket({
        db: this.options.db,
        ticketId: ticket.id,
        registry: this.options.registry,
        providersConfig: this.options.providersConfig,
        lock: this.lock,
        worktreeRoot: this.options.worktreeRoot,
        signal: controller.signal,
      });
    } catch (error) {
      // executeTicket écrit lui-même l'issue de tout ce qu'il sait nommer.
      // Ce qui arrive ici lui a échappé — et laisser le ticket en « ready »
      // le ferait retenter au cycle suivant, indéfiniment et sans un mot.
      // Une file qui échoue en boucle est indiscernable d'une file à l'arrêt.
      const message = error instanceof Error ? error.message : String(error);

      this.options.db
        .update(tickets)
        .set({
          phase: 'blocked',
          holdReason: `Le ticket n'a pas pu être lancé :

${message}`,
          updatedAt: new Date(),
        })
        .where(and(eq(tickets.id, ticket.id), eq(tickets.phase, 'ready')))
        .run();
    } finally {
      this.actifs.delete(ticket.id);

      // La réservation tombe quoi qu'il arrive : un ticket ne doit jamais
      // rester retenu parce que son run s'est mal terminé.
      this.options.db
        .update(tickets)
        .set({ claimedAt: null })
        .where(eq(tickets.id, ticket.id))
        .run();
    }
  }

  /** Fournisseurs actuellement hors quota. Alimente la liste d'attention. */
  exhaustedProviders(): string[] {
    return this.exhaustion.listExhausted().map((row) => row.providerId);
  }
}

/**
 * Ordre de service : les anomalies d'abord, puis la priorité déclarée, puis
 * l'ancienneté.
 *
 * Les anomalies passent devant parce qu'elles corrigent du travail déjà livré :
 * les laisser derrière ferait avancer le projet sur des fondations fausses.
 */
export function parPriorité(a: TicketRow, b: TicketRow): number {
  const anomalie = Number(Boolean(b.parentTicketId)) - Number(Boolean(a.parentTicketId));
  if (anomalie !== 0) return anomalie;

  if (a.priority !== b.priority) return b.priority - a.priority;

  return a.createdAt.getTime() - b.createdAt.getTime();
}
