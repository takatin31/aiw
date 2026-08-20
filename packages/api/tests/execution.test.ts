import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { maskSecrets, runCommand } from '../src/execution/command.js';
import {
  addWorktree,
  changedFiles,
  commitAll,
  currentCommit,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
} from '../src/execution/git.js';

let racine: string;
let depot: string;

/** Un dépôt avec un commit : sans commit, il n'y a pas de HEAD à référencer. */
function creerDepot(): string {
  const dossier = join(racine, 'depot');
  mkdirSync(join(dossier, 'src'), { recursive: true });
  mkdirSync(join(dossier, 'tests'), { recursive: true });

  writeFileSync(join(dossier, 'src', 'total.ts'), 'export const total = 0;\n');
  writeFileSync(join(dossier, 'tests', 'total.test.ts'), 'export {};\n');
  writeFileSync(join(dossier, '.gitignore'), 'dist/\n');

  const git = (...args: string[]) => execFileSync('git', args, { cwd: dossier });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@exemple.fr');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-q', '-m', 'départ');

  return dossier;
}

beforeEach(() => {
  racine = mkdtempSync(join(tmpdir(), 'aiw-exec-'));
  depot = creerDepot();
});

afterEach(() => {
  rmSync(racine, { recursive: true, force: true });
});

describe('exécution de commande', () => {
  it('rend le code de sortie et la sortie', async () => {
    const result = await runCommand({ command: 'echo bonjour', cwd: depot });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/bonjour/);
    expect(result.timedOut).toBe(false);
  });

  it('distingue un échec d’un succès', async () => {
    const result = await runCommand({ command: 'exit 3', cwd: depot });
    expect(result.exitCode).toBe(3);
  });

  it('ne bloque pas sur une commande qui ne rend jamais la main', async () => {
    // Sans délai, un agent parti en boucle immobiliserait la file pour toujours.
    const commande =
      process.platform === 'win32' ? 'ping -n 30 127.0.0.1 > NUL' : 'sleep 30';

    const result = await runCommand({ command: commande, cwd: depot, timeoutMs: 300 });

    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(10_000);
  });

  it('s’arrête quand on l’abandonne', async () => {
    const commande =
      process.platform === 'win32' ? 'ping -n 30 127.0.0.1 > NUL' : 'sleep 30';
    const controller = new AbortController();

    setTimeout(() => controller.abort(), 200);
    const result = await runCommand({
      command: commande,
      cwd: depot,
      signal: controller.signal,
      timeoutMs: 30_000,
    });

    expect(result.durationMs).toBeLessThan(10_000);
  });

  it('signale une commande introuvable au lieu de planter', async () => {
    const result = await runCommand({
      command: 'commande-qui-nexiste-pas-du-tout',
      cwd: depot,
    });

    expect(result.exitCode).not.toBe(0);
  });

  it('relaie la sortie ligne par ligne', async () => {
    const lignes: string[] = [];
    await runCommand({ command: 'echo une && echo deux', cwd: depot, onLine: (l) => lignes.push(l) });

    expect(lignes.join('\n')).toMatch(/une/);
    expect(lignes.join('\n')).toMatch(/deux/);
  });
});

describe('masquage des secrets', () => {
  it('efface les clés qui traversent une commande', () => {
    // La sortie est conservée et affichée : une clé qui passe là ne doit pas
    // rester stockée en clair pour toujours.
    const texte = [
      'export ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnop',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdef',
      'GOOGLE_KEY=AIzaSyA1234567890abcdefghijklmnop',
      'token: ghp_abcdefghijklmnopqrstuvwxyz',
    ].join('\n');

    const masqué = maskSecrets(texte);

    expect(masqué).not.toMatch(/sk-ant-api03-abcdefghijklmnop/);
    expect(masqué).not.toMatch(/eyJhbGciOiJIUzI1NiJ9abcdef/);
    expect(masqué).not.toMatch(/AIzaSyA1234567890abcdefghijklmnop/);
    expect(masqué).not.toMatch(/ghp_abcdefghijklmnopqrstuvwxyz/);
    expect(masqué).toMatch(/«masqué»/);
  });

  it('garde ce qui entoure, pour que la ligne reste lisible', () => {
    expect(maskSecrets('token: ghp_abcdefghijklmnopqrstuvwxyz')).toMatch(/^token: /);
  });

  it('laisse le texte ordinaire intact', () => {
    const texte = 'Tous les tests passent (12 réussis).';
    expect(maskSecrets(texte)).toBe(texte);
  });

  it('masque aussi dans la sortie d’une vraie commande', async () => {
    const result = await runCommand({
      command: 'echo token=ghp_abcdefghijklmnopqrstuvwxyz',
      cwd: depot,
    });

    expect(result.stdout).not.toMatch(/ghp_abcdefghijklmnopqrstuvwxyz/);
  });
});

describe('espaces de travail isolés', () => {
  it('ouvre un worktree sur sa propre branche', async () => {
    const chemin = join(racine, 'travail');
    const worktree = await addWorktree(depot, chemin, 'ticket/PP-1');

    expect(existsSync(join(chemin, 'src', 'total.ts'))).toBe(true);
    expect(worktree.baseCommit).toBe(await currentCommit(depot));
    expect(await listWorktrees(depot)).toHaveLength(2);
  });

  it('laisse le dépôt principal intact', async () => {
    // L'agent ne doit jamais toucher le dépôt d'où l'on pilote.
    const chemin = join(racine, 'travail');
    await addWorktree(depot, chemin, 'ticket/PP-1');

    writeFileSync(join(chemin, 'src', 'total.ts'), 'export const total = 42;\n');

    const { stdout } = await import('node:child_process').then((cp) => ({
      stdout: cp.execFileSync('git', ['status', '--porcelain'], { cwd: depot, encoding: 'utf8' }),
    }));
    expect(stdout.trim()).toBe('');
  });

  it('referme un worktree', async () => {
    const chemin = join(racine, 'travail');
    await addWorktree(depot, chemin, 'ticket/PP-1');
    await removeWorktree(depot, chemin);

    expect(existsSync(chemin)).toBe(false);
    expect(await listWorktrees(depot)).toHaveLength(1);
  });

  it('oublie un worktree dont le dossier a disparu', async () => {
    // Un arrêt brutal laisse l'enregistrement sans le dossier ; git refuse
    // alors d'en recréer un au même endroit, et le ticket suivant échoue pour
    // une raison sans rapport avec lui.
    const chemin = join(racine, 'travail');
    await addWorktree(depot, chemin, 'ticket/PP-1');
    rmSync(chemin, { recursive: true, force: true });

    await pruneWorktrees(depot);

    expect(await listWorktrees(depot)).toHaveLength(1);
    await expect(addWorktree(depot, chemin, 'ticket/PP-2')).resolves.toBeDefined();
  });
});

describe('ce que l’agent a touché', () => {
  let travail: string;
  let base: string;

  beforeEach(async () => {
    travail = join(racine, 'travail');
    const worktree = await addWorktree(depot, travail, 'ticket/PP-1');
    base = worktree.baseCommit;
  });

  it('voit un fichier modifié', async () => {
    writeFileSync(join(travail, 'src', 'total.ts'), 'export const total = 42;\n');
    expect(await changedFiles(travail, base)).toEqual(['src/total.ts']);
  });

  it('voit un fichier CRÉÉ, que git ne suit pas encore', async () => {
    // Le piège central : `git diff` ne voit que ce que git connaît déjà. Un
    // agent qui dépose un fichier hors de son périmètre — ou un test
    // complaisant dans un dossier protégé — passerait sous le radar, et le
    // contrôle raterait la seule chose qu'il devait attraper.
    writeFileSync(join(travail, 'src', 'triche.ts'), 'export const triche = true;\n');
    writeFileSync(join(travail, 'tests', 'complaisant.test.ts'), 'it.skip("rien", () => {});\n');

    expect(await changedFiles(travail, base)).toEqual([
      'src/triche.ts',
      'tests/complaisant.test.ts',
    ]);
  });

  it('voit une suppression', async () => {
    rmSync(join(travail, 'src', 'total.ts'));
    expect(await changedFiles(travail, base)).toEqual(['src/total.ts']);
  });

  it('ignore ce que .gitignore écarte', async () => {
    // Les artefacts de build ne sont pas l'œuvre de l'agent : les compter
    // ferait échouer le contrôle de périmètre à chaque compilation.
    mkdirSync(join(travail, 'dist'), { recursive: true });
    writeFileSync(join(travail, 'dist', 'total.js'), 'exports.total = 0;\n');

    expect(await changedFiles(travail, base)).toEqual([]);
  });

  it('rend des chemins en barres obliques sur toutes les plateformes', async () => {
    // Les motifs de périmètre sont écrits une fois et doivent fonctionner
    // partout : un « src\\total.ts » ne correspondrait à aucun d'eux.
    writeFileSync(join(travail, 'src', 'total.ts'), 'export const total = 42;\n');

    const touchés = await changedFiles(travail, base);
    expect(touchés.every((chemin) => !chemin.includes('\\'))).toBe(true);
  });

  it('voit encore les fichiers une fois commités', async () => {
    writeFileSync(join(travail, 'src', 'nouveau.ts'), 'export const nouveau = 1;\n');
    const commit = await commitAll(travail, 'travail de l’agent');

    expect(commit).not.toBeNull();
    expect(await changedFiles(travail, base)).toEqual(['src/nouveau.ts']);
  });

  it('ne commite rien quand rien n’a bougé', async () => {
    expect(await commitAll(travail, 'rien à faire')).toBeNull();
  });
});
