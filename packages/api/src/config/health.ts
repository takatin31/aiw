import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * L'exécutable est-il là ?
 *
 * C'est tout ce qu'un contrôle de santé peut honnêtement affirmer. Il ne dit
 * rien du quota : `claude --version` réussit avec un forfait vide, et c'est
 * précisément pour ça que l'épuisement est mémorisé après un run raté au lieu
 * d'être sondé avant.
 *
 * Le résultat est mis en cache pour la durée du processus : la question est
 * posée à chaque résolution de rôle, et la réponse ne change pas en cours de
 * route.
 */
const cache = new Map<string, boolean>();

export async function commandExists(command: string): Promise<boolean> {
  const connu = cache.get(command);
  if (connu !== undefined) return connu;

  // `where` sur Windows, `which` ailleurs. Les deux sortent en erreur quand la
  // commande est absente, ce qui suffit à répondre.
  const outil = process.platform === 'win32' ? 'where' : 'which';

  let trouve: boolean;
  try {
    await run(outil, [command], { windowsHide: true });
    trouve = true;
  } catch {
    trouve = false;
  }

  cache.set(command, trouve);
  return trouve;
}

/** Vide le cache. Utile après l'installation d'un outil, et dans les tests. */
export function forgetCommands(): void {
  cache.clear();
}
