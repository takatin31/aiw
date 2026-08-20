import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { projects, tickets } from '../src/db/schema.js';
import {
  CliError,
  createProject,
  explain,
  importFile,
  listProjects,
  resolveProject,
} from '../src/cli/commands.js';
import { ImportError } from '../src/import/contract.js';

let handle: Database$;
let dossier: string;

beforeEach(() => {
  handle = openTestDatabase();
  dossier = mkdtempSync(join(tmpdir(), 'aiw-cli-'));
});

afterEach(() => {
  handle.close();
  rmSync(dossier, { recursive: true, force: true });
});

function ecrireLot(contenu: unknown): string {
  const chemin = join(dossier, 'lot.json');
  writeFileSync(chemin, JSON.stringify(contenu));
  return chemin;
}

describe('déclaration d’un projet', () => {
  it('enregistre le dépôt en chemin absolu', () => {
    // Un chemin relatif dépendrait du répertoire d'où la commande est lancée :
    // le même projet désignerait deux dépôts selon l'endroit où on tape.
    createProject(handle.db, 'petit-pecheur', './un/depot');

    const row = handle.db.select().from(projects).all()[0]!;
    expect(row.repoPath).toBe(resolve('./un/depot'));
  });

  it('refuse un nom déjà pris', () => {
    createProject(handle.db, 'petit-pecheur', dossier);
    expect(() => createProject(handle.db, 'petit-pecheur', dossier)).toThrow(CliError);
  });

  it('dit par où commencer quand il n’y a aucun projet', () => {
    expect(listProjects(handle.db)).toMatch(/aiw projet <nom>/);
  });
});

describe('choix du projet', () => {
  it('prend le seul projet sans qu’on ait à le nommer', () => {
    // L'outil est mono-projet en pratique : l'exiger à chaque appel serait une
    // cérémonie sans contrepartie.
    createProject(handle.db, 'petit-pecheur', dossier);
    expect(resolveProject(handle.db).name).toBe('petit-pecheur');
  });

  it('refuse de deviner dès qu’il y en a plusieurs', () => {
    createProject(handle.db, 'alpha', dossier);
    createProject(handle.db, 'beta', dossier);

    expect(() => resolveProject(handle.db)).toThrow(/--projet/);
  });

  it('nomme les projets existants quand celui demandé n’existe pas', () => {
    createProject(handle.db, 'alpha', dossier);
    expect(() => resolveProject(handle.db, 'gamma')).toThrow(/alpha/);
  });
});

describe('import depuis un fichier', () => {
  it('rend compte de ce qui a été écrit', () => {
    createProject(handle.db, 'petit-pecheur', dossier);
    const project = resolveProject(handle.db);

    const fichier = ecrireLot({
      tickets: [
        { ref: 'PP-1', title: 'Vider le panier', acceptance_criteria: ['le panier se vide'] },
        { ref: 'PP-2', title: 'Le total', acceptance_criteria: ['le total repasse à zéro'] },
      ],
    });

    const sortie = importFile(handle.db, project, fichier);
    expect(sortie).toMatch(/Créés \(2\)\s+: PP-1, PP-2/);
  });

  it('détaille ce qui a été écarté, et pourquoi', () => {
    createProject(handle.db, 'petit-pecheur', dossier);
    const project = resolveProject(handle.db);
    const fichier = ecrireLot({
      tickets: [{ ref: 'PP-1', title: 'Initial', acceptance_criteria: ['un critère'] }],
    });

    importFile(handle.db, project, fichier);
    handle.db.update(tickets).set({ phase: 'ready' }).where(eq(tickets.reference, 'PP-1')).run();

    const sortie = importFile(handle.db, project, fichier);
    expect(sortie).toMatch(/Écartés \(1\)/);
    expect(sortie).toMatch(/Remets-le en « spec »/);
    expect(sortie).toMatch(/Rien n’a été écrit/);
  });

  it('signale un fichier illisible sans pile d’appels', () => {
    createProject(handle.db, 'petit-pecheur', dossier);
    expect(() => importFile(handle.db, resolveProject(handle.db), join(dossier, 'absent.json'))).toThrow(
      CliError,
    );
  });
});

describe('mise en forme des erreurs', () => {
  it('ajoute que rien n’a été écrit quand un lot est refusé', () => {
    // Sans cette phrase, on ne sait pas si le lot est passé à moitié.
    expect(explain(new ImportError(['un problème']))).toMatch(/Rien n'a été écrit/);
  });

  it('laisse remonter ce qu’elle ne sait pas expliquer', () => {
    // Un bug maquillé en message d'usage se cherche beaucoup plus longtemps.
    expect(explain(new TypeError('undefined is not a function'))).toBe('');
  });
});
