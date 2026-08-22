import { spawn } from 'node:child_process';
import { killTree, maskSecrets } from '../execution/command.js';
import type { ActivitySink, AgentResult, AgentTask } from './agent.js';
import { quoteArg } from './claude-code.js';

/**
 * Adaptateur Codex CLI, vérifié sur la version 0.147.0.
 *
 * Trois choses constatées sur la vraie commande :
 *
 * - le prompt passe par l'entrée standard avec l'argument `-`, ce qui évite la
 *   limite de 8190 caractères d'une ligne de commande Windows ;
 * - `--json` rend du JSONL, une ligne par événement. Le texte final est le
 *   dernier `agent_message`, l'usage arrive dans `turn.completed` ;
 * - le bac à sable se choisit : `workspace-write` pour qui doit écrire,
 *   `read-only` pour le juge. C'est plus étroit que de tout désactiver, et
 *   suffisant puisque le travail se fait dans un worktree jetable.
 *
 * Cet adaptateur donne accès à la génération d'images, que ni Claude Code ni
 * Antigravity n'exposent en ligne de commande sur cette machine.
 */

interface LigneJsonl {
  type?: string;
  thread_id?: string;
  item?: { type?: string; text?: string };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cached_input_tokens?: number;
  };
  error?: { message?: string };
  message?: string;
}

const ÉPUISEMENT = [
  /usage limit/i,
  /rate limit/i,
  /quota (?:exceeded|exhausted)/i,
  /insufficient_quota/i,
  /out of credit/i,
];

function detectExhaustion(text: string): boolean {
  return ÉPUISEMENT.some((pattern) => pattern.test(text));
}

export interface CodexOptions {
  command?: string;
  env?: Record<string, string>;
}

export function buildCodexArgs(task: AgentTask): string[] {
  const args = ['exec', '--json', '--skip-git-repo-check'];

  if (task.model) args.push('--model', task.model);

  // Le worktree est isolé et jetable, et le diff est vérifié après coup : un
  // bac à sable limité au workspace suffit, et vaut mieux que de tout couper.
  // Le juge, lui, n'a aucune raison d'écrire — son verdict serait vide de sens
  // s'il pouvait réparer ce qu'il évalue.
  args.push('--sandbox', task.allowWrite ? 'workspace-write' : 'read-only');
  if (task.allowWrite) args.push('--approve-for-me');

  args.push('--cd', task.worktreePath);

  // `-` en dernier : le prompt arrive par l'entrée standard.
  args.push('-');

  return args;
}

export async function runCodex(
  task: AgentTask,
  sink: ActivitySink | undefined,
  options: CodexOptions = {},
  signal?: AbortSignal,
): Promise<AgentResult> {
  const command = options.command ?? 'codex';
  const début = Date.now();

  const prompt = task.systemPrompt ? `${task.systemPrompt}\n\n---\n\n${task.prompt}` : task.prompt;
  const ligne = [command, ...buildCodexArgs(task).map(quoteArg)].join(' ');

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
      const texte = chunk.toString();
      stdout += texte;

      // Le JSONL arrive au fil de l'eau : on peut relayer l'activité sans
      // attendre la fin, contrairement aux deux autres adaptateurs.
      if (sink) {
        for (const l of texte.split('\n')) {
          if (l.trim()) sink({ kind: 'output', text: maskSecrets(l.trim()).slice(0, 400) });
        }
      }
    });

    enfant.stderr?.on('data', (chunk: Buffer) => {
      const texte = chunk.toString();
      stderr += texte;
      sink?.({ kind: 'error', text: maskSecrets(texte.trim()) });
    });

    // killTree et non kill : avec `shell: true`, tuer l'enfant direct ne tue
    // que le shell, et l'agent continue de consommer du quota.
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
      resolve(interpretCodex(stdout, stderr, Date.now() - début, échec));
    };

    enfant.on('close', () => terminer());
    enfant.on('error', (error) => terminer(error.message));

    enfant.stdin?.write(prompt);
    enfant.stdin?.end();
  });
}

/**
 * Lit le JSONL de `codex exec --json`.
 *
 * Une ligne par événement, et une seule compte vraiment : le dernier
 * `agent_message`. Les lignes illisibles sont ignorées plutôt que de faire
 * échouer un run réussi — le flux mêle des types qu'on ne connaît pas tous.
 */
export function interpretCodex(
  stdout: string,
  stderr: string,
  durationMs: number,
  échec?: string,
): AgentResult {
  const bruit = maskSecrets([stderr, échec ?? ''].filter(Boolean).join('\n'));

  let texte = '';
  let sessionId: string | null = null;
  let usage: AgentResult['usage'] = {
    inputTokens: null,
    outputTokens: null,
    cachedTokens: null,
    apiEquivalentUsd: null,
  };
  let erreur: string | null = null;
  let vuUnTour = false;

  for (const brut of stdout.split('\n')) {
    if (!brut.trim()) continue;

    let ligne: LigneJsonl;
    try {
      ligne = JSON.parse(brut) as LigneJsonl;
    } catch {
      continue;
    }

    if (ligne.type === 'thread.started' && ligne.thread_id) sessionId = ligne.thread_id;

    if (ligne.type === 'item.completed' && ligne.item?.type === 'agent_message') {
      texte = ligne.item.text ?? '';
    }

    if (ligne.type === 'turn.completed') {
      vuUnTour = true;
      usage = {
        inputTokens: ligne.usage?.input_tokens ?? null,
        outputTokens: ligne.usage?.output_tokens ?? null,
        cachedTokens: ligne.usage?.cached_input_tokens ?? null,
        // Forfait : le coût marginal d'un run est nul, et codex ne rapporte
        // aucun montant. En inventer un serait pire que n'en donner aucun.
        apiEquivalentUsd: null,
      };
    }

    if (ligne.type === 'turn.failed' || ligne.type === 'error') {
      erreur = ligne.error?.message ?? ligne.message ?? 'échec sans message';
    }
  }

  const exhausted = detectExhaustion(`${texte}\n${bruit}\n${erreur ?? ''}`);

  // Un tour terminé sans erreur est la seule preuve de succès : un texte vide
  // peut être légitime, mais un flux qui s'arrête avant la fin ne l'est pas.
  const ok = vuUnTour && !erreur && !exhausted && échec === undefined;

  return {
    ok,
    text: texte,
    usage,
    sessionId,
    error: ok ? null : (erreur ?? échec ?? (bruit.trim() || 'aucune sortie exploitable')),
    exhausted,
    resetsAt: null,
    durationMs,
  };
}
