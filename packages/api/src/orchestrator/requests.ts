import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { CANAL_SERVICE } from '../execution/git.js';

/**
 * Le canal par lequel un agent demande une décision.
 *
 * Un agent ne peut pas attendre une réponse au milieu d'un run : il n'y a
 * personne au bout du fil, et le tenir en vie coûterait du quota à ne rien
 * faire. Il écrit donc sa demande dans un fichier, termine son travail, et
 * c'est l'orchestrateur qui la relaie une fois le run fini.
 *
 * Le fichier vit dans `.aiw/` du worktree — écarté du diff et jamais commité,
 * parce que c'est une conversation avec l'outil, pas du travail livré.
 */

export const FICHIER_DEMANDES = join(CANAL_SERVICE, 'requests.json');

/**
 * La forme d'une demande, reprise telle quelle de la version précédente.
 *
 * `options` et `recommended` ne sont pas décoratifs : ils permettent à
 * l'interface d'afficher des boutons plutôt qu'un champ libre, et donc de
 * répondre en un clic. Un agent qui pose une question ouverte oblige à
 * rédiger, ce qui repousse la réponse.
 */
const demandeSchema = z
  .object({
    question: z.string().trim().min(1, 'question vide'),
    why_it_matters: z.string().trim().default(''),
    options: z
      .array(
        z.object({
          title: z.string().trim().min(1),
          description: z.string().trim().default(''),
        }),
      )
      .default([]),
    recommended: z.string().trim().optional(),
  })
  .passthrough();

/**
 * Un agent peut poser plusieurs questions, ou une seule sans enveloppe.
 *
 * On ramène les trois formes à une liste AVANT de valider : une union de
 * schémas se valide très bien mais ne se restreint pas côté types, et le cast
 * qu'elle imposait cachait la seule chose qui compte ici — quelle forme on a
 * reçue.
 */
function enListe(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;

  if (json !== null && typeof json === 'object' && 'requests' in json) {
    const contenu = (json as { requests: unknown }).requests;
    return Array.isArray(contenu) ? contenu : [];
  }

  return [json];
}

const listeSchema = z.array(demandeSchema);

export interface Demande {
  question: string;
  pourquoi: string;
  options: { title: string; description: string }[];
  recommended: string | null;
}

export interface LectureDemandes {
  demandes: Demande[];
  /** Ce qui n'a pas pu être lu, dit clairement plutôt qu'ignoré. */
  probleme: string | null;
}

/**
 * Lit les demandes déposées pendant un run, puis efface le fichier.
 *
 * L'effacement est essentiel : sans lui, la demande d'un run se rejouerait au
 * suivant, et le ticket s'arrêterait indéfiniment sur une question déjà
 * tranchée.
 */
export function lireDemandes(worktreePath: string): LectureDemandes {
  const chemin = join(worktreePath, FICHIER_DEMANDES);
  if (!existsSync(chemin)) return { demandes: [], probleme: null };

  let brut: string;
  try {
    brut = readFileSync(chemin, 'utf8');
  } finally {
    // Effacé quoi qu'il arrive, y compris si la lecture échoue : un fichier
    // illisible qui resterait bloquerait le ticket à chaque tentative.
    rmSync(chemin, { force: true });
  }

  if (!brut.trim()) return { demandes: [], probleme: null };

  let json: unknown;
  try {
    json = JSON.parse(brut);
  } catch {
    return {
      demandes: [],
      probleme: `L'agent a déposé une demande de décision illisible :\n\n${brut.slice(0, 500)}`,
    };
  }

  const parsed = listeSchema.safeParse(enListe(json));
  if (!parsed.success) {
    return {
      demandes: [],
      probleme: `L'agent a déposé une demande de décision incomplète : ${parsed.error.issues
        .map((issue) => issue.message)
        .join(', ')}`,
    };
  }

  const liste = parsed.data;

  return {
    demandes: liste.map((demande) => ({
      question: demande.question,
      pourquoi: demande.why_it_matters,
      options: demande.options,
      // Une recommandation qui ne correspond à aucune option ne sert à rien :
      // l'interface ne saurait pas laquelle mettre en avant.
      recommended:
        demande.recommended && demande.options.some((o) => o.title === demande.recommended)
          ? demande.recommended
          : null,
    })),
    probleme: null,
  };
}

/** Le corps du commentaire publié pour une demande. */
export function formaterDemande(demande: Demande): string {
  return demande.pourquoi ? `${demande.question}\n\n${demande.pourquoi}` : demande.question;
}
