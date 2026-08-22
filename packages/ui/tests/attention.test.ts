import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { AttentionItem } from '@aiw/core';
import Attention from '../src/composants/Attention.vue';

/**
 * Ce que la liste « à toi de jouer » doit afficher.
 *
 * On ne vérifie pas à quoi elle ressemble, mais ce qu'elle dit : l'ordre du
 * serveur est respecté, un motif d'inactivité ne disparaît jamais, et un
 * quota épuisé reste lisible bien qu'il n'appartienne à aucun ticket.
 */

function item(extra: Partial<AttentionItem> = {}): AttentionItem {
  return {
    ticketReference: 'PP-1',
    ticketTitle: 'Vider le panier',
    kind: 'blocked',
    summary: 'Aucun critère d’acceptation.',
    ...extra,
  };
}

describe('liste d’attention', () => {
  it('respecte l’ordre du serveur, sans le retrier', () => {
    // Le tri est décidé une fois côté serveur. Deux écrans qui classeraient
    // différemment la même urgence finiraient par se contredire.
    const ecran = mount(Attention, {
      props: {
        items: [
          item({ ticketReference: 'PP-9', kind: 'decision', summary: 'Cache ou base ?' }),
          item({ ticketReference: 'PP-1', kind: 'blocked' }),
          item({ ticketReference: 'PP-4', kind: 'asset_review', summary: 'Image à juger' }),
        ],
        idleReason: null,
      },
    });

    const references = ecran.findAll('.attente').map((n) => n.text());
    expect(references[0]).toMatch(/PP-9/);
    expect(references[1]).toMatch(/PP-1/);
    expect(references[2]).toMatch(/PP-4/);
  });

  it('n’efface jamais le motif d’inactivité, même la liste vide', () => {
    // Une file arrêtée sans explication ressemble à « il ne se passe rien »,
    // et c'est le problème le plus difficile à diagnostiquer.
    const ecran = mount(Attention, {
      props: { items: [], idleReason: 'Aucun ticket en « ready ».' },
    });

    expect(ecran.text()).toMatch(/Rien ne t'attend/);
    expect(ecran.text()).toMatch(/Aucun ticket en « ready »/);
  });

  it('affiche un quota épuisé bien qu’il n’ait pas de ticket', () => {
    // Il arrête toute la file : le cacher faute de référence serait absurde.
    const ecran = mount(Attention, {
      props: {
        items: [
          item({
            ticketReference: '',
            ticketTitle: 'claude-perso',
            kind: 'provider_exhausted',
            summary: 'limite de forfait atteinte',
          }),
        ],
        idleReason: null,
      },
    });

    expect(ecran.text()).toMatch(/claude-perso/);
    expect(ecran.text()).toMatch(/limite de forfait atteinte/);
    // Rien à ouvrir : il n'y a pas de ticket derrière.
    expect(ecran.findAll('button.attente')).toHaveLength(0);
  });

  it('ouvre le ticket qu’on lui désigne', () => {
    const ecran = mount(Attention, {
      props: { items: [item({ ticketReference: 'PP-7' })], idleReason: null },
    });

    void ecran.find('button.attente').trigger('click');
    expect(ecran.emitted('ouvrir')?.[0]).toEqual(['PP-7']);
  });

  it('montre le motif, jamais la seule phase', () => {
    // « needs_human » ne dit pas quoi faire.
    const ecran = mount(Attention, {
      props: {
        items: [item({ summary: 'Ajoute des critères, puis remets-le en « ready ».' })],
        idleReason: null,
      },
    });

    expect(ecran.text()).toMatch(/Ajoute des critères/);
  });
});
