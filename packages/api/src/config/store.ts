import { eq } from 'drizzle-orm';
import type { RunRole } from '@aiw/core';
import type { Db } from '../db/client.js';
import { providers, roleBindings, settings, type ProviderRow } from '../db/schema.js';
import type { AgentProvider, ProvidersConfig } from '../providers/types.js';
import { runAntigravity } from '../providers/antigravity.js';
import { runClaudeCode } from '../providers/claude-code.js';
import { runCodex } from '../providers/codex.js';
import type { ActivitySink, AgentResult, AgentTask } from '../providers/agent.js';
import { findAdapter, type AdapterDefinition } from './adapters.js';
import { commandExists } from './health.js';

export class UnsupportedAdapter extends Error {
  constructor(adapter: string) {
    super(
      `L'adaptateur « ${adapter} » est déclaré mais aucun agent ne sait le lancer. ` +
        'Confie ce rôle à un autre fournisseur.',
    );
    this.name = 'UnsupportedAdapter';
  }
}

/**
 * Comment lancer chaque adaptateur.
 *
 * Un adaptateur peut être CONNU sans être implémenté : `gemini-cli` figure au
 * catalogue pour que sa configuration soit acceptée et vérifiée, mais rien ne
 * sait encore l'exécuter. Mieux vaut le dire au moment du run, avec un
 * message, que de laisser croire qu'il tournera.
 */
function launcher(
  adapter: AdapterDefinition,
  row: ProviderRow,
): (task: AgentTask, sink?: ActivitySink, signal?: AbortSignal) => Promise<AgentResult> {
  if (adapter.id === 'claude-code') {
    return (task, sink, signal) =>
      runClaudeCode(task, sink, { command: adapter.command, env: row.settings }, signal);
  }

  if (adapter.id === 'codex-cli') {
    return (task, sink, signal) =>
      runCodex(task, sink, { command: adapter.command, env: row.settings }, signal);
  }

  if (adapter.id === 'antigravity') {
    return (task, sink, signal) =>
      runAntigravity(task, sink, { command: adapter.command, env: row.settings }, signal);
  }

  return () => {
    throw new UnsupportedAdapter(adapter.id);
  };
}

/**
 * La configuration telle qu'elle vit en base, éditable depuis l'interface.
 *
 * Lire et écrire sont séparés : ce fichier lit, `edit.ts` écrit — et n'écrit
 * qu'une configuration valide. Une configuration invalide en base ne se
 * signalerait qu'au prochain départ de ticket, longtemps après l'édition qui
 * l'a produite.
 */

/** Clé du réglage qui autorise un même éditeur à implémenter et juger. */
export const ALLOW_SAME_VENDOR_KEY = 'allow_same_vendor_for_review';

export class UnknownAdapter extends Error {
  constructor(readonly providerId: string, readonly adapter: string) {
    super(`Le fournisseur « ${providerId} » utilise un adaptateur inconnu : « ${adapter} ».`);
    this.name = 'UnknownAdapter';
  }
}

/**
 * Un fournisseur utilisable, monté depuis sa ligne et son adaptateur.
 *
 * Le vendor et les capacités viennent de l'adaptateur, jamais de la base : la
 * ligne dit quel compte, le code dit ce qu'il sait faire.
 */
export function toAgentProvider(row: ProviderRow, adapter: AdapterDefinition): AgentProvider {
  return {
    id: row.id,
    // Le modèle, quand l'adaptateur en sert plusieurs : c'est lui qui raisonne,
    // donc lui qui décide si le juge est indépendant de l'implémenteur.
    vendor: adapter.vendorOfModel?.(row.settings['model']) ?? adapter.vendor,
    label: row.label,
    capabilities: () => adapter.capabilities,
    /**
     * Ne dit RIEN du quota : la commande existe et répond même quand le forfait
     * est vide. Seul un run raté révèle un épuisement.
     */
    health: async () => {
      if (!row.enabled) return { available: false, detail: 'désactivé' };

      return (await commandExists(adapter.command))
        ? { available: true, detail: '' }
        : { available: false, detail: `commande « ${adapter.command} » introuvable` };
    },
    execute: launcher(adapter, row),
  };
}

export function listProviderRows(db: Db): ProviderRow[] {
  return db.select().from(providers).all();
}

/** Monte tous les fournisseurs déclarés. @throws UnknownAdapter */
export function loadProviders(db: Db): AgentProvider[] {
  return listProviderRows(db).map((row) => {
    const adapter = findAdapter(row.adapter);
    if (!adapter) throw new UnknownAdapter(row.id, row.adapter);

    return toAgentProvider(row, adapter);
  });
}

export function readSetting<T>(db: Db, key: string): T | undefined {
  return db.select().from(settings).where(eq(settings.key, key)).all()[0]?.value as T | undefined;
}

export function writeSetting(db: Db, key: string, value: unknown): void {
  db.insert(settings)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
    .run();
}

/** La configuration des rôles, dans la forme qu'attend le registre. */
export function loadProvidersConfig(db: Db): ProvidersConfig {
  const roles: ProvidersConfig['roles'] = {};

  for (const binding of db.select().from(roleBindings).all()) {
    roles[binding.role as RunRole] = {
      provider: binding.providerId,
      fallback: binding.fallback,
    };
  }

  const allow = readSetting<boolean>(db, ALLOW_SAME_VENDOR_KEY) === true;

  return { roles, constraints: { allow_same_vendor_for_review: allow } };
}
