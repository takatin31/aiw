import { AGENT_FORBIDDEN_VENDORS, RUN_ROLES, type RunRole } from '@aiw/core';
import type { ExhaustionStore } from './exhaustion.js';
import {
  REQUIRED_CAPABILITIES,
  type AgentProvider,
  type ProvidersConfig,
  type RoleConfig,
} from './types.js';

/**
 * Qui peut tenir quel rôle, et qui est disponible pour le tenir.
 *
 * Rendre tout paramétrable rend tout mal-paramétrable : une association
 * impossible doit échouer au démarrage, avec un message qui dit quoi corriger,
 * et non produire un run raté trois heures plus tard.
 */

export class ConfigurationError extends Error {
  constructor(readonly problems: string[]) {
    super(
      `Configuration des fournisseurs invalide :\n${problems.map((p) => `  · ${p}`).join('\n')}`,
    );
    this.name = 'ConfigurationError';
  }
}

export class NoProviderAvailable extends Error {
  constructor(
    readonly role: RunRole,
    readonly rejected: string[],
  ) {
    super(
      `Aucun fournisseur disponible pour le rôle « ${role} ». ` +
        `Écartés : ${rejected.join(', ') || 'aucun'}`,
    );
    this.name = 'NoProviderAvailable';
  }
}

export class ProviderRegistry {
  private readonly providers = new Map<string, AgentProvider>();

  constructor(private readonly exhaustion: ExhaustionStore) {}

  register(provider: AgentProvider): this {
    this.providers.set(provider.id, provider);
    return this;
  }

  get(id: string): AgentProvider | undefined {
    return this.providers.get(id);
  }

  list(): AgentProvider[] {
    return [...this.providers.values()];
  }

  /** Tous les fournisseurs déclarés pour un rôle, titulaire en tête. */
  private declaredFor(config: RoleConfig): string[] {
    return [config.provider, ...(config.fallback ?? [])];
  }

  /**
   * Vérifie la configuration entière, et rend TOUS les problèmes.
   *
   * @throws ConfigurationError
   */
  validate(config: ProvidersConfig): void {
    const problems: string[] = [];

    for (const [role, roleConfig] of Object.entries(config.roles)) {
      if (!roleConfig) continue;

      if (!(RUN_ROLES as readonly string[]).includes(role)) {
        problems.push(`rôle inconnu : « ${role} »`);
        continue;
      }

      const required = REQUIRED_CAPABILITIES[role as RunRole];

      for (const id of this.declaredFor(roleConfig)) {
        const provider = this.providers.get(id);

        if (!provider) {
          problems.push(`rôle « ${role} » : fournisseur « ${id} » inconnu`);
          continue;
        }

        // Le quota du cadrage ne se rattrape pas : sans cadrage, il n'y a pas
        // de ticket à exécuter. Aucune option ne lève cette interdiction.
        if (AGENT_FORBIDDEN_VENDORS.includes(provider.vendor)) {
          problems.push(
            `rôle « ${role} » : ${provider.label} (${provider.vendor}) ne peut pas être un agent. ` +
              'Son quota est réservé au cadrage, qui se fait hors de l’outil.',
          );
          continue;
        }

        const available = new Set(provider.capabilities());
        const missing = required.filter((capability) => !available.has(capability));

        if (missing.length > 0) {
          problems.push(
            `rôle « ${role} » : ${provider.label} ne sait pas faire ${missing.join(', ')}`,
          );
        }
      }
    }

    problems.push(...this.checkReviewIndependence(config));

    if (problems.length > 0) throw new ConfigurationError(problems);
  }

  /**
   * La garantie principale du système : le juge n'est pas l'auteur.
   *
   * Comparée sur le VENDOR et non sur l'identifiant. Opposer `claude-code` à
   * `claude-code-2` passerait le contrôle alors que c'est le même modèle qui
   * relit sa propre production — et un agent qui se relit valide à peu près
   * tout.
   */
  private checkReviewIndependence(config: ProvidersConfig): string[] {
    if (config.constraints?.allow_same_vendor_for_review) return [];

    const implement = this.providers.get(config.roles.implement?.provider ?? '');
    const review = this.providers.get(config.roles.review?.provider ?? '');

    if (!implement || !review || implement.vendor !== review.vendor) return [];

    const même = implement.id === review.id;

    // L'IDENTIFIANT, pas le libellé : deux comptes du même adaptateur portent
    // le même libellé par défaut, et « Claude Code implémente et Claude Code
    // juge » ne dirait pas lequel changer.
    return [
      `« ${implement.id} » implémente et « ${review.id} » juge : ` +
        (même ? 'le même fournisseur.' : `deux comptes, mais un seul éditeur (${implement.vendor}).`) +
        ' Un agent qui relit sa propre production valide à peu près tout. ' +
        "Autorise explicitement un même éditeur pour la relecture si c'est un choix assumé.",
    ];
  }

  /**
   * Fournisseurs éligibles pour un rôle, dans l'ordre de préférence.
   *
   * Rendre la chaîne entière plutôt qu'un seul fournisseur permet de basculer
   * en cours de route, quand un quota se révèle épuisé — ce qu'aucun contrôle
   * de santé préalable ne peut anticiper.
   *
   * @throws NoProviderAvailable
   */
  async resolveChain(role: RunRole, config: ProvidersConfig): Promise<AgentProvider[]> {
    const roleConfig = config.roles[role];
    if (!roleConfig) throw new NoProviderAvailable(role, ['aucun fournisseur configuré']);

    const chain: AgentProvider[] = [];
    const rejected: string[] = [];

    for (const id of this.declaredFor(roleConfig)) {
      const provider = this.providers.get(id);
      if (!provider) {
        rejected.push(`${id} (inconnu)`);
        continue;
      }

      if (AGENT_FORBIDDEN_VENDORS.includes(provider.vendor)) {
        rejected.push(`${provider.label} (réservé au cadrage)`);
        continue;
      }

      // Avant l'appel réseau : l'épuisement est connu, inutile de le vérifier.
      if (this.exhaustion.isExhausted(provider.id)) {
        rejected.push(`${provider.label} (quota épuisé)`);
        continue;
      }

      const health = await provider.health();
      if (health.available) chain.push(provider);
      else rejected.push(`${provider.label} (${health.detail})`);
    }

    if (chain.length === 0) throw new NoProviderAvailable(role, rejected);

    return chain;
  }

  /** Premier fournisseur éligible pour un rôle. */
  async resolve(role: RunRole, config: ProvidersConfig): Promise<AgentProvider> {
    const [first] = await this.resolveChain(role, config);
    return first!;
  }
}
