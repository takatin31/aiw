import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { projects, tickets } from '../src/db/schema.js';
import { ImportError, parseBatch } from '../src/import/contract.js';
import { applyPlan, importFromText } from '../src/import/apply.js';

let handle: Database$;
let projectId: string;

beforeEach(() => {
  handle = openTestDatabase();
  projectId = handle.db
    .insert(projects)
    .values({ name: 'petit-pecheur', repoPath: './depots/petit-pecheur' })
    .returning()
    .get()!.id;
});

afterEach(() => {
  handle.close();
});

/** Un ticket de code minimal mais valide. */
function ticket(ref: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref,
    title: `Titre de ${ref}`,
    acceptance_criteria: [`${ref} fait ce qu'il annonce`],
    ...extra,
  };
}

function lot(...list: Record<string, unknown>[]): string {
  return JSON.stringify({ tickets: list });
}

function importer(raw: string) {
  return importFromText(handle.db, projectId, raw);
}

function relire(reference: string) {
  return handle.db.select().from(tickets).where(eq(tickets.reference, reference)).all()[0];
}

function problemes(raw: string): string[] {
  try {
    importer(raw);
    throw new Error('l’import aurait dû être refusé');
  } catch (error) {
    if (error instanceof ImportError) return error.problems;
    throw error;
  }
}

describe('forme du lot', () => {
  it('refuse un texte qui n’est pas du JSON', () => {
    expect(problemes('{ ceci n’est pas du json')[0]).toMatch(/n'est pas du JSON valide/);
  });

  it('situe le ticket fautif plutôt que son chemin technique', () => {
    const raw = JSON.stringify({ tickets: [ticket('PP-1'), { ref: 'PP-2' }] });
    const found = problemes(raw).join(' | ');
    expect(found).toMatch(/ticket n°2, champ « title »/);
    // Et en français : le lot se corrige sans changer de langue en route.
    expect(found).toMatch(/attendu/);
  });

  it('refuse un champ inconnu au lieu de l’avaler en silence', () => {
    // Une faute de frappe dans « acceptance_criteria » ferait autrement un
    // ticket sans critère, accepté puis bloqué bien plus tard.
    const raw = lot(ticket('PP-1', { acceptance_critera: ['oups'] }));
    expect(problemes(raw).join('\n')).toMatch(/acceptance_critera/);
  });

  it('refuse un lot vide', () => {
    expect(problemes(JSON.stringify({ tickets: [] })).join('\n')).toMatch(/lot vide/);
  });

  it('refuse une version de contrat qu’il ne sait pas lire', () => {
    const raw = JSON.stringify({ version: 99, tickets: [ticket('PP-1')] });
    expect(problemes(raw)[0]).toMatch(/version 99/);
  });

  it('applique les valeurs par défaut du contrat', () => {
    const batch = parseBatch(lot(ticket('PP-1')));
    expect(batch.version).toBe(1);
    expect(batch.tickets[0]!.kind).toBe('code');
    expect(batch.tickets[0]!.priority).toBe(100);
    expect(batch.tickets[0]!.depends_on).toEqual([]);
  });
});

describe('cohérence du lot', () => {
  it('rassemble TOUS les problèmes, pas seulement le premier', () => {
    // Corriger un lot une erreur à la fois, en relançant à chaque fois, est un
    // supplice qu'aucune interface ne rachète.
    const raw = lot(
      { ref: 'PP-1', title: 'Sans critère', acceptance_criteria: [] },
      { ref: 'PP-1', title: 'Doublon', acceptance_criteria: ['un critère'] },
      ticket('PP-3', { depends_on: ['PP-404'] }),
    );

    const found = problemes(raw);
    expect(found.length).toBeGreaterThanOrEqual(3);
    expect(found.join('\n')).toMatch(/référence en double/);
    expect(found.join('\n')).toMatch(/aucun critère d'acceptation/);
    expect(found.join('\n')).toMatch(/PP-404/);
  });

  it('refuse un ticket de code sans critère d’acceptation', () => {
    const raw = lot({ ref: 'PP-1', title: 'Vague', acceptance_criteria: [] });
    expect(problemes(raw).join('\n')).toMatch(/rien ne permettrait de vérifier le travail/);
  });

  it('refuse un ticket d’asset sans contrat d’usage', () => {
    const raw = lot({ ref: 'PP-1', title: 'Une image', kind: 'asset' });
    expect(problemes(raw).join('\n')).toMatch(/sans contrat d'usage/);
  });

  it('accepte un ticket d’asset avec son contrat', () => {
    const raw = lot({
      ref: 'PP-1',
      title: 'Une image',
      kind: 'asset',
      asset: { usage: 'écran d’accueil', format: 'png' },
    });
    expect(importer(raw).created).toEqual(['PP-1']);
  });

  it('refuse un ticket qui dépend de lui-même', () => {
    expect(problemes(lot(ticket('PP-1', { depends_on: ['PP-1'] }))).join('\n')).toMatch(
      /dépend de lui-même/,
    );
  });

  it('refuse un cycle interne au lot', () => {
    const raw = lot(
      ticket('PP-1', { depends_on: ['PP-2'] }),
      ticket('PP-2', { depends_on: ['PP-1'] }),
    );
    expect(problemes(raw).join('\n')).toMatch(/dépendances circulaires/);
  });

  it('refuse le lot du mauvais projet', () => {
    const raw = JSON.stringify({ project: 'autre-depot', tickets: [ticket('PP-1')] });
    expect(problemes(raw)[0]).toMatch(/vise le projet « autre-depot »/);
  });
});

describe('dépendances hors lot', () => {
  it('accepte une dépendance vers un ticket déjà en base', () => {
    // Le graphe se construit par morceaux : exiger le lot complet obligerait à
    // réinclure tout l'historique à chaque import.
    importer(lot(ticket('PP-1')));

    const rapport = importer(lot(ticket('PP-2', { depends_on: ['PP-1'] })));
    expect(rapport.created).toEqual(['PP-2']);
    expect(relire('PP-2')!.dependsOn).toEqual(['PP-1']);
  });

  it('refuse une dépendance qui n’existe nulle part', () => {
    expect(problemes(lot(ticket('PP-1', { depends_on: ['PP-999'] }))).join('\n')).toMatch(
      /ni dans le lot ni déjà en base/,
    );
  });
});

describe('réimport', () => {
  it('met à jour un ticket resté en spec', () => {
    importer(lot(ticket('PP-1', { title: 'Première version' })));

    const rapport = importer(
      lot(
        ticket('PP-1', {
          title: 'Version corrigée',
          acceptance_criteria: ['un critère plus précis'],
          priority: 200,
        }),
      ),
    );

    expect(rapport.created).toEqual([]);
    expect(rapport.updated).toEqual(['PP-1']);

    const relu = relire('PP-1')!;
    expect(relu.title).toBe('Version corrigée');
    expect(relu.acceptanceCriteria).toEqual(['un critère plus précis']);
    expect(relu.priority).toBe(200);
    expect(handle.db.select().from(tickets).all()).toHaveLength(1);
  });

  it('efface le motif de blocage devenu caduc', () => {
    importer(lot(ticket('PP-1')));
    handle.db
      .update(tickets)
      .set({ holdReason: 'critères trop vagues' })
      .where(eq(tickets.reference, 'PP-1'))
      .run();

    importer(lot(ticket('PP-1', { acceptance_criteria: ['un critère précis'] })));

    // Le reproche portait sur la version précédente : l'afficher encore
    // signalerait un problème déjà corrigé.
    expect(relire('PP-1')!.holdReason).toBeNull();
  });

  it('écarte un ticket déjà prêt à partir, en disant quoi faire', () => {
    importer(lot(ticket('PP-1', { title: 'Version initiale' })));
    handle.db.update(tickets).set({ phase: 'ready' }).where(eq(tickets.reference, 'PP-1')).run();

    const rapport = importer(lot(ticket('PP-1', { title: 'Version tardive' })));

    expect(rapport.updated).toEqual([]);
    expect(rapport.skipped).toHaveLength(1);
    expect(rapport.skipped[0]!.reason).toMatch(/Remets-le en « spec »/);
    // Changer les critères d'un ticket que l'ordonnanceur peut réserver à tout
    // instant reviendrait à déplacer la cible d'un run sur le point de partir.
    expect(relire('PP-1')!.title).toBe('Version initiale');
  });

  it('écarte aussi un ticket en cours d’implémentation', () => {
    importer(lot(ticket('PP-1')));
    handle.db.update(tickets).set({ phase: 'implement' }).where(eq(tickets.reference, 'PP-1')).run();

    const rapport = importer(lot(ticket('PP-1', { title: 'Trop tard' })));
    expect(rapport.skipped[0]!.reason).toMatch(/« implement »/);
  });

  it('rejoue le même lot sans rien dupliquer', () => {
    const raw = lot(ticket('PP-1'), ticket('PP-2', { depends_on: ['PP-1'] }));

    expect(importer(raw).created).toEqual(['PP-1', 'PP-2']);
    expect(importer(raw).updated).toEqual(['PP-1', 'PP-2']);
    expect(handle.db.select().from(tickets).all()).toHaveLength(2);
  });
});

describe('cycle sur le graphe fusionné', () => {
  it('refuse un cycle formé entre le lot et la base', () => {
    // Le cas que vérifier le lot seul laisserait passer : chaque moitié est
    // saine, le résultat tourne en rond.
    importer(lot(ticket('PP-7')));
    importer(lot(ticket('PP-12', { depends_on: ['PP-7'] })));

    // PP-7 est encore en spec, donc réimportable — et le voilà qui dépend de
    // PP-12, qui dépend de PP-7.
    const raw = lot(ticket('PP-7', { depends_on: ['PP-12'] }));

    expect(problemes(raw).join('\n')).toMatch(/dépendances circulaires/);
    expect(relire('PP-7')!.dependsOn).toEqual([]);
  });

  it('ignore un cycle qui ne se formerait que sur un ticket écarté', () => {
    // PP-7 est parti : le lot ne s'appliquera pas à lui, et mesurer un graphe
    // qui n'existera jamais reviendrait à refuser un import inoffensif.
    importer(lot(ticket('PP-7')));
    importer(lot(ticket('PP-12', { depends_on: ['PP-7'] })));
    handle.db.update(tickets).set({ phase: 'ready' }).where(eq(tickets.reference, 'PP-7')).run();

    const rapport = importer(lot(ticket('PP-7', { depends_on: ['PP-12'] })));

    expect(rapport.skipped).toHaveLength(1);
    expect(relire('PP-7')!.dependsOn).toEqual([]);
  });
});

describe('tout ou rien', () => {
  it('n’écrit rien quand un seul ticket du lot est fautif', () => {
    const raw = lot(
      ticket('PP-1'),
      ticket('PP-2'),
      { ref: 'PP-3', title: 'Sans critère', acceptance_criteria: [] },
    );

    expect(() => importer(raw)).toThrow(ImportError);
    // Un lot à moitié appliqué serait pire qu'un lot refusé : on ne saurait
    // plus ce qui est passé.
    expect(handle.db.select().from(tickets).all()).toHaveLength(0);
  });

  it('ne laisse pas une mise à jour passer quand une autre échoue', () => {
    importer(lot(ticket('PP-1', { title: 'Intacte' }), ticket('PP-2', { title: 'Intacte' })));

    const raw = lot(
      ticket('PP-1', { title: 'Modifiée' }),
      { ref: 'PP-2', title: 'Modifiée', acceptance_criteria: [] },
    );

    expect(() => importer(raw)).toThrow(ImportError);
    expect(relire('PP-1')!.title).toBe('Intacte');
    expect(relire('PP-2')!.title).toBe('Intacte');
  });

  it("n'ecrit rien quand l'ecriture echoue en cours de route", () => {
    // Un plan que buildPlan ne produirait jamais : deux creations de la meme
    // reference. La contrainte d'unicite saute au second insert, et c'est la
    // transaction — et elle seule — qui empeche le premier de rester.
    const deuxFois = parseBatch(lot(ticket('PP-1'))).tickets[0]!;

    expect(() =>
      applyPlan(handle.db, projectId, { create: [deuxFois, deuxFois], update: [], skip: [] }),
    ).toThrow(/UNIQUE/i);

    expect(handle.db.select().from(tickets).all()).toHaveLength(0);
  });
});

describe('phase à l’import', () => {
  it('dépose les tickets en spec, jamais en ready', () => {
    // Amener un ticket en « ready » est une décision humaine : l'import ne
    // lance pas de travail.
    importer(lot(ticket('PP-1'), ticket('PP-2')));

    for (const row of handle.db.select().from(tickets).all()) {
      expect(row.phase).toBe('spec');
      expect(row.claimedAt).toBeNull();
    }
  });
});
