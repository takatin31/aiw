import type { Capability, ProviderVendor, RunRole } from '@aiw/core';
import type { ActivitySink, AgentResult, AgentTask } from './agent.js';

/**
 * Ce qu'est un fournisseur pour l'orchestrateur.
 *
 * Un fournisseur est une INSTANCE — un abonnement, un compte — pas un modèle.
 * Deux abonnements Claude donnent deux fournisseurs, `claude-code` et
 * `claude-code-2`, qui partagent un `vendor` mais ont chacun leur quota.
 *
 * Cette distinction gouverne deux règles qui ne se confondent pas :
 * - le VERROU porte sur l'identifiant, parce que le quota est par compte ;
 * - la SÉPARATION implémenteur / juge porte sur le vendor, parce que deux
 *   comptes du même éditeur servent le même modèle.
 */

export interface HealthStatus {
  available: boolean;
  /** Ce qui manque, quand ça ne va pas. Affiché tel quel. */
  detail: string;
}

export interface AgentProvider {
  readonly id: string;
  readonly vendor: ProviderVendor;
  /** Nom affiché. */
  readonly label: string;
  capabilities(): readonly Capability[];
  /**
   * Le fournisseur répond-il ?
   *
   * Ne dit RIEN du quota : `claude --version` réussit avec un forfait vide. Un
   * contrôle de santé vert n'est donc pas une promesse que le run aboutira.
   */
  health(): Promise<HealthStatus>;
  /**
   * Fait travailler l'agent.
   *
   * Le résultat n'est jamais pris pour argent comptant : ce que l'agent dit
   * avoir fait est vérifié sur le diff, et jugé par un autre que lui.
   */
  execute(task: AgentTask, sink?: ActivitySink, signal?: AbortSignal): Promise<AgentResult>;
}

/** Ce qu'un rôle exige pour être tenu. Sert à refuser une configuration impossible. */
export const REQUIRED_CAPABILITIES: Record<RunRole, readonly Capability[]> = {
  spec: ['CODE_WRITE', 'FILE_EDIT', 'TERMINAL'],
  implement: ['CODE_WRITE', 'FILE_EDIT', 'TERMINAL'],
  // Le juge lit et rend un verdict structuré ; il n'écrit pas dans le dépôt.
  review: ['CODE_REVIEW', 'STRUCTURED_OUTPUT'],
};

export interface RoleConfig {
  /** Fournisseur titulaire du rôle. */
  provider: string;
  /** Remplaçants, dans l'ordre, quand le titulaire est indisponible. */
  fallback?: string[] | undefined;
}

export interface ProvidersConfig {
  roles: { [K in RunRole]?: RoleConfig | undefined };
  constraints?:
    | {
        /**
         * Laisser un même éditeur implémenter ET juger.
         *
         * Renoncement légitime quand un seul éditeur est disponible, jamais par
         * inadvertance : c'est la garantie principale du système.
         */
        allow_same_vendor_for_review?: boolean | undefined;
      }
    | undefined;
}
