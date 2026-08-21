import type { Capability, ProviderVendor } from '@aiw/core';

/**
 * Les adaptateurs que l'outil sait piloter.
 *
 * Un ADAPTATEUR est un type d'agent — la commande, l'éditeur, ce qu'il sait
 * faire. Une INSTANCE est un compte qui l'utilise. Deux abonnements Claude
 * donnent deux instances et un seul adaptateur.
 *
 * Ce catalogue vit dans le CODE et n'est pas éditable. Laisser déclarer les
 * capacités depuis l'interface reviendrait à valider une affirmation de
 * l'utilisateur contre elle-même : il suffirait d'annoncer que le juge sait
 * relire pour que le contrôle passe, quel que soit l'outil derrière.
 */

export interface AdapterDefinition {
  id: string;
  /** Éditeur servi par défaut. Voir `vendorOfModel` quand l'outil en sert plusieurs. */
  vendor: ProviderVendor;
  label: string;
  /** Exécutable attendu dans le PATH. */
  command: string;
  capabilities: readonly Capability[];
  /**
   * L'éditeur réel derrière un modèle donné.
   *
   * Certains outils servent les modèles de PLUSIEURS éditeurs : Antigravity
   * donne accès à Gemini, mais aussi à Claude et à GPT. Or l'indépendance du
   * juge se mesure sur le modèle qui raisonne, pas sur la commande qui le
   * lance. Sans cela, « Antigravity avec Claude Opus » jugerait le travail de
   * Claude Code en passant pour indépendant — exactement l'auto-évaluation que
   * toute la chaîne existe pour empêcher.
   */
  vendorOfModel?: (model: string | undefined) => ProviderVendor;
}

/**
 * Ce qu'un agent de code en terminal sait faire.
 *
 * Déclaré d'après ce que ces outils annoncent, pas mesuré. Une capacité de trop
 * ici laisserait passer une configuration qui échouerait au premier run — c'est
 * le genre d'erreur qui se corrige quand un rôle se révèle intenable, pas
 * avant.
 */
const AGENT_DE_CODE: readonly Capability[] = [
  'REASONING',
  'STRUCTURED_OUTPUT',
  'TERMINAL',
  'CODE_WRITE',
  'FILE_EDIT',
  'CODE_REVIEW',
];

export const ADAPTERS: readonly AdapterDefinition[] = [
  {
    id: 'claude-code',
    vendor: 'anthropic',
    label: 'Claude Code',
    command: 'claude',
    capabilities: AGENT_DE_CODE,
  },
  {
    id: 'gemini-cli',
    vendor: 'google',
    label: 'Gemini CLI',
    command: 'gemini',
    capabilities: [...AGENT_DE_CODE, 'VISION'],
  },
  {
    id: 'antigravity',
    vendor: 'google',
    label: 'Antigravity',
    command: 'agy',
    // `--json-schema` impose la forme de la réponse : un verdict de juge
    // arrive exploitable, sans interprétation de prose.
    capabilities: [...AGENT_DE_CODE, 'VISION'],
    vendorOfModel: antigravityVendor,
  },
  {
    // Présent pour être RECONNU et refusé : son quota est réservé au cadrage.
    // L'absence d'entrée aurait produit « adaptateur inconnu », un message qui
    // n'explique rien à qui essaie de brancher son compte ChatGPT.
    id: 'codex-cli',
    vendor: 'openai',
    label: 'Codex CLI',
    command: 'codex',
    capabilities: AGENT_DE_CODE,
  },
];

/** L'éditeur derrière un identifiant de modèle Antigravity. */
export function antigravityVendor(model: string | undefined): ProviderVendor {
  if (!model) return 'google';
  if (model.startsWith('claude')) return 'anthropic';
  if (model.startsWith('gpt')) return 'openai';
  return 'google';
}

export function findAdapter(id: string): AdapterDefinition | undefined {
  return ADAPTERS.find((adapter) => adapter.id === id);
}

export function adapterIds(): string[] {
  return ADAPTERS.map((adapter) => adapter.id);
}
