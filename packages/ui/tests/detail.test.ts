import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { TicketSnapshot } from '@aiw/core';
import Detail from '../src/composants/Detail.vue';
import Tickets from '../src/composants/Tickets.vue';

/**
 * Ce que le détail d'un ticket doit rendre visible.
 *
 * C'est le seul endroit où l'on vient lire un motif d'arrêt en entier, et le
 * seul d'où partent les actions. Ce qu'il cache est aussi important que ce
 * qu'il montre.
 */

function detail(extra: Partial<TicketSnapshot> = {}): TicketSnapshot {
  return {
    ticket: {
      reference: 'PP-1',
      title: 'Vider le panier',
      phase: 'needs_human',
      kind: 'code',
      priority: 100,
      holdReason: null,
      dependsOn: [],
      updatedAt: new Date().toISOString(),
    },
    runs: [],
    gates: [],
    artifacts: [],
    verdict: null,
    comments: [],
    ...extra,
  };
}

describe('détail d’un ticket', () => {
  it('affiche le motif d’arrêt EN ENTIER', () => {
    // La liste n'en montre que la première ligne : c'est ici qu'on vient lire
    // le reste, et le tronquer une seconde fois le rendrait introuvable.
    const motif =
      'Aucun critère d’acceptation : rien ne permettrait de vérifier le travail.\n\n' +
      'Ajoute-les au ticket, puis remets-le en « ready ».';

    const ecran = mount(Detail, {
      props: { detail: detail({ ticket: { ...detail().ticket, holdReason: motif } }) },
    });

    expect(ecran.text()).toMatch(/rien ne permettrait de vérifier/);
    expect(ecran.text()).toMatch(/remets-le en « ready »/);
  });

  it('interdit de relancer un ticket qui travaille déjà', () => {
    // Deux agents sur le même espace de travail se marcheraient dessus. Le
    // serveur refuserait de toute façon ; le bouton ne doit pas inviter.
    const ecran = mount(Detail, {
      props: { detail: detail({ ticket: { ...detail().ticket, phase: 'implement' } }) },
    });

    const lancer = ecran.findAll('button').find((b) => b.text().includes('Mettre en file'));
    expect(lancer?.attributes('disabled')).toBeDefined();
  });

  it('autorise la relance depuis une phase arrêtée', () => {
    const ecran = mount(Detail, { props: { detail: detail() } });

    const lancer = ecran.findAll('button').find((b) => b.text().includes('Mettre en file'));
    expect(lancer?.attributes('disabled')).toBeUndefined();
  });

  it('montre la succession des agents, ratés compris', () => {
    // C'est ici qu'on lit qu'il a fallu trois essais.
    const ecran = mount(Detail, {
      props: {
        detail: detail({
          runs: [
            { role: 'spec', provider: 'claude-perso', ok: true, durationMs: 12_000, startedAt: '' },
            { role: 'implement', provider: 'claude-perso', ok: false, durationMs: 30_000, startedAt: '' },
            { role: 'implement', provider: 'claude-perso', ok: true, durationMs: 45_000, startedAt: '' },
            { role: 'review', provider: 'agy-juge', ok: true, durationMs: 19_000, startedAt: '' },
          ],
        }),
      },
    });

    expect(ecran.findAll('.runs li')).toHaveLength(4);
    expect(ecran.text()).toMatch(/agy-juge/);
  });

  it('met le verdict et sa raison en évidence', () => {
    // C'est la seule garantie de la chaîne qui repose sur un jugement : elle
    // doit se lire sans effort, parce que c'est là qu'un humain rattrape.
    const ecran = mount(Detail, {
      props: {
        detail: detail({
          verdict: {
            verdict: 'rejected',
            reason: 'Le total ne repasse pas à zéro.',
            unmetCriteria: [2, 3],
          },
        }),
      },
    });

    expect(ecran.text()).toMatch(/rejeté/);
    expect(ecran.text()).toMatch(/Le total ne repasse pas à zéro/);
    expect(ecran.text()).toMatch(/Critères non tenus : 2, 3/);
  });

  it('transforme les options d’une décision en boutons', () => {
    // Répondre doit coûter un clic : l'option conseillée est mise en avant.
    const ecran = mount(Detail, {
      props: {
        detail: detail({
          comments: [
            {
              id: 'c1',
              type: 'decision_request',
              author: 'agent',
              authorLabel: 'claude-perso',
              body: 'Cache en mémoire ou en base ?',
              options: [
                { title: 'En mémoire', description: 'simple' },
                { title: 'En base', description: 'durable' },
              ],
              recommended: 'En base',
              resolvedAt: null,
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      },
    });

    const options = ecran.findAll('.options button');
    expect(options).toHaveLength(2);
    expect(options.find((b) => b.text().includes('En base'))?.classes()).toContain('primaire');
    expect(ecran.text()).toMatch(/conseillé/);
  });

  it('ne propose plus de répondre à une décision tranchée', () => {
    const ecran = mount(Detail, {
      props: {
        detail: detail({
          comments: [
            {
              id: 'c1',
              type: 'decision_request',
              author: 'agent',
              authorLabel: 'claude-perso',
              body: 'Une question',
              options: [{ title: 'Oui', description: '' }],
              recommended: null,
              resolvedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      },
    });

    expect(ecran.findAll('.options button')).toHaveLength(0);
    expect(ecran.text()).toMatch(/décision tranchée/);
  });

  it('exige un motif pour mettre de côté', () => {
    // Un ticket retenu sans raison visible est inutilisable.
    const ecran = mount(Detail, { props: { detail: detail() } });

    const bouton = ecran.findAll('button').find((b) => b.text() === 'Mettre de côté');
    expect(bouton?.attributes('disabled')).toBeDefined();
  });
});

describe('tickets par phase', () => {
  const ticket = (reference: string, extra: Record<string, unknown> = {}) => ({
    reference,
    title: `Ticket ${reference}`,
    phase: 'spec' as const,
    kind: 'code' as const,
    priority: 100,
    holdReason: null,
    dependsOn: [] as string[],
    updatedAt: '',
    ...extra,
  });

  it('nomme les dépendances qui retiennent un ticket', () => {
    // Un ticket en file qui ne part pas a presque toujours une dépendance non
    // tenue : le dire ici évite d'aller fouiller l'ordonnanceur.
    const ecran = mount(Tickets, {
      props: {
        tickets: [
          ticket('PP-1', { phase: 'spec' }),
          ticket('PP-2', { phase: 'ready', dependsOn: ['PP-1'] }),
        ],
        choisi: null,
      },
    });

    expect(ecran.text()).toMatch(/attend PP-1/);
  });

  it('ne signale rien quand la dépendance est terminée', () => {
    const ecran = mount(Tickets, {
      props: {
        tickets: [
          ticket('PP-1', { phase: 'done' }),
          ticket('PP-2', { phase: 'ready', dependsOn: ['PP-1'] }),
        ],
        choisi: null,
      },
    });

    expect(ecran.text()).not.toMatch(/attend PP-1/);
  });

  it('range ce qui travaille avant ce qui est classé', () => {
    // On lit l'écran comme on lit la chaîne.
    const ecran = mount(Tickets, {
      props: {
        tickets: [
          ticket('PP-9', { phase: 'done' }),
          ticket('PP-1', { phase: 'implement' }),
        ],
        choisi: null,
      },
    });

    const texte = ecran.text();
    expect(texte.indexOf('PP-1')).toBeLessThan(texte.indexOf('PP-9'));
  });
});
