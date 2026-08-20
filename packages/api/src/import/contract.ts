import { z } from 'zod';

// Les messages d'erreur sont le produit : un lot refusé doit se corriger sans
// changer de langue en cours de route.
z.config(z.locales.fr());

/**
 * Contrat d'import d'un lot de tickets.
 *
 * C'est une interface PUBLIQUE (ADR-0002) : le cadrage se fait dans un chat
 * classique, qui produit ce JSON sans rien connaître de l'outil. Toute
 * modification incompatible casse des lots écrits ailleurs — d'où le champ
 * `version`, et la documentation dans docs/04_CONTRAT_IMPORT.md.
 *
 * Les messages d'erreur sont le produit, pas un détail : un lot refusé doit
 * dire quoi corriger, à quel ticket, sans lire ce fichier.
 */

/** Version du contrat. Un lot sans version est lu comme un lot v1. */
export const CONTRACT_VERSION = 1;

const reference = z
  .string()
  .trim()
  .min(1, 'référence vide')
  .regex(/^[A-Za-z][\w-]*$/, 'référence invalide : lettres, chiffres et tirets, sans espace');

/**
 * Les intentions de test sont du TEXTE, jamais du code.
 *
 * Écrites au cadrage, sans voir le dépôt, des tests réels ne compileraient
 * contre rien : noms de fonctions, signatures et imports seraient inventés.
 * C'est la phase SPEC qui les traduit sur place.
 */
const ticketSchema = z
  .object({
    ref: reference,
    title: z.string().trim().min(1, 'titre vide'),
    kind: z.enum(['code', 'asset', 'decision', 'doc']).default('code'),
    description: z.string().default(''),
    acceptance_criteria: z.array(z.string().trim().min(1)).default([]),
    test_intentions: z.array(z.string().trim().min(1)).default([]),
    depends_on: z.array(reference).default([]),
    /** Plus grand = plus urgent. L'ordonnanceur sert d'abord les grands nombres. */
    priority: z.number().int().default(100),
    /** Contrat d'usage d'un ticket d'asset : à quoi il sert, où il se branche. */
    asset: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const batchSchema = z
  .object({
    version: z.number().int().positive().default(CONTRACT_VERSION),
    /** Nom du projet visé. Garde-fou contre l'import dans le mauvais dépôt. */
    project: z.string().trim().min(1).optional(),
    tickets: z.array(ticketSchema).min(1, 'un lot vide n’a rien à importer'),
  })
  .strict();

export type ImportedTicket = z.infer<typeof ticketSchema>;
export type ImportedBatch = z.infer<typeof batchSchema>;

/**
 * Un lot refusé. Porte TOUS les problèmes, jamais le premier seul : corriger
 * un lot une erreur à la fois, en relançant à chaque fois, est un supplice
 * qu'aucune interface ne rachète.
 */
export class ImportError extends Error {
  constructor(readonly problems: string[]) {
    super(`Import refusé :\n${problems.map((p) => `  · ${p}`).join('\n')}`);
    this.name = 'ImportError';
  }
}

/** Traduit les erreurs de forme de zod en phrases qui situent le fautif. */
function describeIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path;
    // « tickets.3.title » n'aide personne ; « ticket n°4 (champ title) » situe.
    if (path[0] === 'tickets' && typeof path[1] === 'number') {
      const champ = path.slice(2).join('.');
      const où = champ ? `ticket n°${path[1] + 1}, champ « ${champ} »` : `ticket n°${path[1] + 1}`;
      return `${où} : ${issue.message}`;
    }
    return path.length > 0 ? `${path.join('.')} : ${issue.message}` : issue.message;
  });
}

/**
 * Lit le texte d'un lot et en vérifie la FORME seule.
 *
 * La cohérence — références uniques, dépendances existantes, absence de cycle —
 * dépend de ce qu'il y a déjà en base et se vérifie ailleurs.
 */
export function parseBatch(raw: string): ImportedBatch {
  let json: unknown;

  try {
    json = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ImportError([`le fichier n'est pas du JSON valide : ${detail}`]);
  }

  const parsed = batchSchema.safeParse(json);
  if (!parsed.success) throw new ImportError(describeIssues(parsed.error));

  if (parsed.data.version > CONTRACT_VERSION) {
    throw new ImportError([
      `lot en version ${parsed.data.version}, cet outil lit jusqu'à la version ${CONTRACT_VERSION}.`,
    ]);
  }

  return parsed.data;
}
