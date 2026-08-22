import type { Capability, ProviderVendor } from '@aiw/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTestDatabase, type Database$ } from '../src/db/client.js';
import { ExhaustionStore } from '../src/providers/exhaustion.js';
import { ProviderLock } from '../src/providers/lock.js';
import {
  ConfigurationError,
  NoProviderAvailable,
  ProviderRegistry,
} from '../src/providers/registry.js';
import type { AgentProvider, ProvidersConfig } from '../src/providers/types.js';

const TOUTES: Capability[] = [
  'REASONING',
  'STRUCTURED_OUTPUT',
  'TERMINAL',
  'CODE_WRITE',
  'FILE_EDIT',
  'CODE_REVIEW',
  'VISION',
  'IMAGE_GENERATION',
];

interface FauxOptions {
  capabilities?: Capability[];
  available?: boolean;
  detail?: string;
}

function faux(id: string, vendor: ProviderVendor, options: FauxOptions = {}): AgentProvider {
  return {
    id,
    vendor,
    label: id,
    capabilities: () => options.capabilities ?? TOUTES,
    health: async () => ({
      available: options.available ?? true,
      detail: options.detail ?? '',
    }),
    execute: async () => {
      throw new Error('ces tests ne font travailler personne');
    },
  };
}

let handle: Database$;
let exhaustion: ExhaustionStore;
let registry: ProviderRegistry;

beforeEach(() => {
  handle = openTestDatabase();
  exhaustion = new ExhaustionStore(handle.db);
  registry = new ProviderRegistry(exhaustion);
});

afterEach(() => {
  handle.close();
});

describe('séparation implémenteur / juge', () => {
  it('refuse deux comptes du même éditeur', () => {
    // Le piège que la comparaison par identifiant laisserait passer : deux
    // abonnements distincts, un seul modèle, donc de l'auto-évaluation.
    registry.register(faux('claude-code', 'anthropic'));
    registry.register(faux('claude-code-2', 'anthropic'));

    const config: ProvidersConfig = {
      roles: { implement: { provider: 'claude-code' }, review: { provider: 'claude-code-2' } },
    };

    expect(() => registry.validate(config)).toThrow(ConfigurationError);
    try {
      registry.validate(config);
    } catch (error) {
      const found = (error as ConfigurationError).problems.join('\n');
      expect(found).toMatch(/deux comptes, mais un seul éditeur \(anthropic\)/);
      // Les identifiants, pas les libellés : deux comptes du même adaptateur
      // portent le même libellé par défaut, et « Claude Code implémente et
      // Claude Code juge » ne dirait pas lequel changer.
      expect(found).toMatch(/« claude-code » implémente et « claude-code-2 » juge/);
    }
  });

  it('accepte deux éditeurs différents', () => {
    registry.register(faux('claude-code', 'anthropic'));
    registry.register(faux('gemini', 'google'));

    expect(() =>
      registry.validate({
        roles: { implement: { provider: 'claude-code' }, review: { provider: 'gemini' } },
      }),
    ).not.toThrow();
  });

  it('laisse renoncer explicitement, jamais par inadvertance', () => {
    registry.register(faux('claude-code', 'anthropic'));

    const roles = { implement: { provider: 'claude-code' }, review: { provider: 'claude-code' } };

    expect(() => registry.validate({ roles })).toThrow(ConfigurationError);
    expect(() =>
      registry.validate({ roles, constraints: { allow_same_vendor_for_review: true } }),
    ).not.toThrow();
  });
});

describe('openai comme agent', () => {
  it('est un fournisseur comme un autre', () => {
    // L'interdiction a ete levee : le meme compte sert au cadrage ET d'agent,
    // notamment parce que Codex est la seule ligne de commande de cette
    // machine qui sache produire une image. Le quota du cadrage devient donc
    // consommable par un run — c'est un choix assume.
    registry.register(faux('codex', 'openai'));
    registry.register(faux('gemini', 'google'));

    expect(() =>
      registry.validate({
        roles: { implement: { provider: 'codex' }, review: { provider: 'gemini' } },
      }),
    ).not.toThrow();
  });

  it('reste dans la chaine de repli', async () => {
    registry.register(faux('codex', 'openai'));
    registry.register(faux('gemini', 'google'));

    const chain = await registry.resolveChain('implement', {
      roles: { implement: { provider: 'gemini', fallback: ['codex'] } },
    });

    expect(chain.map((p) => p.id)).toEqual(['gemini', 'codex']);
  });

  it('reste soumis a la separation des editeurs', () => {
    // La levee ne touche QUE l'interdiction : un codex qui jugerait du codex
    // resterait de l'auto-evaluation.
    registry.register(faux('codex', 'openai'));
    registry.register(faux('codex-2', 'openai'));

    expect(() =>
      registry.validate({
        roles: { implement: { provider: 'codex' }, review: { provider: 'codex-2' } },
      }),
    ).toThrow(/un seul éditeur \(openai\)/);
  });
});

describe('configuration impossible', () => {
  it('rassemble tous les problèmes', () => {
    registry.register(faux('sans-terminal', 'anthropic', { capabilities: ['REASONING'] }));

    try {
      registry.validate({
        roles: { implement: { provider: 'sans-terminal' }, review: { provider: 'absent' } },
      });
      throw new Error('aurait dû échouer');
    } catch (error) {
      const problems = (error as ConfigurationError).problems;
      expect(problems.join('\n')).toMatch(/ne sait pas faire/);
      expect(problems.join('\n')).toMatch(/« absent » inconnu/);
    }
  });

  it('vérifie aussi les fournisseurs de repli', () => {
    registry.register(faux('bon', 'anthropic'));
    registry.register(faux('faible', 'google', { capabilities: ['REASONING'] }));

    expect(() =>
      registry.validate({ roles: { implement: { provider: 'bon', fallback: ['faible'] } } }),
    ).toThrow(/faible ne sait pas faire/);
  });
});

describe('chaîne de repli', () => {
  it('écarte un fournisseur hors quota sans l’appeler', async () => {
    registry.register(faux('claude-code', 'anthropic'));
    registry.register(faux('gemini', 'google'));
    exhaustion.markExhausted({ providerId: 'claude-code', vendor: 'anthropic' });

    const chain = await registry.resolveChain('implement', {
      roles: { implement: { provider: 'claude-code', fallback: ['gemini'] } },
    });

    expect(chain.map((p) => p.id)).toEqual(['gemini']);
  });

  it('écarte un fournisseur qui ne répond pas', async () => {
    registry.register(faux('mort', 'anthropic', { available: false, detail: 'commande introuvable' }));
    registry.register(faux('gemini', 'google'));

    const chain = await registry.resolveChain('implement', {
      roles: { implement: { provider: 'mort', fallback: ['gemini'] } },
    });

    expect(chain.map((p) => p.id)).toEqual(['gemini']);
  });

  it('dit qui a été écarté et pourquoi quand il ne reste personne', async () => {
    registry.register(faux('claude-code', 'anthropic'));
    registry.register(faux('gemini', 'google', { available: false, detail: 'hors ligne' }));
    exhaustion.markExhausted({ providerId: 'claude-code', vendor: 'anthropic' });

    await expect(
      registry.resolveChain('implement', {
        roles: { implement: { provider: 'claude-code', fallback: ['gemini'] } },
      }),
    ).rejects.toThrow(NoProviderAvailable);

    try {
      await registry.resolveChain('implement', {
        roles: { implement: { provider: 'claude-code', fallback: ['gemini'] } },
      });
    } catch (error) {
      expect((error as Error).message).toMatch(/quota épuisé/);
      expect((error as Error).message).toMatch(/hors ligne/);
    }
  });
});

describe('épuisement persisté', () => {
  it('survit à la fermeture de la base', () => {
    // Aucun contrôle de santé ne voit un forfait vide : l'information ne vient
    // que d'un run raté. La perdre, c'est la repayer d'un run.
    exhaustion.markExhausted({
      providerId: 'claude-code',
      vendor: 'anthropic',
      detail: 'limite de forfait atteinte',
    });

    // Une seconde instance sur la même base : c'est ce que voit un service
    // relancé.
    const relu = new ExhaustionStore(handle.db);
    expect(relu.isExhausted('claude-code')).toBe(true);
    expect(relu.read('claude-code')!.detail).toBe('limite de forfait atteinte');
  });

  it('oublie la marque une fois l’échéance passée', () => {
    // Sans cela, un fournisseur resterait écarté après le retour de son quota
    // et la file s'arrêterait pour une raison qui n'existe plus.
    exhaustion.markExhausted({
      providerId: 'claude-code',
      vendor: 'anthropic',
      resetsAt: new Date('2026-08-20T15:00:00Z'),
    });

    expect(exhaustion.isExhausted('claude-code', new Date('2026-08-20T14:59:00Z'))).toBe(true);
    expect(exhaustion.isExhausted('claude-code', new Date('2026-08-20T15:00:01Z'))).toBe(false);
    // La marque est effacée au passage, pas seulement ignorée.
    expect(exhaustion.read('claude-code')!.exhaustedAt).toBeNull();
  });

  it('retient un épuisement sans échéance jusqu’à ce qu’on l’efface', () => {
    // Le cas courant : le fournisseur dit non sans dire quand il redira oui.
    exhaustion.markExhausted({ providerId: 'claude-code', vendor: 'anthropic' });

    expect(exhaustion.isExhausted('claude-code', new Date('2027-01-01'))).toBe(true);

    exhaustion.clear('claude-code');
    expect(exhaustion.isExhausted('claude-code')).toBe(false);
  });

  it('remplace une marque au lieu d’en empiler', () => {
    exhaustion.markExhausted({ providerId: 'claude-code', vendor: 'anthropic', detail: 'premier' });
    exhaustion.markExhausted({ providerId: 'claude-code', vendor: 'anthropic', detail: 'second' });

    expect(exhaustion.read('claude-code')!.detail).toBe('second');
    expect(exhaustion.listExhausted()).toHaveLength(1);
  });

  it('énumère les fournisseurs hors quota, échéances passées exclues', () => {
    exhaustion.markExhausted({ providerId: 'claude-code', vendor: 'anthropic' });
    exhaustion.markExhausted({
      providerId: 'gemini',
      vendor: 'google',
      resetsAt: new Date('2026-08-20T15:00:00Z'),
    });

    const hors = exhaustion.listExhausted(new Date('2026-08-20T16:00:00Z'));
    expect(hors.map((row) => row.providerId)).toEqual(['claude-code']);
  });
});

describe('verrou par fournisseur', () => {
  it('met en file au lieu de rejeter', async () => {
    // Un refus renverrait le ticket en erreur pour la seule raison qu'un autre
    // travaillait. Un ticket qui attend son tour, lui, finit par partir.
    const lock = new ProviderLock();
    const trace: string[] = [];

    const travail = (nom: string, ms: number) =>
      lock.run('claude-code', nom, async () => {
        trace.push(`${nom}:début`);
        await new Promise((r) => setTimeout(r, ms));
        trace.push(`${nom}:fin`);
      });

    await Promise.all([travail('a', 20), travail('b', 1), travail('c', 1)]);

    // Aucun chevauchement, et l'ordre d'arrivée est respecté.
    expect(trace).toEqual([
      'a:début',
      'a:fin',
      'b:début',
      'b:fin',
      'c:début',
      'c:fin',
    ]);
  });

  it('laisse travailler deux comptes distincts en parallèle', async () => {
    // Le quota est par compte : `claude-code` et `claude-code-2` sont deux
    // abonnements, ils ne se gênent pas. Verrouiller par vendor les
    // sérialiserait pour rien.
    const lock = new ProviderLock();
    const trace: string[] = [];

    await Promise.all([
      lock.run('claude-code', 'a', async () => {
        trace.push('a:début');
        await new Promise((r) => setTimeout(r, 10));
        trace.push('a:fin');
      }),
      lock.run('claude-code-2', 'b', async () => {
        trace.push('b:début');
        await new Promise((r) => setTimeout(r, 10));
        trace.push('b:fin');
      }),
    ]);

    // Les deux ont commencé avant que le premier ne finisse.
    expect(trace.slice(0, 2).sort()).toEqual(['a:début', 'b:début']);
  });

  it('libère le verrou même quand le travail échoue', async () => {
    // Un échec ne doit pas condamner le fournisseur pour le reste de la session.
    const lock = new ProviderLock();

    await expect(
      lock.run('claude-code', 'raté', async () => {
        throw new Error('le run a échoué');
      }),
    ).rejects.toThrow('le run a échoué');

    expect(lock.isBusy('claude-code')).toBe(false);
    await expect(lock.run('claude-code', 'suivant', async () => 'ok')).resolves.toBe('ok');
  });

  it('dit ce qui occupe un fournisseur pendant qu’il travaille', async () => {
    const lock = new ProviderLock();

    await lock.run('claude-code', 'PP-42', async () => {
      const occupés = lock.busy();
      expect(occupés).toHaveLength(1);
      expect(occupés[0]!.provider).toBe('claude-code');
      expect(occupés[0]!.label).toBe('PP-42');
    });

    expect(lock.busy()).toHaveLength(0);
  });
});
