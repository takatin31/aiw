import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Ce qu'on peut lire d'un dépôt sans l'interpréter.
 *
 * Tout vient du dépôt lui-même : rien n'est saisi à la main, donc rien ne peut
 * se périmer en silence (ADR-0002). Un contexte faux serait pire que pas de
 * contexte — il ferait cadrer contre un projet qui n'existe plus.
 */

export interface RepoStack {
  /** Nom déclaré dans le package.json racine, s'il y en a un. */
  packageName: string | null;
  /** Dépendances de production, celles qui disent avec quoi le code est écrit. */
  dependencies: string[];
  /** Commandes disponibles : ce que les intentions de test peuvent viser. */
  scripts: Record<string, string>;
  /** Paquets d'un monorepo, vides sinon. */
  workspaces: string[];
}

export interface RepoTree {
  totalFiles: number;
  /** Une ligne par répertoire : son chemin complet et son nombre de fichiers. */
  lines: { path: string; files: number }[];
}

export class RepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepoError';
  }
}

/**
 * Fichiers suivis par git.
 *
 * `git ls-files` plutôt qu'un parcours du disque : il respecte .gitignore
 * gratuitement. Un parcours direct remonterait node_modules et les artefacts de
 * build, qui noieraient le contexte sans rien apprendre à personne.
 */
export function trackedFiles(repoPath: string): string[] {
  const cwd = resolve(repoPath);

  try {
    const out = execFileSync('git', ['ls-files'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.split('\n').filter((line) => line.length > 0);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RepoError(
      `Impossible de lire les fichiers de « ${cwd} » : ${detail.trim()}\n` +
        "L'outil pilote des dépôts git ; initialise le dépôt avant de générer un contexte.",
    );
  }
}

/**
 * Arborescence résumée aux répertoires.
 *
 * Lister chaque fichier serait exact et illisible : sur un dépôt réel, la liste
 * mangerait tout le contexte du chat pour ne rien apprendre. Les répertoires et
 * leur volume suffisent à situer où le travail atterrit.
 *
 * Chaque ligne porte son chemin ENTIER, sans indentation. Un arbre indenté
 * mentirait : un répertoire qui ne contient que des sous-répertoires n'a aucun
 * fichier à lui, n'apparaîtrait pas, et ses enfants sembleraient appartenir au
 * répertoire listé juste avant.
 */
export function summarizeTree(files: string[], maxDepth = 4): RepoTree {
  const counts = new Map<string, number>();

  for (const file of files) {
    const parts = file.split('/');
    // Le dernier morceau est le fichier : ses répertoires parents seuls comptent.
    const directories = parts.slice(0, -1).slice(0, maxDepth);

    // Un fichier à la racine appartient à la racine.
    const key = directories.length > 0 ? directories.join('/') : '.';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const lines = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, files]) => ({ path, files }));

  return { totalFiles: files.length, lines };
}

interface PackageJson {
  name?: unknown;
  dependencies?: unknown;
  scripts?: unknown;
  workspaces?: unknown;
}

function readPackageJson(repoPath: string): PackageJson | null {
  try {
    return JSON.parse(readFileSync(join(resolve(repoPath), 'package.json'), 'utf8')) as PackageJson;
  } catch {
    // Un dépôt sans package.json est légitime : on décrit ce qu'on trouve.
    return null;
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {};

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

export function readStack(repoPath: string): RepoStack {
  const pkg = readPackageJson(repoPath);

  return {
    packageName: typeof pkg?.name === 'string' ? pkg.name : null,
    dependencies: Object.keys(stringRecord(pkg?.dependencies)).sort(),
    scripts: stringRecord(pkg?.scripts),
    workspaces: Array.isArray(pkg?.workspaces)
      ? pkg.workspaces.filter((entry): entry is string => typeof entry === 'string')
      : [],
  };
}
