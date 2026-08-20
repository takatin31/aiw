import { eq } from 'drizzle-orm';
import type { RunRole } from '@aiw/core';
import type { Db } from '../db/client.js';
import { providers, roleBindings } from '../db/schema.js';
import { ExhaustionStore } from '../providers/exhaustion.js';
import { ProviderRegistry } from '../providers/registry.js';
import { adapterIds, findAdapter } from './adapters.js';
import {
  ALLOW_SAME_VENDOR_KEY,
  loadProviders,
  loadProvidersConfig,
  writeSetting,
} from './store.js';

/**
 * Modifier la configuration depuis l'interface, sans jamais pouvoir la casser.
 *
 * Chaque écriture est suivie d'une validation du RÉSULTAT, dans une transaction
 * qu'on annule si la configuration ne tient pas. Sans cela, l'interface
 * laisserait enregistrer un juge du même éditeur que l'implémenteur, et
 * l'erreur ne se verrait qu'au prochain départ de ticket — longtemps après
 * l'édition qui l'a produite, et sans lien visible avec elle.
 */

export class ConfigEditError extends Error {
  constructor(readonly problems: string[]) {
    super(`Modification refusée :\n${problems.map((p) => `  · ${p}`).join('\n')}`);
    this.name = 'ConfigEditError';
  }
}

/** Identifiant d'instance : lisible, sans espace, utilisable dans une URL. */
const ID_VALIDE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Applique une modification, puis vérifie que la configuration entière tient.
 *
 * La validation porte sur le RÉSULTAT, jamais sur la modification seule :
 * ajouter un juge est innocent en soi, et fautif si l'implémenteur partage son
 * éditeur. Seul l'état d'arrivée peut le dire.
 */
function withValidation(db: Db, change: () => void): void {
  const problems: string[] = [];

  try {
    db.transaction((tx) => {
      // Les écritures passent par `db` : better-sqlite3 tient la transaction au
      // niveau de la connexion, pas de l'objet. `tx` ne sert qu'à l'annuler.
      change();

      const registry = new ProviderRegistry(new ExhaustionStore(db));
      for (const provider of loadProviders(db)) registry.register(provider);

      try {
        registry.validate(loadProvidersConfig(db));
      } catch (error) {
        problems.push(...((error as { problems?: string[] }).problems ?? [(error as Error).message]));
        // Une configuration invalide ne doit pas survivre à la transaction qui
        // l'a produite : l'écriture est annulée avant d'être visible.
        tx.rollback();
      }
    });
  } catch (error) {
    // `rollback()` remonte comme une exception ; elle a déjà rempli `problems`.
    if (problems.length === 0) throw error;
  }

  if (problems.length > 0) throw new ConfigEditError(problems);
}

export interface AddProviderInput {
  id: string;
  adapter: string;
  label?: string | undefined;
  settings?: Record<string, string> | undefined;
}

export function addProvider(db: Db, input: AddProviderInput): void {
  const problems: string[] = [];

  if (!ID_VALIDE.test(input.id)) {
    problems.push(
      `« ${input.id} » n'est pas un identifiant valide : minuscules, chiffres et tirets.`,
    );
  }

  const adapter = findAdapter(input.adapter);
  if (!adapter) {
    problems.push(
      `adaptateur inconnu : « ${input.adapter} ». Connus : ${adapterIds().join(', ')}.`,
    );
  }

  if (db.select().from(providers).where(eq(providers.id, input.id)).all().length > 0) {
    problems.push(`un fournisseur « ${input.id} » existe déjà.`);
  }

  if (problems.length > 0) throw new ConfigEditError(problems);

  withValidation(db, () => {
    db.insert(providers)
      .values({
        id: input.id,
        adapter: input.adapter,
        label: input.label ?? adapter!.label,
        ...(input.settings ? { settings: input.settings } : {}),
      })
      .run();
  });
}

export function removeProvider(db: Db, id: string): void {
  if (db.select().from(providers).where(eq(providers.id, id)).all().length === 0) {
    throw new ConfigEditError([`aucun fournisseur « ${id} ».`]);
  }

  // Le message vaut mieux que la contrainte SQL : il nomme le rôle laissé sans
  // titulaire, là où « FOREIGN KEY constraint failed » n'apprend rien.
  const tenus = db
    .select()
    .from(roleBindings)
    .all()
    .filter((binding) => binding.providerId === id || binding.fallback.includes(id));

  if (tenus.length > 0) {
    throw new ConfigEditError([
      `« ${id} » tient encore ${tenus.map((b) => `le rôle « ${b.role} »`).join(', ')}. ` +
        'Confie-le à un autre fournisseur avant de le retirer.',
    ]);
  }

  withValidation(db, () => {
    db.delete(providers).where(eq(providers.id, id)).run();
  });
}

export function setProviderEnabled(db: Db, id: string, enabled: boolean): void {
  withValidation(db, () => {
    db.update(providers)
      .set({ enabled, updatedAt: new Date() })
      .where(eq(providers.id, id))
      .run();
  });
}

export interface AssignRoleInput {
  role: RunRole;
  provider: string;
  fallback?: string[] | undefined;
}

export function assignRole(db: Db, input: AssignRoleInput): void {
  const connus = new Set(db.select().from(providers).all().map((row) => row.id));
  const problems: string[] = [];

  for (const id of [input.provider, ...(input.fallback ?? [])]) {
    if (!connus.has(id)) problems.push(`fournisseur inconnu : « ${id} ».`);
  }

  if (input.fallback?.includes(input.provider)) {
    problems.push(`« ${input.provider} » est à la fois titulaire et remplaçant du rôle.`);
  }

  if (problems.length > 0) throw new ConfigEditError(problems);

  const row = {
    providerId: input.provider,
    fallback: input.fallback ?? [],
    updatedAt: new Date(),
  };

  withValidation(db, () => {
    db.insert(roleBindings)
      .values({ role: input.role, ...row })
      .onConflictDoUpdate({ target: roleBindings.role, set: row })
      .run();
  });
}

export function clearRole(db: Db, role: RunRole): void {
  withValidation(db, () => {
    db.delete(roleBindings).where(eq(roleBindings.role, role)).run();
  });
}

/** Autorise — ou retire l'autorisation — qu'un même éditeur implémente et juge. */
export function allowSameVendorForReview(db: Db, allowed: boolean): void {
  withValidation(db, () => {
    writeSetting(db, ALLOW_SAME_VENDOR_KEY, allowed);
  });
}
