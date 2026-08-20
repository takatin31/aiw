import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openDatabase, type Database$ } from './db/client.js';
import {
  CliError,
  createProject,
  explain,
  importFile,
  listProjects,
  resolveProject,
  showContext,
  showProviders,
} from './cli/commands.js';
import {
  addProvider,
  allowSameVendorForReview,
  assignRole,
  removeProvider,
} from './config/edit.js';
import { RUN_ROLES, type RunRole } from '@aiw/core';

/**
 * Le pilotage en attendant l'interface.
 *
 * Rien de métier ici : uniquement les arguments, la base et les codes de
 * sortie. Ce qui décide vit dans cli/commands.ts, pour que l'API HTTP serve
 * plus tard exactement les mêmes réponses.
 */

const AIDE = `aiw — orchestrateur local d'agents de code

  aiw projet <nom> <chemin>   déclare un dépôt à piloter
  aiw projets                 liste les projets connus
  aiw import <fichier.json>   importe un lot de tickets cadrés
  aiw contexte                affiche le contexte à coller dans le chat de cadrage

  aiw agents                            état des fournisseurs et des rôles
  aiw fournisseur <id> <adaptateur>     déclare un compte
  aiw fournisseur-retirer <id>          retire un compte
  aiw role <rôle> <id> [replis...]      confie un rôle à un fournisseur
  aiw juge-meme-editeur <oui|non>       autorise un éditeur à implémenter ET juger

Options :
  --projet <nom>              quand plusieurs projets existent
  --db <chemin>               base à utiliser (défaut : .aiw/aiw.db)
`;

/** Extrait une option nommée et la retire des arguments positionnels. */
function takeOption(args: string[], nom: string): string | undefined {
  const index = args.indexOf(`--${nom}`);
  if (index === -1) return undefined;

  const valeur = args[index + 1];
  if (valeur === undefined) throw new CliError(`L'option --${nom} attend une valeur.`);

  args.splice(index, 2);
  return valeur;
}

function open(chemin: string): Database$ {
  const absolu = resolve(chemin);
  mkdirSync(dirname(absolu), { recursive: true });
  return openDatabase({ file: absolu });
}

function run(argv: string[]): string {
  const args = [...argv];
  const projetDemande = takeOption(args, 'projet');
  const base = takeOption(args, 'db') ?? '.aiw/aiw.db';

  const [commande, ...reste] = args;
  if (!commande || commande === '--help' || commande === '-h') return AIDE;

  const handle = open(base);

  try {
    switch (commande) {
      case 'projet': {
        const [nom, chemin] = reste;
        if (!nom || !chemin) throw new CliError('Usage : aiw projet <nom> <chemin-du-dépôt>');
        return createProject(handle.db, nom, chemin);
      }

      case 'projets':
        return listProjects(handle.db);

      case 'import': {
        const [fichier] = reste;
        if (!fichier) throw new CliError('Usage : aiw import <fichier.json>');
        return importFile(handle.db, resolveProject(handle.db, projetDemande), fichier);
      }

      case 'contexte':
        return showContext(handle.db, resolveProject(handle.db, projetDemande));

      case 'agents':
        return showProviders(handle.db);

      case 'fournisseur': {
        const [id, adaptateur] = reste;
        if (!id || !adaptateur) {
          throw new CliError(
            `Usage : aiw fournisseur <id> <adaptateur>\n\n${showProviders(handle.db)}`,
          );
        }
        addProvider(handle.db, { id, adapter: adaptateur });
        return `Fournisseur « ${id} » déclaré.`;
      }

      case 'fournisseur-retirer': {
        const [id] = reste;
        if (!id) throw new CliError('Usage : aiw fournisseur-retirer <id>');
        removeProvider(handle.db, id);
        return `Fournisseur « ${id} » retiré.`;
      }

      case 'role': {
        const [role, id, ...replis] = reste;
        if (!role || !id) throw new CliError('Usage : aiw role <rôle> <id> [replis...]');
        if (!(RUN_ROLES as readonly string[]).includes(role)) {
          throw new CliError(`Rôle inconnu : « ${role} ». Connus : ${RUN_ROLES.join(', ')}.`);
        }
        assignRole(handle.db, { role: role as RunRole, provider: id, fallback: replis });
        return `Le rôle « ${role} » est confié à « ${id} ».`;
      }

      case 'juge-meme-editeur': {
        const [reponse] = reste;
        if (reponse !== 'oui' && reponse !== 'non') {
          throw new CliError('Usage : aiw juge-meme-editeur <oui|non>');
        }
        allowSameVendorForReview(handle.db, reponse === 'oui');
        return reponse === 'oui'
          ? 'Un même éditeur peut désormais implémenter et juger. Un agent qui relit sa propre production valide à peu près tout.'
          : 'Le juge doit à nouveau venir d’un autre éditeur que l’implémenteur.';
      }

      default:
        throw new CliError(`Commande inconnue : « ${commande} ».\n\n${AIDE}`);
    }
  } finally {
    handle.close();
  }
}

try {
  process.stdout.write(`${run(process.argv.slice(2))}\n`);
} catch (error) {
  const message = explain(error);

  // Une erreur qu'on ne sait pas expliquer est un bug : elle remonte avec sa
  // pile plutôt que d'être maquillée en message d'usage.
  if (!message) throw error;

  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
