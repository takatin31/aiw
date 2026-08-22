import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { projects, tickets, type ProjectRow } from '../db/schema.js';
import { generateContext } from '../context/render.js';
import { importFromText } from '../import/apply.js';
import { ImportError } from '../import/contract.js';
import { ADAPTERS } from '../config/adapters.js';
import {
  ConfigEditError,
  addProvider,
  allowSameVendorForReview,
  assignRole,
  removeProvider,
} from '../config/edit.js';
import { loadProvidersConfig, loadProviders } from '../config/store.js';
import { ExhaustionStore } from '../providers/exhaustion.js';
import type { GateKind } from '@aiw/core';

/**
 * Ce que font les commandes, séparé de la façon dont on les appelle.
 *
 * Chaque commande rend du TEXTE au lieu de l'écrire : c'est ce qui les rend
 * éprouvables sans lancer de processus, et ce qui permettra à l'API HTTP de
 * servir exactement les mêmes réponses que le terminal.
 */

/** Une erreur qu'on sait expliquer. Le reste remonte avec sa pile, c'est un bug. */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

export function createProject(db: Db, name: string, repoPath: string): string {
  const existant = db.select().from(projects).where(eq(projects.name, name)).all()[0];
  if (existant) throw new CliError(`Un projet « ${name} » existe déjà.`);

  const absolu = resolve(repoPath);
  db.insert(projects).values({ name, repoPath: absolu }).run();

  return `Projet « ${name} » créé sur ${absolu}.`;
}

export function listProjects(db: Db): string {
  const rows = db.select().from(projects).all();
  if (rows.length === 0) return 'Aucun projet. Commence par : aiw projet <nom> <chemin-du-dépôt>';

  return rows.map((row) => `${row.name}  →  ${row.repoPath}`).join('\n');
}

/**
 * Le projet visé par une commande.
 *
 * L'outil est mono-projet en pratique : quand il n'y en a qu'un, l'exiger à
 * chaque appel serait une cérémonie sans contrepartie. Dès qu'il y en a
 * plusieurs, deviner serait pire que demander.
 */
export function resolveProject(db: Db, name?: string | undefined): ProjectRow {
  const rows = db.select().from(projects).all();

  if (rows.length === 0) {
    throw new CliError('Aucun projet. Commence par : aiw projet <nom> <chemin-du-dépôt>');
  }

  if (name) {
    const found = rows.find((row) => row.name === name);
    if (!found) {
      throw new CliError(
        `Projet « ${name} » inconnu. Projets existants : ${rows.map((r) => r.name).join(', ')}.`,
      );
    }
    return found;
  }

  if (rows.length > 1) {
    throw new CliError(
      `Plusieurs projets existent : ${rows.map((r) => r.name).join(', ')}.\n` +
        'Précise lequel avec --projet <nom>.',
    );
  }

  return rows[0]!;
}

export function importFile(db: Db, project: ProjectRow, file: string): string {
  let raw: string;

  try {
    raw = readFileSync(resolve(file), 'utf8');
  } catch {
    throw new CliError(`Fichier illisible : ${resolve(file)}`);
  }

  const rapport = importFromText(db, project.id, raw);

  const lignes = [`Lot importé dans « ${project.name} ».`, ''];

  if (rapport.created.length > 0) {
    lignes.push(`Créés (${rapport.created.length})      : ${rapport.created.join(', ')}`);
  }
  if (rapport.updated.length > 0) {
    lignes.push(`Mis à jour (${rapport.updated.length}) : ${rapport.updated.join(', ')}`);
  }

  if (rapport.skipped.length > 0) {
    lignes.push('', `Écartés (${rapport.skipped.length}) :`);
    for (const { reference, reason } of rapport.skipped) {
      lignes.push(`  · ${reference} — ${reason}`);
    }
  }

  if (rapport.created.length === 0 && rapport.updated.length === 0) {
    lignes.push('', 'Rien n’a été écrit.');
  }

  return lignes.join('\n');
}

export function showContext(db: Db, project: ProjectRow): string {
  return generateContext(db, project.id);
}

/**
 * L'état de la configuration des agents, en un coup d'œil.
 *
 * Un rôle sans titulaire est dit explicitement : une ligne manquante se
 * remarque beaucoup moins qu'un « aucun » écrit noir sur blanc, et c'est
 * exactement ce qui empêchera un ticket de partir.
 */
export function showProviders(db: Db): string {
  const montés = loadProviders(db);
  const config = loadProvidersConfig(db);
  const exhaustion = new ExhaustionStore(db);

  const lignes = ['Adaptateurs disponibles :'];
  for (const adapter of ADAPTERS) {
    lignes.push(`  ${adapter.id.padEnd(14)} ${adapter.vendor.padEnd(10)} ${adapter.label}`);
  }

  lignes.push('', 'Fournisseurs déclarés :');
  if (montés.length === 0) {
    lignes.push('  aucun — ajoute-en un : aiw fournisseur <id> <adaptateur>');
  }
  for (const provider of montés) {
    const hors = exhaustion.isExhausted(provider.id) ? '  [quota épuisé]' : '';
    lignes.push(`  ${provider.id.padEnd(16)} ${provider.vendor.padEnd(10)} ${provider.label}${hors}`);
  }

  lignes.push('', 'Rôles :');
  for (const role of ['spec', 'implement', 'review'] as const) {
    const binding = config.roles[role];
    const repli = binding?.fallback?.length ? `  (repli : ${binding.fallback.join(', ')})` : '';
    lignes.push(`  ${role.padEnd(10)} ${binding?.provider ?? 'aucun'}${repli}`);
  }

  if (config.constraints?.allow_same_vendor_for_review) {
    lignes.push('', 'Un même éditeur peut implémenter et juger : autorisé explicitement.');
  }

  return lignes.join('\n');
}

/**
 * Met un ticket en file.
 *
 * C'est LA décision humaine du système : l'ordonnanceur ne prend que « ready »,
 * et rien d'autre ne l'y amène.
 */
export function mettreEnFile(db: Db, project: ProjectRow, reference: string): string {
  const ticket = db
    .select()
    .from(tickets)
    .where(and(eq(tickets.projectId, project.id), eq(tickets.reference, reference)))
    .all()[0];

  if (!ticket) throw new CliError(`Aucun ticket « ${reference} » dans « ${project.name} ».`);
  if (ticket.phase === 'ready') return `« ${reference} » est déjà en file.`;

  db.update(tickets)
    .set({ phase: 'ready', holdReason: null, claimedAt: null, updatedAt: new Date() })
    .where(eq(tickets.id, ticket.id))
    .run();

  return `« ${reference} » passe de « ${ticket.phase} » à « ready ».`;
}

/** Configure la commande d'un contrôle mécanique. Absente = contrôle sauté. */
export function definirCommande(db: Db, project: ProjectRow, gate: string, commande: string): string {
  const connus = ['tests', 'typecheck', 'build', 'lint'];
  if (!connus.includes(gate)) {
    throw new CliError(`Contrôle inconnu : « ${gate} ». Connus : ${connus.join(', ')}.`);
  }

  db.update(projects)
    .set({ commands: { ...project.commands, [gate as GateKind]: commande } })
    .where(eq(projects.id, project.id))
    .run();

  return `Le contrôle « ${gate} » lancera : ${commande}`;
}

/** Ajoute un motif de fichiers figés après la phase spec. */
export function protegerChemins(db: Db, project: ProjectRow, motifs: string[]): string {
  const fusion = [...new Set([...project.protectedPaths, ...motifs])];

  db.update(projects).set({ protectedPaths: fusion }).where(eq(projects.id, project.id)).run();

  return `Chemins protégés : ${fusion.join(', ')}`;
}

/** Met une erreur attendue en forme pour le terminal. */
export function explain(error: unknown): string {
  if (error instanceof ImportError) {
    return `${error.message}\n\nRien n'a été écrit : corrige le lot et relance.`;
  }
  if (error instanceof ConfigEditError) return error.message;
  if (error instanceof CliError) return error.message;
  return '';
}
