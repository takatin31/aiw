import { eq } from 'drizzle-orm';
import type { ProviderVendor } from '@aiw/core';
import type { Db } from '../db/client.js';
import { providerState, type ProviderStateRow } from '../db/schema.js';

/**
 * Ce qu'on sait des quotas épuisés, et qu'on ne peut pas redécouvrir.
 *
 * Aucun contrôle de santé ne voit un forfait vide : la commande répond, elle
 * s'annonce disponible, et c'est le run qui échoue. L'information ne vient donc
 * que d'un échec RÉEL — la perdre, c'est la repayer d'un run à chaque fois.
 *
 * D'où la persistance : gardée en mémoire, elle mourait à chaque redémarrage,
 * et en développement le service redémarre à chaque fichier enregistré.
 */

export interface ExhaustionMark {
  providerId: string;
  vendor: ProviderVendor;
  /** Quand le quota revient. `null` = le fournisseur ne l'a pas dit. */
  resetsAt?: Date | null | undefined;
  /** Ce qu'a répondu le fournisseur, pour l'afficher. */
  detail?: string | undefined;
}

export class ExhaustionStore {
  constructor(private readonly db: Db) {}

  /** Enregistre qu'un fournisseur a refusé de travailler faute de quota. */
  markExhausted(mark: ExhaustionMark): void {
    const row = {
      vendor: mark.vendor,
      exhaustedAt: new Date(),
      resetsAt: mark.resetsAt ?? null,
      detail: mark.detail ?? '',
      updatedAt: new Date(),
    };

    this.db
      .insert(providerState)
      .values({ providerId: mark.providerId, ...row })
      .onConflictDoUpdate({ target: providerState.providerId, set: row })
      .run();
  }

  /** Efface la marque : le quota est revenu, ou on veut réessayer maintenant. */
  clear(providerId: string): void {
    this.db
      .update(providerState)
      .set({ exhaustedAt: null, resetsAt: null, detail: '', updatedAt: new Date() })
      .where(eq(providerState.providerId, providerId))
      .run();
  }

  /**
   * Le fournisseur est-il hors quota ?
   *
   * Une échéance dépassée est effacée au passage : sans cela, un fournisseur
   * resterait écarté après le retour de son quota, et la file s'arrêterait pour
   * une raison qui n'existe plus.
   */
  isExhausted(providerId: string, now = new Date()): boolean {
    const row = this.read(providerId);
    if (!row?.exhaustedAt) return false;

    if (row.resetsAt && row.resetsAt.getTime() <= now.getTime()) {
      this.clear(providerId);
      return false;
    }

    return true;
  }

  read(providerId: string): ProviderStateRow | undefined {
    return this.db
      .select()
      .from(providerState)
      .where(eq(providerState.providerId, providerId))
      .all()[0];
  }

  /** Les fournisseurs actuellement hors quota. Alimente la liste d'attention. */
  listExhausted(now = new Date()): ProviderStateRow[] {
    return this.db
      .select()
      .from(providerState)
      .all()
      .filter((row) => row.exhaustedAt !== null && this.isExhausted(row.providerId, now));
  }
}
