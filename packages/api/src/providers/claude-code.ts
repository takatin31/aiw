import { spawn } from 'node:child_process';
import { killTree, maskSecrets } from '../execution/command.js';
import type { ActivitySink, AgentResult, AgentTask } from './agent.js';

/**
 * Adaptateur Claude Code.
 *
 * Deux choix dictés par l'outil, vérifiés sur la vraie commande :
 *
 * - le prompt part par STDIN, pas en argument. Windows plafonne une ligne de
 *   commande à 8191 caractères, et un prompt d'implémentation les dépasse dès
 *   que le ticket a du contexte. En argument, l'échappement serait de surcroît
 *   à notre charge.
 * - la sortie est demandée en JSON (`--output-format json`), qui porte le
 *   texte final, l'usage et l'état d'erreur. Lire de la prose serait
 *   interpréter là où l'outil nous donne des champs.
 */

/** Ce que rend `claude -p --output-format json`. Seuls les champs utilisés sont décrits. */
interface ClaudeJson {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  api_error_status?: unknown;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

/**
 * Signes d'un quota épuisé.
 *
 * Déduits du vocabulaire des messages de limite, pas d'un code d'erreur
 * dédié : l'outil n'en expose pas. Un motif trop large écarterait un
 * fournisseur en bon état — d'où des formulations spécifiques plutôt que le
 * seul mot « limit ».
 */
const ÉPUISEMENT = [
  /usage limit reached/i,
  /rate limit/i,
  /quota (?:exceeded|exhausted)/i,
  /out of credit/i,
  /insufficient (?:credit|quota)/i,
  /plan limit/i,
];

/** « resets at 3pm », « try again in 2 hours » : rendu tel quel, pas interprété. */
function detectExhaustion(text: string): boolean {
  return ÉPUISEMENT.some((pattern) => pattern.test(text));
}

export interface ClaudeCodeOptions {
  /** Exécutable. Configurable pour les tests, et pour un binaire hors PATH. */
  command?: string;
  /** Variables propres à ce compte : c'est ce qui distingue deux abonnements. */
  env?: Record<string, string>;
}

/**
 * Échappe un argument pour un shell.
 *
 * `shell: true` est nécessaire sous Windows — `claude` y est un script, et
 * Node refuse de le lancer directement. Node ne quote alors RIEN : sans cela,
 * un chemin de worktree contenant une espace couperait la commande en deux.
 */
export function quoteArg(arg: string): string {
  if (process.platform === 'win32') {
    return /[\s"&|<>^]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg;
  }
  return /[^\w@%+=:,./-]/.test(arg) ? `'${arg.replaceAll("'", `'\\''`)}'` : arg;
}

/**
 * Les outils laissés à l'agent selon qu'il a le droit d'écrire.
 *
 * Le juge lit et rend un verdict ; lui laisser de quoi éditer l'inviterait à
 * réparer ce qu'il devait évaluer — et son approbation ne voudrait plus rien
 * dire. Ce n'est qu'une barrière de plus : les contrôles sur le diff restent
 * l'arbitre.
 */
const OUTILS_LECTURE = ['Read', 'Grep', 'Glob'];

export function buildClaudeArgs(task: AgentTask): string[] {
  const args = ['-p', '--output-format', 'json'];

  if (task.model) args.push('--model', task.model);
  if (task.maxTurns !== undefined) args.push('--max-turns', String(task.maxTurns));
  if (task.systemPrompt) args.push('--append-system-prompt', task.systemPrompt);

  if (task.allowWrite) {
    // Le worktree est isolé et jetable, et le diff est vérifié ensuite :
    // demander une confirmation par écriture n'apporterait rien qu'une
    // interruption dans un processus qui doit tourner seul.
    args.push('--permission-mode', 'bypassPermissions');
  } else {
    args.push('--allowedTools', ...OUTILS_LECTURE);
    args.push('--permission-mode', 'bypassPermissions');
  }

  return args;
}

export async function runClaudeCode(
  task: AgentTask,
  sink: ActivitySink | undefined,
  options: ClaudeCodeOptions = {},
  signal?: AbortSignal,
): Promise<AgentResult> {
  const command = options.command ?? 'claude';
  const args = buildClaudeArgs(task);
  const début = Date.now();

  // La commande passe telle quelle — c'est une invocation, parfois en
  // plusieurs mots, et son échappement appartient à qui l'a configurée. Seuls
  // NOS arguments sont quotés : ce sont eux qui portent des chemins.
  const ligne = [command, ...args.map(quoteArg)].join(' ');

  return new Promise<AgentResult>((resolve) => {
    const enfant = spawn(ligne, {
      cwd: task.worktreePath,
      shell: true,
      windowsHide: true,
      env: { ...process.env, ...options.env },
    });

    let stdout = '';
    let stderr = '';
    let fini = false;

    enfant.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    enfant.stderr?.on('data', (chunk: Buffer) => {
      const texte = chunk.toString();
      stderr += texte;
      sink?.({ kind: 'error', text: maskSecrets(texte.trim()) });
    });

    // killTree et non kill : avec `shell: true`, tuer l'enfant direct ne tue
    // que le shell, et l'agent continue de tourner — en consommant du quota
    // pour un travail que plus personne n'attend.
    const minuteur = setTimeout(
      () => {
        if (enfant.pid) killTree(enfant.pid);
      },
      task.timeoutMs ?? 20 * 60 * 1000,
    );

    const abandon = () => {
      if (enfant.pid) killTree(enfant.pid);
    };
    signal?.addEventListener('abort', abandon, { once: true });

    const terminer = (échec?: string) => {
      if (fini) return;
      fini = true;

      clearTimeout(minuteur);
      signal?.removeEventListener('abort', abandon);

      resolve(interpretClaude(stdout, stderr, Date.now() - début, échec));
    };

    enfant.on('close', () => terminer());
    enfant.on('error', (error) => terminer(error.message));

    // Le prompt passe par ici, et fermer l'entrée dit à l'agent qu'il a tout reçu.
    enfant.stdin?.write(task.prompt);
    enfant.stdin?.end();
  });
}

/**
 * Traduit la sortie brute en résultat.
 *
 * Exporté pour être éprouvé sans lancer l'outil : les cas qui comptent — quota
 * épuisé, JSON illisible, plantage — ne se provoquent pas à la demande.
 */
export function interpretClaude(
  stdout: string,
  stderr: string,
  durationMs: number,
  échec?: string,
): AgentResult {
  const vide: AgentResult = {
    ok: false,
    text: '',
    usage: { inputTokens: null, outputTokens: null, cachedTokens: null, apiEquivalentUsd: null },
    sessionId: null,
    error: null,
    exhausted: false,
    resetsAt: null,
    durationMs,
  };

  const bruit = maskSecrets([stdout, stderr, échec ?? ''].filter(Boolean).join('\n'));

  let json: ClaudeJson | null = null;
  try {
    json = JSON.parse(stdout.trim()) as ClaudeJson;
  } catch {
    // Pas de JSON : l'outil a planté avant d'en produire, ou n'a rien écrit.
    return {
      ...vide,
      error: échec ?? (bruit.trim() || 'aucune sortie exploitable'),
      // L'épuisement se cherche AUSSI ici : un refus pour quota survient
      // souvent avant que l'outil ait produit son JSON.
      exhausted: detectExhaustion(bruit),
    };
  }

  const texte = json.result ?? '';
  const enÉchec = json.is_error === true || json.subtype !== 'success';
  const exhausted = detectExhaustion(`${texte}\n${bruit}`);

  return {
    ok: !enÉchec && !exhausted,
    text: texte,
    usage: {
      inputTokens: json.usage?.input_tokens ?? null,
      outputTokens: json.usage?.output_tokens ?? null,
      cachedTokens: json.usage?.cache_read_input_tokens ?? null,
      apiEquivalentUsd: json.total_cost_usd ?? null,
    },
    sessionId: json.session_id ?? null,
    error: enÉchec ? (texte || bruit.trim() || 'échec sans message') : null,
    exhausted,
    resetsAt: null,
    durationMs,
  };
}
