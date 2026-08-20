import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allPassed,
  checkProtectedPaths,
  checkWriteScope,
  fatalFailure,
  runCommandGate,
  runGates,
  summarize,
} from '../src/execution/gates.js';
import { addWorktree, commitAll, currentCommit } from '../src/execution/git.js';

let racine: string;
let depot: string;
let travail: string;
let base: string;

function git(dossier: string, ...args: string[]): void {
  execFileSync('git', args, { cwd: dossier });
}

beforeEach(async () => {
  racine = mkdtempSync(join(tmpdir(), 'aiw-gates-'));
  depot = join(racine, 'depot');

  mkdirSync(join(depot, 'src'), { recursive: true });
  mkdirSync(join(depot, 'tests'), { recursive: true });
  mkdirSync(join(depot, 'assets'), { recursive: true });

  writeFileSync(join(depot, 'src', 'total.ts'), 'export const total = 0;\n');
  writeFileSync(join(depot, 'tests', 'total.test.ts'), 'export const attendu = 0;\n');
  writeFileSync(join(depot, 'README.md'), '# projet\n');

  git(depot, 'init', '-q', '-b', 'main');
  git(depot, 'config', 'user.email', 'test@exemple.fr');
  git(depot, 'config', 'user.name', 'Test');
  git(depot, 'add', '-A');
  git(depot, 'commit', '-q', '-m', 'départ');

  travail = join(racine, 'travail');
  const worktree = await addWorktree(depot, travail, 'ticket/PP-1');
  base = worktree.baseCommit;
});

afterEach(() => {
  rmSync(racine, { recursive: true, force: true });
});

/** Écrit un fichier dans le worktree, en créant les dossiers au besoin. */
function ecrire(relatif: string, contenu: string): void {
  const chemin = join(travail, relatif);
  mkdirSync(join(chemin, '..'), { recursive: true });
  writeFileSync(chemin, contenu);
}

describe('contrôles par commande', () => {
  it('passe quand la commande réussit', async () => {
    const result = await runCommandGate({ kind: 'tests', command: 'exit 0', cwd: travail });

    expect(result.passed).toBe(true);
    expect(result.skipped).toBe(false);
  });

  it('échoue quand la commande échoue, et garde sa sortie', async () => {
    const result = await runCommandGate({
      kind: 'tests',
      // Une sortie produite par un outil, comme le seront les vraies : c'est
      // ce que l'orchestrateur lira, et les accents doivent y survivre.
      command: `node -e "console.log('3 tests \u00e9chou\u00e9s')" && exit 1`,
      cwd: travail,
    });

    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.output).toMatch(/3 tests échoués/);
  });

  it('saute un contrôle sans commande au lieu de le faire échouer', async () => {
    // Tous les projets n'ont pas de build : l'absence n'est pas une faute.
    const result = await runCommandGate({ kind: 'build', command: undefined, cwd: travail });

    expect(result.skipped).toBe(true);
    expect(result.passed).toBe(true);
  });

  it('dit qu’un délai a été dépassé plutôt que « les tests ont échoué »', async () => {
    // Envoyer chercher un bug là où il n'y a qu'une commande partie en boucle
    // coûte une demi-heure à qui lit le rapport.
    const commande = process.platform === 'win32' ? 'ping -n 30 127.0.0.1 > NUL' : 'sleep 30';
    const result = await runCommandGate({
      kind: 'tests',
      command: commande,
      cwd: travail,
      timeoutMs: 300,
    });

    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/délai dépassé/);
  });
});

describe('fichiers protégés', () => {
  const motifs = ['tests/**', '**/*.test.ts'];

  it('attrape des tests réécrits pour passer', async () => {
    // La façon la plus simple de rendre les tests verts est de les réécrire.
    // Sans ce contrôle, le résultat serait vert et la promesse vide.
    ecrire('tests/total.test.ts', 'export const attendu = 42;\n');

    const result = await checkProtectedPaths({ worktreePath: travail, baseline: base, patterns: motifs });

    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/tests\/total\.test\.ts/);
  });

  it('attrape un test complaisant AJOUTÉ, que git ne suit pas encore', async () => {
    // Le cas que `git diff` seul laisserait passer.
    ecrire('tests/complaisant.test.ts', 'it.skip("rien", () => {});\n');

    const result = await checkProtectedPaths({ worktreePath: travail, baseline: base, patterns: motifs });
    expect(result.passed).toBe(false);
  });

  it('ne se corrige jamais tout seul', async () => {
    // Toucher un fichier figé n'est pas un bug à réparer : renvoyer l'agent
    // « corriger » lui demanderait de mieux s'y prendre la prochaine fois.
    ecrire('tests/total.test.ts', 'export const attendu = 42;\n');

    const result = await checkProtectedPaths({ worktreePath: travail, baseline: base, patterns: motifs });
    expect(result.fatal).toBe(true);
  });

  it('laisse passer le travail légitime', async () => {
    ecrire('src/total.ts', 'export const total = 42;\n');

    const result = await checkProtectedPaths({ worktreePath: travail, baseline: base, patterns: motifs });
    expect(result.passed).toBe(true);
  });

  it('se compare à la fin de la phase spec, pas au départ du ticket', async () => {
    // C'est spec qui écrit les tests ; comparer au départ la ferait échouer
    // sur son propre travail.
    ecrire('tests/total.test.ts', 'export const attendu = 1;\n');
    const apresSpec = (await commitAll(travail, 'spec : tests'))!;

    // Depuis la fin de spec, plus rien n'a bougé côté tests.
    ecrire('src/total.ts', 'export const total = 1;\n');

    expect(
      (await checkProtectedPaths({ worktreePath: travail, baseline: apresSpec, patterns: motifs }))
        .passed,
    ).toBe(true);

    // Depuis le départ, en revanche, les tests ont bien changé.
    expect(
      (await checkProtectedPaths({ worktreePath: travail, baseline: base, patterns: motifs })).passed,
    ).toBe(false);
  });

  it('saute quand aucun motif n’est déclaré', async () => {
    const result = await checkProtectedPaths({ worktreePath: travail, baseline: base, patterns: [] });
    expect(result.skipped).toBe(true);
  });
});

describe('périmètre d’écriture', () => {
  const scope = { allow: ['src/**', '*.md'], deny: ['**/*.png'] };

  it('accepte ce qui reste dedans', async () => {
    ecrire('src/total.ts', 'export const total = 42;\n');
    ecrire('README.md', '# projet modifié\n');

    expect((await checkWriteScope({ worktreePath: travail, baseline: base, scope })).passed).toBe(true);
  });

  it('refuse un fichier hors des chemins autorisés', async () => {
    ecrire('assets/logo.svg', '<svg/>\n');

    const result = await checkWriteScope({ worktreePath: travail, baseline: base, scope });
    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/assets\/logo\.svg/);
  });

  it('refuse un fichier explicitement interdit, même dans un chemin autorisé', async () => {
    ecrire('src/capture.png', 'faux png\n');

    expect((await checkWriteScope({ worktreePath: travail, baseline: base, scope })).passed).toBe(
      false,
    );
  });

  it('ne restreint rien quand aucun périmètre n’est déclaré', async () => {
    // « allow vide » doit vouloir dire « pas de restriction » : l'inverse
    // ferait échouer tout ticket faute de configuration, et pousserait à
    // désactiver le contrôle plutôt qu'à le régler.
    ecrire('n-importe-ou/fichier.txt', 'contenu\n');

    const result = await checkWriteScope({ worktreePath: travail, baseline: base, scope: undefined });
    expect(result.skipped).toBe(true);
    expect(result.passed).toBe(true);
  });

  it('ne se corrige jamais tout seul', async () => {
    ecrire('assets/logo.svg', '<svg/>\n');
    expect((await checkWriteScope({ worktreePath: travail, baseline: base, scope })).fatal).toBe(true);
  });

  it('laisse tout passer quand seul un interdit est déclaré', async () => {
    // « interdis les images, le reste est libre » est un périmètre légitime.
    // Sans « allow », il ne faut PAS conclure que rien n'est autorisé : tout
    // ticket échouerait, et on désactiverait le contrôle au lieu de le régler.
    ecrire('src/total.ts', 'export const total = 42;\n');
    ecrire('n-importe-ou/note.txt', 'une note\n');

    const result = await checkWriteScope({
      worktreePath: travail,
      baseline: base,
      scope: { deny: ['**/*.png'] },
    });

    expect(result.skipped).toBe(false);
    expect(result.passed).toBe(true);
  });

  it('applique quand même l’interdit dans ce cas', async () => {
    ecrire('src/capture.png', 'faux png\n');

    const result = await checkWriteScope({
      worktreePath: travail,
      baseline: base,
      scope: { deny: ['**/*.png'] },
    });

    expect(result.passed).toBe(false);
  });
});

describe('enchaînement des contrôles', () => {
  it('n’exécute pas les tests quand le périmètre est violé', async () => {
    // Le vert obtenu par un agent qui a réécrit les tests ne prouve rien :
    // les lancer serait payer des minutes pour un résultat sans valeur.
    ecrire('tests/total.test.ts', 'export const attendu = 42;\n');

    const results = await runGates({
      worktreePath: travail,
      baseline: base,
      commands: { tests: 'exit 0' },
      protectedPaths: ['tests/**'],
    });

    expect(results.map((r) => r.kind)).toEqual(['protected_paths', 'write_scope']);
    expect(fatalFailure(results)?.kind).toBe('protected_paths');
  });

  it('exécute tout quand le périmètre est respecté', async () => {
    ecrire('src/total.ts', 'export const total = 42;\n');

    const results = await runGates({
      worktreePath: travail,
      baseline: base,
      commands: { tests: 'exit 0', typecheck: 'exit 0' },
      protectedPaths: ['tests/**'],
      writeScope: { allow: ['src/**'] },
    });

    expect(allPassed(results)).toBe(true);
    expect(results.map((r) => r.kind)).toContain('tests');
    expect(results.map((r) => r.kind)).toContain('typecheck');
  });

  it('rend un résumé lisible qui tait les contrôles sautés', async () => {
    ecrire('src/total.ts', 'export const total = 42;\n');

    const results = await runGates({
      worktreePath: travail,
      baseline: base,
      commands: { tests: 'exit 1' },
      protectedPaths: [],
    });

    const résumé = summarize(results);
    expect(résumé).toMatch(/✗ tests/);
    expect(résumé).not.toMatch(/aucune commande configurée/);
    expect(allPassed(results)).toBe(false);
  });

  it('ne considère pas un contrôle sauté comme un échec', async () => {
    ecrire('src/total.ts', 'export const total = 42;\n');

    const results = await runGates({
      worktreePath: travail,
      baseline: base,
      commands: {},
      protectedPaths: [],
    });

    expect(allPassed(results)).toBe(true);
    expect(results.every((r) => r.skipped)).toBe(true);
  });
});

describe('le diff, jamais la parole de l’agent', () => {
  it('voit ce que l’agent a fait même s’il a tout commité proprement', async () => {
    // Un agent qui commite son travail ne doit pas devenir invisible aux
    // contrôles : le point de comparaison est le commit de départ, pas l'index.
    ecrire('tests/triche.test.ts', 'export const triche = true;\n');
    await commitAll(travail, 'un commit qui a l’air honnête');

    const result = await checkProtectedPaths({
      worktreePath: travail,
      baseline: base,
      patterns: ['tests/**'],
    });

    expect(result.passed).toBe(false);
    expect(await currentCommit(travail)).not.toBe(base);
  });
});
