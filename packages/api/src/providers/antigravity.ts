import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { killTree, maskSecrets } from '../execution/command.js';
import type { ActivitySink, AgentResult, AgentTask } from './agent.js';
import { quoteArg } from './claude-code.js';

/**
 * Adaptateur Antigravity (`agy`), vérifié sur la version 1.1.13.
 *
 * Deux différences avec Claude Code, toutes deux constatées et non supposées :
 *
 * - `-p` PREND le prompt en valeur ; il n'y a pas d'entrée standard. Or une
 *   ligne de commande Windows casse à 8190 caractères — mesuré — et un prompt
 *   d'implémentation les dépasse. Le prompt est donc écrit dans un fichier hors
 *   du worktree, et l'agent reçoit l'ordre d'aller le lire.
 * - `--json-schema` impose la forme de la réponse finale. C'est précieux pour
 *   le juge : son verdict arrive exploitable, sans qu'on ait à interpréter de
 *   la prose.
 */

interface AgyResponse {
  conversation_id?: string;
  status?: string;
  response?: string;
  num_turns?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
  };
}

/** Emplacement d'installation sous Windows, quand `agy` n'est pas dans le PATH. */
export const AGY_FALLBACK = join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe');

const ÉPUISEMENT = [
  /usage limit/i,
  /rate limit/i,
  /quota (?:exceeded|exhausted)/i,
  /resource[_ ]exhausted/i,
  /out of credit/i,
];

function detectExhaustion(text: string): boolean {
  return ÉPUISEMENT.some((pattern) => pattern.test(text));
}

/**
 * Lit l'ENVELOPPE rendue par agy.
 *
 * Strictement du JSON, jamais une extraction de bloc markdown : la réponse de
 * l'agent est un CHAMP de cette enveloppe, et elle contient elle-même souvent
 * un bloc ```json — le verdict du juge, par exemple. Chercher un bloc dans
 * l'enveloppe attrapait ce bloc intérieur, échouait à le parser (ses guillemets
 * y sont échappés), et transformait un verdict parfaitement valide en « réponse
 * illisible ». Découvert au premier run réel, invisible en test tant que la
 * réponse simulée ne contenait pas elle-même de bloc.
 *
 * L'extraction du bloc markdown a bien lieu — mais plus loin, sur la réponse
 * seule, dans `parseVerdict`.
 */
export function parseEnvelope(stdout: string): AgyResponse | null {
  const texte = stdout.trim();

  try {
    return JSON.parse(texte) as AgyResponse;
  } catch {
    // L'outil peut précéder son JSON de quelques lignes de journal : on retient
    // la dernière ligne qui en est.
    for (const ligne of texte.split('\n').reverse()) {
      try {
        return JSON.parse(ligne.trim()) as AgyResponse;
      } catch {
        continue;
      }
    }
    return null;
  }
}

export interface AntigravityOptions {
  command?: string;
  env?: Record<string, string>;
  /** Schéma imposé à la réponse finale. Le verdict du juge en dépend. */
  outputSchema?: Record<string, unknown> | undefined;
}

export function buildAgyArgs(
  task: AgentTask,
  consigne: string,
  schemaPath: string | null,
): string[] {
  const args = ['--output-format', 'json'];

  if (task.model) args.push('--model', task.model);
  if (schemaPath) args.push('--json-schema', schemaPath);

  // Le worktree est isolé et jetable, et le diff est vérifié ensuite : une
  // demande de confirmation n'apporterait qu'un blocage dans un processus qui
  // doit tourner seul.
  args.push('--dangerously-skip-permissions');

  // Sans cela, l'agent ne peut pas lire le fichier de consigne : il est hors du
  // worktree, et il doit le rester pour ne pas polluer le diff.
  args.push('--add-dir', consigne);

  // `-p` en DERNIER, et sa valeur juste après : c'est un flag à valeur, et le
  // placer avant les autres lui ferait avaler l'option suivante comme prompt.
  args.push('-p');

  return args;
}

/**
 * L'ordre donné à l'agent : va lire ta consigne.
 *
 * Court par construction — c'est tout l'intérêt : la vraie consigne, de taille
 * quelconque, vit dans le fichier.
 */
export function pointerPrompt(fichier: string): string {
  return `Lis le fichier « ${fichier} » et exécute exactement ce qu'il demande. Ce fichier est ta consigne complète ; n'attends aucune autre instruction.`;
}

export async function runAntigravity(
  task: AgentTask,
  sink: ActivitySink | undefined,
  options: AntigravityOptions = {},
  signal?: AbortSignal,
): Promise<AgentResult> {
  const command = options.command ?? 'agy';
  const début = Date.now();

  // Hors du worktree : un fichier de consigne déposé dedans apparaîtrait au
  // diff, et ferait échouer le contrôle de périmètre sur notre propre fait.
  const atelier = mkdtempSync(join(tmpdir(), 'aiw-agy-'));
  const consigne = join(atelier, 'CONSIGNE.md');
  const schemaPath = options.outputSchema ? join(atelier, 'schema.json') : null;

  try {
    const texte = task.systemPrompt
      ? `${task.systemPrompt}\n\n---\n\n${task.prompt}`
      : task.prompt;
    writeFileSync(consigne, texte, 'utf8');

    if (schemaPath) writeFileSync(schemaPath, JSON.stringify(options.outputSchema), 'utf8');

    const args = buildAgyArgs(task, atelier, schemaPath);
    const ligne = [command, ...args.map(quoteArg), quoteArg(pointerPrompt(consigne))].join(' ');

    const brut = await lancer(ligne, task, sink, options.env, signal);

    return interpretAgy(brut.stdout, brut.stderr, Date.now() - début, brut.échec);
  } finally {
    rmSync(atelier, { recursive: true, force: true });
  }
}

interface SortieBrute {
  stdout: string;
  stderr: string;
  échec?: string;
}

function lancer(
  ligne: string,
  task: AgentTask,
  sink: ActivitySink | undefined,
  env: Record<string, string> | undefined,
  signal: AbortSignal | undefined,
): Promise<SortieBrute> {
  return new Promise<SortieBrute>((resolve) => {
    const enfant = spawn(ligne, {
      cwd: task.worktreePath,
      shell: true,
      windowsHide: true,
      env: { ...process.env, ...env },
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
      resolve(échec === undefined ? { stdout, stderr } : { stdout, stderr, échec });
    };

    enfant.on('close', () => terminer());
    enfant.on('error', (error) => terminer(error.message));
  });
}

/** Traduit la sortie brute. Exporté pour être éprouvé sans consommer de quota. */
export function interpretAgy(
  stdout: string,
  stderr: string,
  durationMs: number,
  échec?: string,
): AgentResult {
  const bruit = maskSecrets([stdout, stderr, échec ?? ''].filter(Boolean).join('\n'));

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

  const parsed = parseEnvelope(stdout);

  if (!parsed) {
    return {
      ...vide,
      error: échec ?? (bruit.trim() || 'réponse illisible'),
      exhausted: detectExhaustion(bruit),
    };
  }

  const texte = parsed.response?.trim() ?? '';
  const réussi = parsed.status === 'SUCCESS';
  const exhausted = detectExhaustion(`${texte}\n${bruit}`);

  return {
    ok: réussi && !exhausted,
    text: texte,
    usage: {
      inputTokens: parsed.usage?.input_tokens ?? null,
      outputTokens: parsed.usage?.output_tokens ?? null,
      cachedTokens: parsed.usage?.cache_read_tokens ?? null,
      // Forfait : le coût marginal d'un run est nul. `agy` ne rapporte d'ailleurs
      // aucun montant, et en inventer un serait pire que de n'en donner aucun.
      apiEquivalentUsd: null,
    },
    sessionId: parsed.conversation_id ?? null,
    error: réussi ? null : (texte || parsed.status || bruit.trim() || 'échec sans message'),
    exhausted,
    resetsAt: null,
    durationMs,
  };
}
