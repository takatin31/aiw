import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Ce que l'orchestrateur demande à git.
 *
 * Deux services : isoler le travail d'un agent dans un worktree, et savoir
 * exactement ce qu'il a touché. Le second fonde tous les contrôles de
 * périmètre — un diff incomplet, et les fichiers protégés ne le sont plus.
 */

/** Dossier de service de l'outil dans le worktree. Jamais du travail livré. */
export const CANAL_SERVICE = '.aiw';

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitError';
  }
}

async function git(args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await run('git', args, { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new GitError(`git ${args.join(' ')} a échoué dans ${cwd} :\n${detail.trim()}`);
  }
}

export async function currentCommit(repoPath: string): Promise<string> {
  return (await git(['rev-parse', 'HEAD'], repoPath)).trim();
}

export async function isRepo(path: string): Promise<boolean> {
  try {
    await git(['rev-parse', '--git-dir'], path);
    return true;
  } catch {
    return false;
  }
}

/** La branche existe-t-elle déjà, sous ce nom exact ? */
export async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  try {
    await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Écarte une branche existante sous un nouveau nom.
 *
 * Relancer un ticket doit repartir du commit de base, mais le travail déjà
 * produit a coûté du quota : l'écraser en silence serait le perdre. On le
 * range de côté, on n'en parle plus, et il reste récupérable.
 *
 * Le suffixe est collé par un TIRET, jamais par une barre : « aiw/PP-1/… »
 * ferait de « aiw/PP-1 » un répertoire de références, et git refuserait dès
 * lors d'y recréer une branche du même nom — « cannot lock ref … exists ».
 * L'archivage aurait empêché la relance qu'il devait rendre possible.
 */
export async function archiveBranch(repoPath: string, branch: string): Promise<string> {
  let n = 1;
  while (await branchExists(repoPath, `${branch}-precedent-${n}`)) n += 1;

  const archive = `${branch}-precedent-${n}`;
  await git(['branch', '-m', branch, archive], repoPath);

  return archive;
}

export interface Worktree {
  path: string;
  branch: string;
  baseCommit: string;
}

/**
 * Ouvre un espace de travail isolé pour un ticket.
 *
 * L'agent ne touche jamais le dépôt principal : son travail vit dans un
 * worktree, sur sa propre branche. Ce qui rend l'abandon gratuit — supprimer le
 * worktree suffit — et permet à deux tickets d'avancer sans se marcher dessus.
 */
export async function addWorktree(
  repoPath: string,
  path: string,
  branch: string,
  base?: string,
): Promise<Worktree> {
  const baseCommit = base ?? (await currentCommit(repoPath));

  await git(['worktree', 'add', '-b', branch, path, baseCommit], repoPath);

  return { path, branch, baseCommit };
}

/** Referme un espace de travail. Le travail non fusionné est perdu, c'est le but. */
export async function removeWorktree(repoPath: string, path: string): Promise<void> {
  await git(['worktree', 'remove', '--force', path], repoPath);
}

/**
 * Oublie les worktrees dont le dossier a disparu.
 *
 * Un arrêt brutal laisse des enregistrements sans dossier ; git refuse alors de
 * recréer un worktree au même endroit, et le ticket suivant échoue pour une
 * raison sans rapport avec lui.
 */
export async function pruneWorktrees(repoPath: string): Promise<void> {
  await git(['worktree', 'prune'], repoPath);
}

/**
 * Compare deux chemins tels que les rendent des sources différentes.
 *
 * git normalise en barres obliques (« C:/Users/… ») là où `path.join` produit
 * des barres inverses. Comparer sans normaliser faisait échouer la
 * reconnaissance d'un worktree existant, qui n'était donc jamais retiré — et
 * la relance butait sur « already exists ». Windows ignore par ailleurs la
 * casse des chemins.
 */
export function samePath(a: string, b: string): boolean {
  const net = (p: string) => {
    const normalisé = p.replaceAll('\\', '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normalisé.toLowerCase() : normalisé;
  };

  return net(a) === net(b);
}

export async function listWorktrees(repoPath: string): Promise<string[]> {
  const sortie = await git(['worktree', 'list', '--porcelain'], repoPath);

  return sortie
    .split('\n')
    .filter((ligne) => ligne.startsWith('worktree '))
    .map((ligne) => ligne.slice('worktree '.length).trim());
}

/**
 * Tout ce que l'agent a touché depuis le point de départ.
 *
 * Inclut les fichiers NON SUIVIS, et c'est le point qui compte : `git diff` ne
 * voit que ce que git connaît déjà. Un agent qui crée un fichier hors de son
 * périmètre — ou qui glisse un test complaisant dans un dossier protégé — ne
 * serait pas vu par un diff seul, et le contrôle de périmètre passerait à côté
 * de la seule chose qu'il devait attraper.
 *
 * Les chemins sont rendus avec des barres obliques, quelle que soit la
 * plateforme : les motifs de périmètre sont écrits une fois et doivent
 * fonctionner partout.
 *
 * Le dossier `.aiw/` est écarté : c'est le canal de service par lequel un
 * agent dépose une demande de décision, pas du travail livré. Le compter
 * ferait échouer le contrôle de périmètre sur un fichier que l'outil a
 * lui-même demandé. Git ne sait pas l'ignorer par worktree — l'exclusion est
 * donc faite ici, où elle se voit, plutôt que cachée dans la configuration du
 * dépôt de l'utilisateur.
 */
export async function changedFiles(worktreePath: string, baseCommit: string): Promise<string[]> {
  const chemins = new Set<string>();

  // Ce que git suit déjà : modifications, ajouts indexés, suppressions.
  const suivis = await git(['diff', '--name-only', baseCommit], worktreePath);
  for (const ligne of suivis.split('\n')) {
    if (ligne.trim()) chemins.add(ligne.trim());
  }

  // Ce que git ne suit pas encore. `--exclude-standard` respecte .gitignore :
  // les artefacts de build ne sont pas l'œuvre de l'agent.
  const nouveaux = await git(
    ['ls-files', '--others', '--exclude-standard'],
    worktreePath,
  );
  for (const ligne of nouveaux.split('\n')) {
    if (ligne.trim()) chemins.add(ligne.trim());
  }

  return [...chemins]
    .map((chemin) => chemin.replaceAll('\\', '/'))
    .filter((chemin) => chemin !== CANAL_SERVICE && !chemin.startsWith(`${CANAL_SERVICE}/`))
    .sort();
}

/** Le diff complet, pour le donner à lire au juge. */
export async function diffText(worktreePath: string, baseCommit: string): Promise<string> {
  return git(['diff', baseCommit], worktreePath);
}

/**
 * Fige l'état du worktree dans un commit.
 *
 * Un agent qui laisse son travail non commité le rendrait invisible au diff du
 * juge, et perdu au premier nettoyage.
 */
export async function commitAll(worktreePath: string, message: string): Promise<string | null> {
  // Le canal de service est exclu de l'ajout : une demande de décision n'a
  // rien à faire dans l'historique du dépôt piloté, et l'y committer la
  // rendrait visible au juge comme du travail livré.
  await git(['add', '-A', '--', '.', `:(exclude)${CANAL_SERVICE}`], worktreePath);

  const enAttente = await git(['status', '--porcelain'], worktreePath);
  if (enAttente.trim().length === 0) return null;

  await git(['commit', '-m', message, '--no-verify'], worktreePath);
  return currentCommit(worktreePath);
}
