import { eq } from 'drizzle-orm';
import type { TicketPhase } from '@aiw/core';
import type { Db } from '../db/client.js';
import { projects, tickets } from '../db/schema.js';
import { readStack, summarizeTree, trackedFiles, type RepoStack, type RepoTree } from './repo.js';

/**
 * Le contexte projet remis au chat qui cadre.
 *
 * Le cadrage se fait hors de l'outil (ADR-0002), donc dans une fenêtre qui ne
 * connaît ni le dépôt ni ce qui a déjà été fait. Sans ce texte, elle produit des
 * tickets contre un projet imaginaire : des références déjà prises, du travail
 * déjà livré, des chemins qui n'existent pas.
 *
 * Tout est DÉRIVÉ — du dépôt et de la base, jamais saisi. Un contexte écrit à la
 * main se périmerait sans prévenir, et un contexte faux est pire que pas de
 * contexte.
 */

export interface ContextTicket {
  reference: string;
  phase: TicketPhase;
  title: string;
}

export interface ProjectContext {
  projectName: string;
  repoPath: string;
  generatedAt: Date;
  stack: RepoStack;
  tree: RepoTree;
  tickets: ContextTicket[];
}

/**
 * Exemple de lot, inclus tel quel dans le contexte.
 *
 * Un test le passe au vrai lecteur de contrat : si le contrat change sans que
 * cet exemple suive, la suite casse. C'est ce qui empêche le contexte de
 * distribuer un format que l'outil ne sait plus lire.
 */
export const EXAMPLE_BATCH = `{
  "project": "<nom du projet ci-dessus>",
  "tickets": [
    {
      "ref": "XX-1",
      "title": "Titre actionnable",
      "kind": "code",
      "description": "Contexte, contraintes, hors-périmètre.",
      "acceptance_criteria": [
        "ce qu'on doit pouvoir observer une fois le travail fait",
        "un deuxième comportement vérifiable"
      ],
      "test_intentions": ["ce qu'il faudrait tester, en français"],
      "depends_on": [],
      "priority": 100
    }
  ]
}`;

/** L'ordre d'affichage : ce qui bouge d'abord, ce qui est classé ensuite. */
const PHASE_ORDER: TicketPhase[] = [
  'implement',
  'verify',
  'ready',
  'spec',
  'needs_human',
  'blocked',
  'done',
];

export function collectContext(db: Db, projectId: string): ProjectContext {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).all()[0];
  if (!project) throw new Error(`projet inconnu : ${projectId}`);

  const files = trackedFiles(project.repoPath);

  const rows = db
    .select({ reference: tickets.reference, phase: tickets.phase, title: tickets.title })
    .from(tickets)
    .where(eq(tickets.projectId, projectId))
    .all();

  rows.sort((a, b) => {
    const order = PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase);
    return order !== 0 ? order : a.reference.localeCompare(b.reference, 'fr', { numeric: true });
  });

  return {
    projectName: project.name,
    repoPath: project.repoPath,
    generatedAt: new Date(),
    stack: readStack(project.repoPath),
    tree: summarizeTree(files),
    tickets: rows,
  };
}

function renderTree(tree: RepoTree): string[] {
  if (tree.lines.length === 0) return ['(dépôt vide)'];

  const largeur = Math.max(...tree.lines.map((line) => line.path.length)) + 2;

  return tree.lines.map((line) => {
    const nom = line.path === '.' ? '(racine)' : `${line.path}/`;
    return `${nom.padEnd(largeur)} ${line.files} fichier${line.files > 1 ? 's' : ''}`;
  });
}

function renderTickets(list: ContextTicket[]): string[] {
  if (list.length === 0) {
    return ['Aucun ticket pour l’instant : les références sont toutes libres.'];
  }

  const rows = [
    '| réf | phase | titre |',
    '|---|---|---|',
    ...list.map((t) => `| ${t.reference} | ${t.phase} | ${t.title} |`),
  ];

  return [
    ...rows,
    '',
    `**Références déjà prises** : ${list.map((t) => t.reference).join(', ')}.`,
    "N'en réutilise aucune pour un nouveau ticket. Réemployer une référence " +
      'existante met à jour le ticket correspondant, et ne le fait que s’il est ' +
      'encore en phase `spec`.',
  ];
}

export function renderContext(context: ProjectContext): string {
  const { stack } = context;

  const sections: string[] = [
    `# Contexte projet — ${context.projectName}`,
    '',
    `Généré le ${context.generatedAt.toISOString().slice(0, 10)} à partir du dépôt et de la base.`,
    "Ne pas éditer à la main : ce texte est régénéré, toute correction serait perdue.",
    '',
    '## Dépôt',
    '',
    `- chemin : \`${context.repoPath}\``,
    `- ${context.tree.totalFiles} fichiers suivis par git`,
  ];

  if (stack.packageName) sections.push(`- paquet : \`${stack.packageName}\``);
  if (stack.workspaces.length > 0) {
    sections.push(`- monorepo : ${stack.workspaces.map((w) => `\`${w}\``).join(', ')}`);
  }

  if (stack.dependencies.length > 0) {
    sections.push('', '## Dépendances', '', stack.dependencies.map((d) => `\`${d}\``).join(', '));
  }

  const scripts = Object.entries(stack.scripts);
  if (scripts.length > 0) {
    sections.push(
      '',
      '## Commandes disponibles',
      '',
      // Les intentions de test doivent viser ce qui existe vraiment : citer une
      // commande absente produirait des tickets invérifiables.
      ...scripts.map(([nom, commande]) => `- \`npm run ${nom}\` — \`${commande}\``),
    );
  }

  sections.push('', '## Arborescence', '', '```', ...renderTree(context.tree), '```');
  sections.push('', '## Tickets déjà connus', '', ...renderTickets(context.tickets));

  sections.push(
    '',
    '## Produire un lot',
    '',
    'Réponds avec un seul bloc JSON de cette forme :',
    '',
    '```json',
    EXAMPLE_BATCH,
    '```',
    '',
    'Deux règles qui font refuser un lot entier :',
    '',
    "- un ticket `code` DOIT avoir des critères d'acceptation — sans eux, rien ne " +
      'permet de vérifier le travail ;',
    '- les intentions de test sont du texte en français, **jamais du code** — écrites ' +
      'sans voir le dépôt, des tests réels ne compileraient contre rien.',
    '',
    'Le format complet est décrit dans `docs/04_CONTRAT_IMPORT.md`.',
    '',
  );

  return sections.join('\n');
}

/** Contexte prêt à coller dans un chat. */
export function generateContext(db: Db, projectId: string): string {
  return renderContext(collectContext(db, projectId));
}
