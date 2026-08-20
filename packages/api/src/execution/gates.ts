import type { GateKind } from '@aiw/core';
import picomatch from 'picomatch';
import { runCommand } from './command.js';
import { changedFiles } from './git.js';

/**
 * Les contrôles mécaniques. Jamais confiés à un agent.
 *
 * Deux natures, et la distinction porte tout le reste :
 *
 * - les contrôles par COMMANDE (tests, typage, build, lint) demandent au projet
 *   lui-même si le travail tient ;
 * - les contrôles de PÉRIMÈTRE (chemins protégés, portée d'écriture) regardent
 *   le DIFF. On ne demande jamais à l'agent ce qu'il a modifié : la question
 *   n'aurait de sens que si on faisait confiance à la réponse, et c'est
 *   exactement ce qu'on refuse de faire.
 */

export interface GateResult {
  kind: GateKind;
  passed: boolean;
  /** Ce qui s'est passé, lisible tel quel dans l'interface. */
  detail: string;
  exitCode?: number | null;
  output?: string;
  /** Non exécuté : aucune commande configurée, ou aucun motif à vérifier. */
  skipped: boolean;
  /**
   * Un échec qui ne se corrige pas tout seul.
   *
   * Toucher un fichier protégé n'est pas un bug à réparer, c'est une tentative
   * de contourner la règle. Relancer l'agent avec « corrige ça » lui
   * demanderait de mieux s'y prendre la prochaine fois.
   */
  fatal: boolean;
}

export const GATE_LABELS: Record<GateKind, string> = {
  tests: 'tests',
  typecheck: 'typage',
  build: 'build',
  lint: 'lint',
  protected_paths: 'fichiers protégés',
  write_scope: 'périmètre d’écriture',
};

export type CommandGateKind = Extract<GateKind, 'tests' | 'typecheck' | 'build' | 'lint'>;

export const COMMAND_GATES: readonly CommandGateKind[] = ['tests', 'typecheck', 'build', 'lint'];

export interface CommandGateOptions {
  kind: CommandGateKind;
  command: string | undefined;
  cwd: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  onLine?: ((line: string) => void) | undefined;
}

/**
 * Un contrôle par commande.
 *
 * Une commande absente SAUTE le contrôle au lieu de le faire échouer : tous les
 * projets n'ont pas de build. En revanche, tout contrôle configuré est
 * bloquant — un contrôle qu'on peut ignorer n'est pas un contrôle.
 */
export async function runCommandGate(options: CommandGateOptions): Promise<GateResult> {
  const { kind, command } = options;

  if (!command) {
    return {
      kind,
      passed: true,
      skipped: true,
      fatal: false,
      detail: `aucune commande configurée pour ${GATE_LABELS[kind]}`,
    };
  }

  const result = await runCommand({
    command,
    cwd: options.cwd,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onLine ? { onLine: options.onLine } : {}),
  });

  const passed = result.exitCode === 0 && !result.timedOut;

  // Un dépassement de délai est signalé pour ce qu'il est : « les tests ont
  // échoué » enverrait chercher un bug là où il n'y a qu'une commande trop
  // longue, ou partie en boucle.
  const detail = result.timedOut
    ? `${GATE_LABELS[kind]} : délai dépassé (${Math.round(result.durationMs / 1000)} s)`
    : passed
      ? `${GATE_LABELS[kind]} : ${command} — ok`
      : `${GATE_LABELS[kind]} : ${command} — code ${result.exitCode}`;

  return {
    kind,
    passed,
    skipped: false,
    fatal: false,
    detail,
    exitCode: result.exitCode,
    output: [result.stdout, result.stderr].filter(Boolean).join('\n'),
  };
}

/** Compare des chemins à des motifs, en barres obliques et sans surprise. */
function matcher(patterns: string[]): (path: string) => boolean {
  const match = picomatch(patterns, { dot: true });
  return (path: string) => match(path.replaceAll('\\', '/'));
}

export interface ProtectedPathsOptions {
  worktreePath: string;
  /**
   * Point de comparaison. Après la phase spec, et non le départ du ticket :
   * c'est spec qui écrit les tests, l'implémentation qui n'a plus le droit d'y
   * toucher. Comparer au départ ferait échouer spec sur son propre travail.
   */
  baseline: string;
  patterns: string[];
}

/**
 * Les fichiers figés ont-ils bougé ?
 *
 * Sans ce contrôle, la façon la plus simple de faire passer les tests est de
 * les réécrire. Le résultat serait vert, la promesse vide.
 */
export async function checkProtectedPaths(options: ProtectedPathsOptions): Promise<GateResult> {
  const { patterns } = options;

  if (patterns.length === 0) {
    return {
      kind: 'protected_paths',
      passed: true,
      skipped: true,
      fatal: false,
      detail: 'aucun chemin protégé déclaré',
    };
  }

  const touchés = await changedFiles(options.worktreePath, options.baseline);
  const estProtégé = matcher(patterns);
  const fautifs = touchés.filter(estProtégé);

  if (fautifs.length === 0) {
    return {
      kind: 'protected_paths',
      passed: true,
      skipped: false,
      fatal: false,
      detail: `aucun fichier protégé modifié (${patterns.length} motifs surveillés)`,
    };
  }

  return {
    kind: 'protected_paths',
    passed: false,
    skipped: false,
    // Pas une erreur à corriger : une règle contournée. Renvoyer l'agent
    // « corriger » reviendrait à lui demander de mieux s'y prendre.
    fatal: true,
    detail: `fichiers protégés modifiés : ${fautifs.join(', ')}`,
    output: fautifs.join('\n'),
  };
}

export interface WriteScope {
  allow?: string[] | undefined;
  deny?: string[] | undefined;
}

export interface WriteScopeOptions {
  worktreePath: string;
  baseline: string;
  scope: WriteScope | undefined;
}

/**
 * Le travail est-il resté dans son périmètre ?
 *
 * `allow` vide signifie « pas de restriction » et non « rien n'est permis » :
 * l'inverse ferait échouer tout ticket dès qu'on oublie de configurer le
 * périmètre, ce qui pousserait à désactiver le contrôle plutôt qu'à le régler.
 */
export async function checkWriteScope(options: WriteScopeOptions): Promise<GateResult> {
  const allow = options.scope?.allow ?? [];
  const deny = options.scope?.deny ?? [];

  if (allow.length === 0 && deny.length === 0) {
    return {
      kind: 'write_scope',
      passed: true,
      skipped: true,
      fatal: false,
      detail: 'aucun périmètre d’écriture déclaré',
    };
  }

  const touchés = await changedFiles(options.worktreePath, options.baseline);
  const autorisé = allow.length > 0 ? matcher(allow) : () => true;
  const interdit = deny.length > 0 ? matcher(deny) : () => false;

  const horsPérimètre = touchés.filter((chemin) => !autorisé(chemin) || interdit(chemin));

  if (horsPérimètre.length === 0) {
    return {
      kind: 'write_scope',
      passed: true,
      skipped: false,
      fatal: false,
      detail: `${touchés.length} fichier(s) touché(s), tous dans le périmètre`,
    };
  }

  return {
    kind: 'write_scope',
    passed: false,
    skipped: false,
    fatal: true,
    detail: `hors périmètre : ${horsPérimètre.join(', ')}`,
    output: horsPérimètre.join('\n'),
  };
}

export interface RunGatesOptions {
  worktreePath: string;
  /** Point de comparaison des contrôles de périmètre. */
  baseline: string;
  commands: Partial<Record<CommandGateKind, string>>;
  protectedPaths: string[];
  writeScope?: WriteScope | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  onLine?: ((line: string) => void) | undefined;
}

/**
 * Tous les contrôles, périmètre d'abord.
 *
 * L'ordre n'est pas cosmétique : les contrôles de périmètre coûtent une lecture
 * de diff, les tests peuvent coûter des minutes. Découvrir après coup qu'un
 * agent a réécrit les tests protégés — et que le vert obtenu ne voulait rien
 * dire — serait du temps perdu deux fois.
 */
export async function runGates(options: RunGatesOptions): Promise<GateResult[]> {
  const results: GateResult[] = [];

  results.push(
    await checkProtectedPaths({
      worktreePath: options.worktreePath,
      baseline: options.baseline,
      patterns: options.protectedPaths,
    }),
  );

  results.push(
    await checkWriteScope({
      worktreePath: options.worktreePath,
      baseline: options.baseline,
      scope: options.writeScope,
    }),
  );

  // Un périmètre violé rend le reste sans objet : le vert obtenu par un agent
  // qui a réécrit les tests ne prouve rien.
  if (results.some((result) => result.fatal && !result.passed)) return results;

  for (const kind of COMMAND_GATES) {
    results.push(
      await runCommandGate({
        kind,
        command: options.commands[kind],
        cwd: options.worktreePath,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onLine ? { onLine: options.onLine } : {}),
      }),
    );
  }

  return results;
}

/** Les contrôles passent-ils tous ? Un contrôle sauté ne fait échouer personne. */
export function allPassed(results: GateResult[]): boolean {
  return results.every((result) => result.passed);
}

/** Un échec qui interdit toute correction automatique. */
export function fatalFailure(results: GateResult[]): GateResult | undefined {
  return results.find((result) => result.fatal && !result.passed);
}

/** Résumé destiné à l'agent qui doit corriger. */
export function summarize(results: GateResult[]): string {
  return results
    .filter((result) => !result.skipped)
    .map((result) => `${result.passed ? '✓' : '✗'} ${result.detail}`)
    .join('\n');
}
