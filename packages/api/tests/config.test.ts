import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { providers, roleBindings } from '../src/db/schema.js';
import {
  ConfigEditError,
  addProvider,
  allowSameVendorForReview,
  assignRole,
  clearRole,
  removeProvider,
  setProviderEnabled,
} from '../src/config/edit.js';
import { loadProviders, loadProvidersConfig } from '../src/config/store.js';
import { findAdapter } from '../src/config/adapters.js';

let handle: Database$;

beforeEach(() => {
  handle = openTestDatabase();
});

afterEach(() => {
  handle.close();
});

/** Deux comptes Claude et un Gemini : la configuration réelle visée. */
function deuxClaudeEtUnGemini(): void {
  addProvider(handle.db, { id: 'claude-perso', adapter: 'claude-code' });
  addProvider(handle.db, { id: 'claude-boulot', adapter: 'claude-code' });
  addProvider(handle.db, { id: 'gemini', adapter: 'gemini-cli' });
}

function problemes(action: () => void): string[] {
  try {
    action();
    throw new Error('la modification aurait dû être refusée');
  } catch (error) {
    if (error instanceof ConfigEditError) return error.problems;
    throw error;
  }
}

describe('adaptateurs', () => {
  it('portent le vendor et les capacités, pas la base', () => {
    // Les rendre éditables reviendrait à valider une affirmation de
    // l'utilisateur contre elle-même.
    addProvider(handle.db, { id: 'claude-perso', adapter: 'claude-code' });

    const [monté] = loadProviders(handle.db);
    expect(monté!.vendor).toBe('anthropic');
    expect(monté!.capabilities()).toEqual(findAdapter('claude-code')!.capabilities);

    // Et rien de tout cela n'est stocké dans la ligne.
    const colonnes = Object.keys(handle.db.select().from(providers).all()[0]!);
    expect(colonnes).not.toContain('vendor');
    expect(colonnes).not.toContain('capabilities');
  });

  it('refuse un adaptateur inconnu, en nommant ceux qui existent', () => {
    const found = problemes(() => addProvider(handle.db, { id: 'x', adapter: 'gpt-9' })).join('\n');
    expect(found).toMatch(/adaptateur inconnu/);
    expect(found).toMatch(/claude-code/);
  });

  it('refuse un identifiant qui ne tiendrait pas dans une URL', () => {
    expect(problemes(() => addProvider(handle.db, { id: 'Mon Compte', adapter: 'claude-code' }))).
      toHaveLength(1);
  });

  it('refuse un identifiant déjà pris', () => {
    addProvider(handle.db, { id: 'claude-perso', adapter: 'claude-code' });
    expect(problemes(() => addProvider(handle.db, { id: 'claude-perso', adapter: 'gemini-cli' })))
      .toHaveLength(1);
  });
});

describe('multi-comptes', () => {
  it('accepte deux instances du même adaptateur', () => {
    // Deux abonnements Claude sont deux comptes, donc deux quotas : c'est le
    // cas que la configuration doit savoir exprimer.
    deuxClaudeEtUnGemini();

    const montés = loadProviders(handle.db);
    expect(montés.map((p) => p.id).sort()).toEqual(['claude-boulot', 'claude-perso', 'gemini']);
    expect(montés.filter((p) => p.vendor === 'anthropic')).toHaveLength(2);
  });

  it('refuse de les opposer comme implémenteur et juge', () => {
    // Le piège du multi-comptes : deux identifiants, un seul modèle.
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });

    const found = problemes(() =>
      assignRole(handle.db, { role: 'review', provider: 'claude-boulot' }),
    ).join('\n');

    expect(found).toMatch(/un seul éditeur \(anthropic\)/);
  });
});

describe('édition validée', () => {
  it('n’enregistre rien quand le résultat serait invalide', () => {
    // Le point qui fait tenir tout le reste : sans annulation, l'interface
    // laisserait une configuration cassée en base, et l'erreur ne se verrait
    // qu'au prochain départ de ticket.
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });

    expect(() => assignRole(handle.db, { role: 'review', provider: 'claude-boulot' })).toThrow(
      ConfigEditError,
    );

    const bindings = handle.db.select().from(roleBindings).all();
    expect(bindings.map((b) => b.role)).toEqual(['implement']);
  });

  it('valide le résultat, pas la modification seule', () => {
    // Affecter un juge est innocent en soi et fautif selon qui implémente :
    // seul l'état d'arrivée peut le dire.
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'review', provider: 'claude-boulot' });

    // Le même geste, dans l'autre sens, est refusé.
    expect(() => assignRole(handle.db, { role: 'implement', provider: 'claude-perso' })).toThrow(
      ConfigEditError,
    );
  });

  it('accepte deux éditeurs différents', () => {
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });
    assignRole(handle.db, { role: 'review', provider: 'gemini' });

    const config = loadProvidersConfig(handle.db);
    expect(config.roles.implement?.provider).toBe('claude-perso');
    expect(config.roles.review?.provider).toBe('gemini');
  });

  it('laisse renoncer explicitement à l’indépendance du juge', () => {
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });

    allowSameVendorForReview(handle.db, true);
    expect(() => assignRole(handle.db, { role: 'review', provider: 'claude-boulot' })).not.toThrow();

    // Et revenir en arrière est refusé tant que la configuration ne suit pas :
    // le réglage ne peut pas être retiré en laissant une config qu'il couvrait.
    expect(() => allowSameVendorForReview(handle.db, false)).toThrow(ConfigEditError);
  });

  it('accepte codex comme titulaire d’un role', () => {
    // L'interdiction est levee : le compte du cadrage peut aussi travailler.
    addProvider(handle.db, { id: 'codex', adapter: 'codex-cli' });
    addProvider(handle.db, { id: 'gemini', adapter: 'gemini-cli' });

    expect(() => assignRole(handle.db, { role: 'implement', provider: 'codex' })).not.toThrow();
    expect(() => assignRole(handle.db, { role: 'review', provider: 'gemini' })).not.toThrow();
  });
});

describe('affectation des rôles', () => {
  it('refuse un fournisseur inconnu', () => {
    expect(problemes(() => assignRole(handle.db, { role: 'implement', provider: 'fantome' })))
      .toHaveLength(1);
  });

  it('refuse un titulaire qui est aussi son propre remplaçant', () => {
    // Un repli sur soi-même n'est pas un repli.
    deuxClaudeEtUnGemini();

    const found = problemes(() =>
      assignRole(handle.db, {
        role: 'implement',
        provider: 'claude-perso',
        fallback: ['claude-perso'],
      }),
    ).join('\n');

    expect(found).toMatch(/à la fois titulaire et remplaçant/);
  });

  it('enregistre les remplaçants dans l’ordre', () => {
    deuxClaudeEtUnGemini();
    assignRole(handle.db, {
      role: 'implement',
      provider: 'claude-perso',
      fallback: ['claude-boulot', 'gemini'],
    });

    expect(loadProvidersConfig(handle.db).roles.implement?.fallback).toEqual([
      'claude-boulot',
      'gemini',
    ]);
  });

  it('remplace l’affectation au lieu d’en empiler', () => {
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });
    assignRole(handle.db, { role: 'implement', provider: 'claude-boulot' });

    expect(handle.db.select().from(roleBindings).all()).toHaveLength(1);
    expect(loadProvidersConfig(handle.db).roles.implement?.provider).toBe('claude-boulot');
  });
});

describe('retrait d’un fournisseur', () => {
  it('refuse tant qu’il tient un rôle, en nommant lequel', () => {
    // « FOREIGN KEY constraint failed » n'apprendrait rien à personne.
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });

    const found = problemes(() => removeProvider(handle.db, 'claude-perso')).join('\n');
    expect(found).toMatch(/tient encore le rôle « implement »/);
  });

  it('refuse aussi quand il n’est que remplaçant', () => {
    // Le retirer laisserait une chaîne de repli qui pointe dans le vide.
    deuxClaudeEtUnGemini();
    assignRole(handle.db, {
      role: 'implement',
      provider: 'claude-perso',
      fallback: ['claude-boulot'],
    });

    expect(problemes(() => removeProvider(handle.db, 'claude-boulot'))).toHaveLength(1);
  });

  it('accepte une fois le rôle confié à un autre', () => {
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });
    assignRole(handle.db, { role: 'implement', provider: 'gemini' });

    removeProvider(handle.db, 'claude-perso');
    expect(loadProviders(handle.db).map((p) => p.id).sort()).toEqual(['claude-boulot', 'gemini']);
  });

  it('signale un identifiant qui n’existe pas', () => {
    expect(problemes(() => removeProvider(handle.db, 'fantome'))).toHaveLength(1);
  });
});

describe('fournisseur désactivé', () => {
  it('se déclare indisponible sans disparaître de la configuration', async () => {
    // Couper un compte le temps d'une panne ne doit pas obliger à le
    // reconfigurer ensuite.
    deuxClaudeEtUnGemini();
    setProviderEnabled(handle.db, 'claude-perso', false);

    const monté = loadProviders(handle.db).find((p) => p.id === 'claude-perso')!;
    expect(await monté.health()).toEqual({ available: false, detail: 'désactivé' });
    expect(handle.db.select().from(providers).all()).toHaveLength(3);
  });
});

describe('rôle libéré', () => {
  it('disparaît de la configuration', () => {
    deuxClaudeEtUnGemini();
    assignRole(handle.db, { role: 'implement', provider: 'claude-perso' });
    clearRole(handle.db, 'implement');

    expect(loadProvidersConfig(handle.db).roles.implement).toBeUndefined();
  });
});
