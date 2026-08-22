import type { DomainEvent, ProjectSnapshot, TicketSnapshot } from '@aiw/core';

/**
 * Le seul endroit qui parle au serveur.
 *
 * Les types viennent de `@aiw/core` : l'interface n'en redéclare aucun. Une
 * copie locale finirait par diverger sans que rien ne le signale, et c'est
 * exactement ce que le paquet partagé existe pour empêcher.
 */

export interface Projet {
  nom: string;
  depot: string;
  commandes: Record<string, string>;
  cheminsProteges: string[];
  perimetres: Record<string, { allow?: string[]; deny?: string[] }>;
}

export interface Fournisseur {
  id: string;
  vendor: string;
  label: string;
  epuise: boolean;
}

export interface EtatAgents {
  fournisseurs: Fournisseur[];
  roles: Record<string, { provider: string; fallback?: string[] } | undefined>;
  jugeIndependant: boolean;
  memeEditeurAutorise: boolean;
}

/**
 * Un refus du serveur, avec sa raison.
 *
 * Le serveur répond 409 quand l'action était légitime mais impossible — un
 * ticket qui travaille déjà, un motif vide. Ce n'est pas une panne : le
 * message doit s'afficher tel quel, sans « une erreur est survenue ».
 */
export class ErreurApi extends Error {
  constructor(
    readonly statut: number,
    message: string,
  ) {
    super(message);
    this.name = 'ErreurApi';
  }
}

async function lire<T>(url: string, options?: RequestInit): Promise<T> {
  const reponse = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });

  if (!reponse.ok) {
    const corps = (await reponse.json().catch(() => ({}))) as { erreur?: string };
    throw new ErreurApi(reponse.status, corps.erreur ?? `Le serveur a répondu ${reponse.status}.`);
  }

  return (await reponse.json()) as T;
}

export const api = {
  projet: () => lire<Projet>('/api/projet'),
  snapshot: () => lire<ProjectSnapshot>('/api/snapshot'),
  ticket: (reference: string) => lire<TicketSnapshot>(`/api/tickets/${encodeURIComponent(reference)}`),
  agents: () => lire<EtatAgents>('/api/agents'),

  lancer: (reference: string) =>
    lire<{ message: string }>(`/api/tickets/${encodeURIComponent(reference)}/lancer`, {
      method: 'POST',
    }),

  mettreDeCote: (reference: string, motif: string) =>
    lire<{ message: string }>(`/api/tickets/${encodeURIComponent(reference)}/de-cote`, {
      method: 'POST',
      body: JSON.stringify({ motif }),
    }),

  arreter: (reference: string) =>
    lire<{ message: string }>(`/api/tickets/${encodeURIComponent(reference)}/arreter`, {
      method: 'POST',
    }),

  commenter: (reference: string, texte: string) =>
    lire<{ message: string }>(`/api/tickets/${encodeURIComponent(reference)}/commentaires`, {
      method: 'POST',
      body: JSON.stringify({ texte }),
    }),

  repondre: (commentId: string, reponse: string) =>
    lire<{ message: string }>(`/api/decisions/${encodeURIComponent(commentId)}/reponse`, {
      method: 'POST',
      body: JSON.stringify({ reponse }),
    }),
};

/**
 * Le flux d'événements.
 *
 * Un événement dit ce qui a changé ; c'est à l'appelant de redemander un
 * snapshot. On ne reconstruit pas l'état à partir des événements : deux
 * sources de vérité divergeraient au premier écart.
 */
export function ecouterFlux(surEvenement: (event: DomainEvent) => void): () => void {
  const source = new EventSource('/api/flux');

  const types: DomainEvent['type'][] = [
    'ticket.phase_changed',
    'ticket.activity',
    'run.started',
    'run.finished',
    'attention.changed',
    'provider.exhausted',
    'artifact.created',
  ];

  for (const type of types) {
    source.addEventListener(type, (message) => {
      try {
        surEvenement(JSON.parse((message as MessageEvent<string>).data) as DomainEvent);
      } catch {
        // Un événement illisible ne doit pas casser le flux : on l'ignore.
      }
    });
  }

  return () => source.close();
}
