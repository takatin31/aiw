/**
 * Un seul agent en vol par fournisseur.
 *
 * La contrainte n'est pas le nombre de tickets mais le quota de chaque compte :
 * deux runs sur le même abonnement le vident deux fois plus vite et se gênent,
 * alors qu'un run sur `claude-code` et un sur `claude-code-2` — deux
 * abonnements distincts — ne se gênent pas du tout. Le verrou porte donc sur
 * l'IDENTIFIANT d'instance, pas sur le vendor ni sur le ticket.
 *
 * Les demandes sont mises en FILE, jamais rejetées : un ticket qui attend son
 * tour finit par partir, là où un refus l'aurait renvoyé en erreur pour la
 * seule raison qu'un autre travaillait.
 */

type Release = () => void;

export interface Holder {
  provider: string;
  /** Ce qui occupe le fournisseur, pour l'afficher. */
  label: string;
  since: Date;
}

export class ProviderLock {
  /** Dernier maillon de la file d'attente de chaque fournisseur. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, Holder>();

  /** Ce qui travaille en ce moment, et depuis quand. */
  busy(): Holder[] {
    return [...this.holders.values()];
  }

  isBusy(providerId: string): boolean {
    return this.holders.has(providerId);
  }

  /** Nombre de demandes en attente derrière le fournisseur, celle en cours exclue. */
  private acquire(providerId: string, label: string): Promise<Release> {
    // On s'enchaîne à la promesse du précédent : l'ordre d'arrivée est respecté,
    // sans scrutation ni attente active.
    const previous = this.queues.get(providerId) ?? Promise.resolve();

    let release!: Release;
    const mine = new Promise<void>((resolve) => {
      release = () => {
        if (this.holders.get(providerId)?.label === label) this.holders.delete(providerId);
        resolve();
      };
    });

    this.queues.set(
      providerId,
      previous.then(() => mine),
    );

    return previous.then(() => {
      this.holders.set(providerId, { provider: providerId, label, since: new Date() });
      return release;
    });
  }

  /** Exécute `work` en garantissant qu'aucun autre appel au même fournisseur ne tourne. */
  async run<T>(providerId: string, label: string, work: () => Promise<T>): Promise<T> {
    const release = await this.acquire(providerId, label);

    try {
      return await work();
    } finally {
      // Le verrou tombe quoi qu'il arrive : un échec ne doit pas condamner le
      // fournisseur pour le reste de la session.
      release();
    }
  }

  /**
   * Purge l'état. À n'appeler qu'au démarrage, quand plus rien ne tourne
   * réellement : le verrou vit en mémoire, un processus qui redémarre repart
   * d'une ardoise vide de toute façon.
   */
  reset(): void {
    this.queues.clear();
    this.holders.clear();
  }
}
