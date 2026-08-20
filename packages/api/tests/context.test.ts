import { execFileSync } from 'node:child_process';
import { eq } from 'drizzle-orm';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { projects, tickets } from '../src/db/schema.js';
import { importFromText } from '../src/import/apply.js';
import { parseBatch } from '../src/import/contract.js';
import { EXAMPLE_BATCH, collectContext, generateContext } from '../src/context/render.js';
import { RepoError, summarizeTree, trackedFiles } from '../src/context/repo.js';

let handle: Database$;
let depot: string;
let projectId: string;

/** Un dépôt jouet, réellement sous git : c'est git qui dit quels fichiers comptent. */
function creerDepot(): string {
  const dossier = mkdtempSync(join(tmpdir(), 'aiw-depot-'));

  mkdirSync(join(dossier, 'src', 'panier'), { recursive: true });
  mkdirSync(join(dossier, 'tests'), { recursive: true });
  mkdirSync(join(dossier, 'node_modules', 'gadget'), { recursive: true });

  writeFileSync(join(dossier, 'src', 'panier', 'total.ts'), 'export const total = 0;\n');
  writeFileSync(join(dossier, 'src', 'panier', 'vider.ts'), 'export const vider = () => {};\n');
  writeFileSync(join(dossier, 'src', 'index.ts'), 'export {};\n');
  writeFileSync(join(dossier, 'tests', 'panier.test.ts'), 'export {};\n');
  writeFileSync(join(dossier, 'node_modules', 'gadget', 'index.js'), 'module.exports = {};\n');
  writeFileSync(join(dossier, '.gitignore'), 'node_modules/\n');
  writeFileSync(
    join(dossier, 'package.json'),
    JSON.stringify({
      name: 'petit-pecheur',
      dependencies: { fastify: '^5.0.0', 'drizzle-orm': '^0.45.0' },
      scripts: { test: 'vitest run', build: 'tsc' },
    }),
  );

  execFileSync('git', ['init', '-q'], { cwd: dossier });
  execFileSync('git', ['add', '-A'], { cwd: dossier });

  return dossier;
}

beforeEach(() => {
  handle = openTestDatabase();
  depot = creerDepot();
  projectId = handle.db
    .insert(projects)
    .values({ name: 'petit-pecheur', repoPath: depot })
    .returning()
    .get()!.id;
});

afterEach(() => {
  handle.close();
  rmSync(depot, { recursive: true, force: true });
});

describe('lecture du dépôt', () => {
  it('ne remonte que ce que git suit', () => {
    // Un parcours du disque remonterait node_modules et noierait le contexte
    // sans rien apprendre à personne.
    const files = trackedFiles(depot);

    expect(files).toContain('src/panier/total.ts');
    expect(files.some((f) => f.includes('node_modules'))).toBe(false);
  });

  it('dit quoi faire quand le dossier n’est pas un dépôt git', () => {
    const vide = mkdtempSync(join(tmpdir(), 'aiw-vide-'));
    try {
      expect(() => trackedFiles(vide)).toThrow(RepoError);
      expect(() => trackedFiles(vide)).toThrow(/initialise le dépôt/);
    } finally {
      rmSync(vide, { recursive: true, force: true });
    }
  });

  it('résume l’arborescence aux répertoires plutôt qu’aux fichiers', () => {
    const tree = summarizeTree(['src/a.ts', 'src/b.ts', 'src/panier/c.ts', 'racine.md']);

    expect(tree.totalFiles).toBe(4);
    expect(tree.lines).toEqual([
      { path: '.', files: 1 },
      { path: 'src', files: 2 },
      { path: 'src/panier', files: 1 },
    ]);
  });

  it('plafonne la profondeur pour rester compact', () => {
    const tree = summarizeTree(['a/b/c/d/e/f.ts'], 2);
    expect(tree.lines.map((l) => l.path)).toEqual(['a/b']);
  });

  it('porte le chemin entier de chaque repertoire', () => {
    // Un repertoire qui ne contient que des sous-repertoires n'a aucun fichier
    // a lui : indente, ses enfants sembleraient appartenir au voisin du dessus.
    const tree = summarizeTree(['docs/a.md', 'packages/api/b.ts', 'packages/core/c.ts']);

    expect(tree.lines.map((l) => l.path)).toEqual(['docs', 'packages/api', 'packages/core']);
  });
});

describe('contexte généré', () => {
  it('décrit le dépôt tel qu’il est', () => {
    const texte = generateContext(handle.db, projectId);

    expect(texte).toMatch(/# Contexte projet — petit-pecheur/);
    expect(texte).toMatch(/src\/panier\//);
    expect(texte).toMatch(/fastify/);
    expect(texte).toMatch(/npm run test/);
    expect(texte).not.toMatch(/node_modules/);
  });

  it('énumère les références déjà prises', () => {
    // Sans cette liste, le chat propose des références qui existent déjà et
    // écrase du travail au lieu d'en ajouter.
    importFromText(
      handle.db,
      projectId,
      JSON.stringify({
        tickets: [
          { ref: 'PP-1', title: 'Vider le panier', acceptance_criteria: ['le panier se vide'] },
          { ref: 'PP-2', title: 'Total à zéro', acceptance_criteria: ['le total repasse à zéro'] },
        ],
      }),
    );

    const texte = generateContext(handle.db, projectId);

    expect(texte).toMatch(/\| PP-1 \| spec \| Vider le panier \|/);
    expect(texte).toMatch(/Références déjà prises.*PP-1, PP-2/);
  });

  it('dit que les références sont libres quand il n’y a aucun ticket', () => {
    expect(generateContext(handle.db, projectId)).toMatch(/toutes libres/);
  });

  it('met en tete ce qui bouge, et les tickets termines en fin', () => {
    // Le chat doit voir d'abord ce sur quoi on travaille : c'est la que se
    // jouent les doublons et les dependances.
    importFromText(
      handle.db,
      projectId,
      JSON.stringify({
        tickets: [
          { ref: 'PP-3', title: 'En cours', acceptance_criteria: ['un critere'] },
          { ref: 'PP-5', title: 'A cadrer', acceptance_criteria: ['un critere'] },
          { ref: 'PP-9', title: 'Fini', acceptance_criteria: ['un critere'] },
        ],
      }),
    );

    handle.db.update(tickets).set({ phase: 'implement' }).where(eq(tickets.reference, 'PP-3')).run();
    handle.db.update(tickets).set({ phase: 'done' }).where(eq(tickets.reference, 'PP-9')).run();

    const ordre = collectContext(handle.db, projectId).tickets.map((t) => t.reference);
    expect(ordre).toEqual(['PP-3', 'PP-5', 'PP-9']);
  });
});

describe('exemple de lot inclus dans le contexte', () => {
  it('est un lot que l’outil sait réellement lire', () => {
    // Le garde-fou qui compte : si le contrat change sans que l'exemple suive,
    // le contexte distribuerait un format que l'import refuse — et l'erreur
    // n'apparaîtrait qu'au premier lot produit par le chat.
    const batch = parseBatch(EXAMPLE_BATCH);

    expect(batch.tickets).toHaveLength(1);
    expect(batch.tickets[0]!.acceptance_criteria.length).toBeGreaterThan(0);
    expect(batch.tickets[0]!.kind).toBe('code');
  });

  it('est proposé dans le texte remis au chat', () => {
    expect(generateContext(handle.db, projectId)).toContain(EXAMPLE_BATCH);
  });
});
