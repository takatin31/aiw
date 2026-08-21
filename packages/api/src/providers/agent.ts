import type { RunRole } from '@aiw/core';

/**
 * Ce qu'on demande à un agent, et ce qu'il rend.
 *
 * Volontairement pauvre : l'orchestrateur ne veut ni conversation, ni état, ni
 * outil particulier. Il donne un prompt, une racine de travail, et récupère un
 * texte. Tout ce qui compte vraiment — le travail a-t-il tenu ? — se mesure
 * ensuite sur le diff, pas sur ce que l'agent raconte.
 */

export interface AgentTask {
  role: RunRole;
  prompt: string;
  /** Racine de travail : TOUJOURS le worktree, jamais le dépôt principal. */
  worktreePath: string;
  systemPrompt?: string | undefined;
  model?: string | undefined;
  /** Plafond d'allers-retours. Un agent qui tourne en rond finit par s'arrêter. */
  maxTurns?: number | undefined;
  timeoutMs?: number | undefined;
  /**
   * L'agent a-t-il le droit d'écrire ?
   *
   * Faux pour le juge : sa réponse est un verdict, pas une correction. Un juge
   * qui répare ce qu'il devait évaluer rendrait son propre verdict vide de
   * sens.
   */
  allowWrite: boolean;
}

export interface AgentUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  /**
   * Ce que le travail aurait coûté au tarif API.
   *
   * Sur un forfait, ce n'est PAS une dépense : le coût marginal d'un run y est
   * nul. Conservé pour comparer des fournisseurs entre eux, jamais additionné
   * à un budget — l'afficher en euros serait mensonger.
   */
  apiEquivalentUsd: number | null;
}

export interface AgentResult {
  ok: boolean;
  /** Réponse finale, telle quelle. */
  text: string;
  usage: AgentUsage;
  sessionId: string | null;
  error: string | null;
  /**
   * Le fournisseur a refusé faute de quota.
   *
   * Cette information ne s'obtient qu'ici : aucun contrôle de santé préalable
   * ne voit un forfait vide. C'est ce run raté, et lui seul, qui la révèle.
   */
  exhausted: boolean;
  /** Quand le quota revient, si le fournisseur le dit. */
  resetsAt: Date | null;
  durationMs: number;
}

/** Activité relayée vers le flux temps réel de l'interface. */
export interface AgentActivity {
  kind: 'output' | 'tool' | 'error';
  text: string;
}

export type ActivitySink = (activity: AgentActivity) => void;
