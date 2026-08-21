import { spawn } from 'node:child_process';

/**
 * Lancer une commande et savoir ce qu'elle a fait.
 *
 * Tout ce que l'orchestrateur vérifie mécaniquement passe par ici : les tests,
 * le typage, le build. Une commande qui ment sur son issue — ou qui ne rend
 * jamais la main — fausserait tous les contrôles en aval.
 *
 * La sortie est décodée en UTF-8, ce qu'écrivent les outils qu'on pilote
 * (npm, tsc, vitest, les agents). Sous Windows, en revanche, une commande dont
 * la LIGNE elle-même porte des caractères non ASCII n'est pas fiable : cmd.exe
 * la lit dans sa page de code avant que quoi que ce soit puisse la corriger.
 * Les commandes configurées sont des invocations d'outils, pas du texte.
 */

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Le délai a été dépassé : le processus a été tué, pas attendu. */
  timedOut: boolean;
}

export interface RunCommandOptions {
  command: string;
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
  /** Relayé ligne par ligne pour l'affichage temps réel. */
  onLine?: ((line: string) => void) | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

/** Au-delà, la sortie est tronquée : un agent bavard ne doit pas remplir la base. */
const MAX_OUTPUT = 200_000;

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Motifs de secrets, masqués AVANT toute écriture en base ou dans un journal.
 *
 * La sortie d'un run est conservée et affichée : une clé qui traverse une
 * commande ne doit pas se retrouver stockée en clair pour toujours.
 */
const SECRETS: RegExp[] = [
  /sk-[a-zA-Z0-9_-]{16,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /(Bearer\s+)([A-Za-z0-9._-]{16,})/gi,
  // `Bearer` est absorbé ici plutôt que laissé au motif précédent : sans cette
  // alternative, « Authorization: Bearer <jeton> » perdait le mot-clé et le
  // jeton restait en clair, faute d'ancre pour l'attraper. Ce motif passe donc
  // APRÈS celui du porteur, et sait quand même finir le travail seul.
  /((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)(?:Bearer\s+)?(\S+)/gi,
];

export function maskSecrets(text: string): string {
  let masqué = text;

  for (const pattern of SECRETS) {
    masqué = masqué.replace(pattern, (match, prefix?: string) =>
      // Les motifs à deux groupes gardent leur préfixe : « token=… » reste
      // lisible, seule la valeur disparaît.
      typeof prefix === 'string' ? `${prefix}«masqué»` : '«masqué»',
    );
  }

  return masqué;
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;

  return `${text.slice(0, MAX_OUTPUT)}\n… (sortie tronquée à ${MAX_OUTPUT} caractères)`;
}

/**
 * Tue un processus ET sa descendance.
 *
 * `npm test` lance un enfant qui lance le vrai programme : tuer le premier
 * laisserait les autres tourner et le délai n'aurait servi à rien. Windows
 * ignore les groupes de processus, d'où `taskkill /T`.
 */
export function killTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // Le processus s'est déjà terminé : il n'y a rien à tuer.
  }
}

export function runCommand(options: RunCommandOptions): Promise<CommandResult> {
  const { command, cwd, onLine } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const début = Date.now();

  return new Promise<CommandResult>((resolve) => {
    const enfant = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      // Groupe de processus dédié : sans lui, on ne peut pas tuer la descendance.
      detached: process.platform !== 'win32',
      ...(options.env ? { env: options.env } : {}),
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let fini = false;

    const collect = (flux: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const texte = chunk.toString();

      if (flux === 'stdout') stdout += texte;
      else stderr += texte;

      if (onLine) {
        for (const ligne of texte.split('\n')) {
          if (ligne.trim().length > 0) onLine(maskSecrets(ligne));
        }
      }
    };

    enfant.stdout?.on('data', collect('stdout'));
    enfant.stderr?.on('data', collect('stderr'));

    const minuteur = setTimeout(() => {
      timedOut = true;
      if (enfant.pid) killTree(enfant.pid);
    }, timeoutMs);

    const abandon = () => {
      if (enfant.pid) killTree(enfant.pid);
    };
    options.signal?.addEventListener('abort', abandon, { once: true });

    const terminer = (exitCode: number | null) => {
      if (fini) return;
      fini = true;

      clearTimeout(minuteur);
      options.signal?.removeEventListener('abort', abandon);

      resolve({
        exitCode,
        stdout: truncate(maskSecrets(stdout)),
        stderr: truncate(maskSecrets(stderr)),
        durationMs: Date.now() - début,
        timedOut,
      });
    };

    enfant.on('close', terminer);

    enfant.on('error', (error) => {
      // Commande introuvable, droits refusés : c'est un échec, pas un plantage
      // de l'orchestrateur.
      stderr += `\n${error.message}`;
      terminer(null);
    });
  });
}
