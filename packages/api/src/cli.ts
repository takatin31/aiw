import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openDatabase, type Database$ } from './db/client.js';
import { tickets } from './db/schema.js';
import {
  CliError,
  createProject,
  explain,
  importFile,
  listProjects,
  resolveProject,
  showContext,
  showProviders,
  definirCommande,
  mettreEnFile,
  protegerChemins,
} from './cli/commands.js';
import { Scheduler } from './orchestrator/scheduler.js';
import { ProviderRegistry } from './providers/registry.js';
import { ExhaustionStore } from './providers/exhaustion.js';
import { loadProviders, loadProvidersConfig } from './config/store.js';
import { createServer } from './http/server.js';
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

  aiw commande <contrôle> "<cmd>"       configure un contrôle mécanique
  aiw proteger "<motif>" [...]          fige des fichiers après la phase spec
  aiw ready <réf>                       met un ticket en file — LA décision humaine
  aiw lancer [--une-passe]              démarre l'ordonnanceur
  aiw serveur [--port 4319]             sert l'API, ordonnanceur compris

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

/**
 * Démarre l'ordonnanceur et rend la main quand il n'a plus rien à faire.
 *
 * L'activité est écrite au fil de l'eau : un processus qui travaille en
 * silence pendant vingt minutes est indiscernable d'un processus bloqué.
 */
async function lancer(handle: Database$, unePasse: boolean): Promise<string> {
  const project = resolveProject(handle.db);
  const registry = new ProviderRegistry(new ExhaustionStore(handle.db));
  for (const provider of loadProviders(handle.db)) registry.register(provider);

  const config = loadProvidersConfig(handle.db);
  registry.validate(config);

  const scheduler = new Scheduler({
    db: handle.db,
    projectId: project.id,
    registry,
    providersConfig: config,
    worktreeRoot: resolve('.aiw/worktrees'),
    pollMs: 2_000,
  });

  process.stdout.write(`Ordonnanceur démarré sur « ${project.name} ».\n`);
  await scheduler.start();

  let dernierMotif: string | null = null;
  const phases = new Map<string, string>();

  for (;;) {
    await new Promise((r) => setTimeout(r, 1_000));

    // Sans ce suivi, un ticket qui traverse la chaîne pendant vingt minutes
    // n'écrit pas une ligne, et le terminal est indiscernable d'un processus
    // bloqué. C'est le premier réflexe : « est-ce que ça tourne encore ? »
    for (const ticket of handle.db.select().from(tickets).all()) {
      const connue = phases.get(ticket.reference);
      if (connue !== ticket.phase) {
        phases.set(ticket.reference, ticket.phase);
        if (connue !== undefined) {
          process.stdout.write(`${ticket.reference} : ${connue} → ${ticket.phase}\n`);
        }
      }
    }

    const motif = scheduler.idleReason;
    if (motif !== dernierMotif) {
      dernierMotif = motif;
      if (motif) process.stdout.write(`En attente : ${motif}\n`);
    }

    if (unePasse && scheduler.enVol === 0 && motif !== null) break;
  }

  await scheduler.stop();
  return 'Ordonnanceur arrêté.';
}

/**
 * Sert l'API, et fait tourner l'ordonnanceur avec elle.
 *
 * Les deux vont ensemble : une interface qui afficherait un état sans que rien
 * n'avance serait un tableau de bord de voiture à l'arrêt.
 */
async function serveur(handle: Database$, port: number): Promise<string> {
  const project = resolveProject(handle.db);
  const registry = new ProviderRegistry(new ExhaustionStore(handle.db));
  for (const provider of loadProviders(handle.db)) registry.register(provider);

  const config = loadProvidersConfig(handle.db);
  registry.validate(config);

  const scheduler = new Scheduler({
    db: handle.db,
    projectId: project.id,
    registry,
    providersConfig: config,
    worktreeRoot: resolve('.aiw/worktrees'),
    pollMs: 2_000,
  });

  const app = createServer({ db: handle.db, projectId: project.id, scheduler });

  await scheduler.start();
  await app.listen({ port, host: '127.0.0.1' });

  process.stdout.write(`API sur http://127.0.0.1:${port} — projet « ${project.name} ».\n`);
  process.stdout.write('Ctrl+C pour arrêter.\n');

  // L'ordre compte : on ferme d'abord la porte d'entrée, puis on attend ce qui
  // travaille encore. L'inverse laisserait arriver une action sur un
  // ordonnanceur déjà arrêté.
  await new Promise<void>((resolve) => {
    const arreter = () => {
      void app
        .close()
        .then(() => scheduler.stop())
        .then(() => resolve());
    };

    process.once('SIGINT', arreter);
    process.once('SIGTERM', arreter);
  });

  return 'Serveur arrêté.';
}

async function run(argv: string[]): Promise<string> {
  const args = [...argv];
  const projetDemande = takeOption(args, 'projet');
  const base = takeOption(args, 'db') ?? '.aiw/aiw.db';

  const [commande, ...reste] = args;
  if (!commande || commande === '--help' || commande === '-h') return AIDE;

  const handle = open(base);

  // `lancer` tient le processus : il ne peut pas fermer la base en sortant du
  // bloc, contrairement à toutes les autres commandes.
  if (commande === 'serveur') {
    const port = Number(takeOption(reste, 'port') ?? 4319);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      handle.close();
      throw new CliError('Le port doit être un entier entre 1 et 65535.');
    }

    try {
      return await serveur(handle, port);
    } finally {
      handle.close();
    }
  }

  if (commande === 'lancer') {
    try {
      return await lancer(handle, reste.includes('--une-passe'));
    } finally {
      handle.close();
    }
  }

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

      case 'ready': {
        const [reference] = reste;
        if (!reference) throw new CliError('Usage : aiw ready <réf>');
        return mettreEnFile(handle.db, resolveProject(handle.db, projetDemande), reference);
      }

      case 'commande': {
        const [gate, ...cmd] = reste;
        if (!gate || cmd.length === 0) {
          throw new CliError('Usage : aiw commande <contrôle> "<cmd>"');
        }
        return definirCommande(
          handle.db,
          resolveProject(handle.db, projetDemande),
          gate,
          cmd.join(' '),
        );
      }

      case 'proteger': {
        if (reste.length === 0) throw new CliError('Usage : aiw proteger "<motif>" [...]');
        return protegerChemins(handle.db, resolveProject(handle.db, projetDemande), reste);
      }

      default:
        throw new CliError(`Commande inconnue : « ${commande} ».\n\n${AIDE}`);
    }
  } finally {
    handle.close();
  }
}

try {
  process.stdout.write(`${await run(process.argv.slice(2))}\n`);
} catch (error) {
  const message = explain(error);

  // Une erreur qu'on ne sait pas expliquer est un bug : elle remonte avec sa
  // pile plutôt que d'être maquillée en message d'usage.
  if (!message) throw error;

  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
