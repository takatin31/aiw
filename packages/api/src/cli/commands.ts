import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { projects, type ProjectRow } from '../db/schema.js';
import { generateContext } from '../context/render.js';
import { importFromText } from '../import/apply.js';
import { ImportError } from '../import/contract.js';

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

/** Met une erreur attendue en forme pour le terminal. */
export function explain(error: unknown): string {
  if (error instanceof ImportError) {
    return `${error.message}\n\nRien n'a été écrit : corrige le lot et relance.`;
  }
  if (error instanceof CliError) return error.message;
  return '';
}
