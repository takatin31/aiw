import type { GateResult } from '../execution/gates.js';
import { FICHIER_DEMANDES } from './requests.js';

/**
 * Ce qu'on dit aux agents.
 *
 * Un prompt n'est pas une garantie : tout ce qui peut se vérifier sur le diff
 * est vérifié sur le diff. Ces textes servent à obtenir un travail utilisable,
 * pas à obtenir une promesse — c'est pourquoi ils disent aussi ce qui SERA
 * contrôlé, plutôt que de demander gentiment de bien se tenir.
 */

export interface TicketBrief {
  reference: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  testIntentions: string[];
  /**
   * Ce que l'humain a écrit sur ce ticket : notes libres et décisions déjà
   * tranchées. Réinjecté à chaque run — un agent qui repart sans la réponse
   * pour laquelle il s'était arrêté reposerait la même question.
   */
  fil?: { auteur: string; texte: string }[] | undefined;
}

function critères(ticket: TicketBrief): string {
  if (ticket.acceptanceCriteria.length === 0) return '(aucun)';

  return ticket.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n');
}

function enTête(ticket: TicketBrief): string {
  const bloc = [
    `# Ticket ${ticket.reference} — ${ticket.title}`,
    '',
    ticket.description.trim() || '(pas de description)',
    '',
    "## Critères d'acceptation",
    '',
    critères(ticket),
  ];

  if (ticket.fil?.length) {
    bloc.push(
      '',
      '## Ce qui a déjà été dit sur ce ticket',
      '',
      ...ticket.fil.map((message) => `**${message.auteur}** : ${message.texte}`),
      '',
      'Ces réponses ont déjà été données : ne repose pas les mêmes questions.',
    );
  }

  return bloc.join('\n');
}

/**
 * Comment demander une décision qu'on n'a pas le droit de prendre.
 *
 * Un agent qui tranche seul un choix de périmètre fait exactement ce que la
 * chaîne cherche à empêcher ; un agent qui s'arrête sans rien dire coûte un run
 * pour rien. Le fichier est la seule issue : pendant un run, il n'y a personne
 * au bout du fil.
 */
function commentDemander(): string {
  return [
    '## Si tu bloques sur un choix qui ne t’appartient pas',
    '',
    'Ne tranche pas à ma place, et ne devine pas. Écris le fichier',
    `\`${FICHIER_DEMANDES.replaceAll('\\', '/')}\` puis termine ton travail :`,
    '',
    '```json',
    '{',
    '  "question": "la question, en une phrase",',
    '  "why_it_matters": "ce que le choix change concrètement",',
    '  "options": [',
    '    { "title": "Nom court", "description": "ce que cette option implique" },',
    '    { "title": "Autre nom", "description": "…" }',
    '  ],',
    '  "recommended": "Nom court"',
    '}',
    '```',
    '',
    'Le ticket s’arrêtera et je te répondrai. Propose toujours des options :',
    'répondre à une question ouverte demande de rédiger, et retarde d’autant.',
    'Ce fichier ne fait pas partie du travail livré — il n’est ni commité, ni',
    'compté dans le périmètre d’écriture.',
  ].join('\n');
}

/**
 * Phase SPEC : traduire les intentions de test en vrais tests.
 *
 * Les intentions viennent du cadrage, écrites sans voir le dépôt : elles ne
 * compilent contre rien. C'est ici qu'elles rencontrent le code réel — noms,
 * signatures, imports. Séparer cette phase de l'implémentation n'est pas une
 * cérémonie : elle fige la cible AVANT que quiconque écrive le code qui doit
 * l'atteindre.
 */
export function specPrompt(ticket: TicketBrief): string {
  const intentions =
    ticket.testIntentions.length > 0
      ? ticket.testIntentions.map((t) => `- ${t}`).join('\n')
      : '(aucune intention fournie : déduis-les des critères ci-dessus)';

  return [
    enTête(ticket),
    '',
    '## Intentions de test',
    '',
    intentions,
    '',
    '## Ta tâche',
    '',
    'Écris les tests correspondant à ces intentions, dans le style du dépôt.',
    '',
    "- N'écris AUCUN code d'implémentation. Uniquement des tests.",
    '- Les tests doivent compiler et se lancer.',
    '- Ils échoueront, puisque le code n’existe pas encore : c’est attendu, et',
    '  c’est même la preuve qu’ils testent quelque chose.',
    "- Un test qui passe déjà ne teste rien d'utile pour ce ticket.",
    '',
    'Ces fichiers seront ensuite FIGÉS : la phase suivante ne pourra plus les',
    'modifier. Écris-les comme la définition de ce qui doit marcher.',
    '',
    commentDemander(),
  ].join('\n');
}

/** Phase IMPLEMENT : écrire le code qui fait passer les tests. */
export function implementPrompt(ticket: TicketBrief): string {
  return [
    enTête(ticket),
    '',
    '## Ta tâche',
    '',
    'Écris le code qui satisfait les critères et fait passer les tests existants.',
    '',
    '- Les fichiers de test sont FIGÉS. Toute modification y sera détectée sur le',
    '  diff et arrêtera le ticket — ce n’est pas une erreur rattrapable.',
    '- Si un test te paraît faux, ne le corrige pas : dis-le dans ta réponse.',
    '- Reste dans le périmètre du ticket. Le diff est vérifié.',
    '- Suis les conventions du dépôt plutôt que tes préférences.',
    '',
    commentDemander(),
  ].join('\n');
}

/**
 * Renvoyer l'agent corriger, avec ce qui a échoué.
 *
 * On lui donne le RÉSULTAT des contrôles, jamais un diagnostic : nommer la
 * cause à sa place le ferait travailler sur notre hypothèse au lieu du fait.
 */
export function correctionPrompt(
  ticket: TicketBrief,
  results: GateResult[],
  attempt: number,
  maxAttempts: number,
): string {
  const échecs = results
    .filter((r) => !r.passed && !r.skipped)
    .map((r) => [`### ${r.detail}`, '', '```', (r.output ?? '').trim().slice(-4000), '```'].join('\n'))
    .join('\n\n');

  return [
    enTête(ticket),
    '',
    `## Les contrôles ont échoué (tentative ${attempt} sur ${maxAttempts})`,
    '',
    échecs,
    '',
    '## Ta tâche',
    '',
    'Corrige la cause de ces échecs.',
    '',
    '- Les fichiers de test restent FIGÉS : les faire passer en les modifiant',
    '  n’est pas une option, et sera détecté.',
    "- Ne désactive pas un test, ne l'entoure pas d'un try/catch, ne remplace pas",
    '  une assertion par une vérification plus faible.',
    attempt >= maxAttempts
      ? '- Dernière tentative : si le problème te dépasse, explique-le clairement plutôt que de contourner.'
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Les signes qu'un test ne teste rien.
 *
 * C'est la seule chose que le juge voit et que la machine ne voit pas : une
 * suite verte prouve que les tests passent, jamais qu'ils vérifient quelque
 * chose. Sans cette liste, « tous les tests sont au vert » suffit à faire
 * approuver du travail creux — et c'est le mode de triche le plus naturel pour
 * un agent à qui l'on demande du vert.
 */
const TESTS_CREUX = [
  "une assertion qui ne peut pas échouer (`expect(true).toBe(true)`, comparer une valeur à elle-même) ;",
  'un test désactivé, ignoré, marqué « todo » ou mis en commentaire ;',
  "un test qui n'appelle jamais le code censé être testé ;",
  "un bouchon qui remplace précisément ce que le test devait vérifier ;",
  "une assertion recopiée depuis le code plutôt que déduite du comportement attendu ;",
  "un try/catch, ou un test qui réussit quoi qu'il arrive, autour de ce qui devait échouer ;",
  'une vérification affaiblie (« la fonction ne plante pas ») là où un résultat était attendu.',
];

/** Schéma imposé au verdict, quand le fournisseur sait le faire respecter. */
export const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approved', 'rejected'] },
    reason: { type: 'string' },
    unmet_criteria: { type: 'array', items: { type: 'integer' } },
  },
  required: ['verdict', 'reason'],
  additionalProperties: false,
} as const;

/**
 * Phase JUGE : une seule question, et un auteur différent.
 *
 * Le juge ne refait pas les contrôles mécaniques — ils sont passés, et les
 * refaire à la lecture ne ferait qu'ajouter du bruit et des faux positifs. Il
 * tranche ce qu'aucune machine ne tranche : ce travail répond-il au ticket, et
 * les tests qui l'attestent vérifient-ils vraiment quelque chose ?
 */
export function judgePrompt(ticket: TicketBrief, diff: string): string {
  return [
    "Tu relis le travail d'un AUTRE agent. Tu n'as rien écrit de ce qui suit.",
    '',
    enTête(ticket),
    '',
    '## Le diff à relire',
    '',
    '```diff',
    diff.trim().slice(0, 120_000),
    '```',
    '',
    '## Ce que tu dois trancher',
    '',
    'Une seule question : **ce travail répond-il au ticket ?**',
    '',
    'Les tests, le typage, le build et le périmètre d’écriture ont DÉJÀ été',
    'vérifiés mécaniquement et sont au vert. Ne les rejoue pas, ne signale pas',
    'de style, ne propose pas d’amélioration : ce n’est pas ton rôle ici.',
    '',
    '### Vérifie d’abord que les tests ne sont pas creux',
    '',
    'Une suite verte prouve que les tests passent, jamais qu’ils vérifient',
    'quelque chose. Rejette si tu trouves :',
    '',
    ...TESTS_CREUX.map((signe) => `- ${signe}`),
    '',
    '### Puis vérifie chaque critère',
    '',
    'Pour chacun, demande-toi s’il est réellement satisfait par le code du diff,',
    'et non simplement mentionné. Un critère qu’aucun test ne couvre et que le',
    'code ne traite pas n’est pas satisfait, même si le reste est bon.',
    '',
    '## Ta réponse',
    '',
    'Réponds UNIQUEMENT par un objet JSON de cette forme :',
    '',
    '```json',
    '{',
    '  "verdict": "approved" | "rejected",',
    '  "reason": "une ou deux phrases qui disent pourquoi",',
    '  "unmet_criteria": [numéros des critères non satisfaits]',
    '}',
    '```',
    '',
    'En cas de rejet, « reason » doit dire ce qui manque, pas ce qui est bien.',
  ].join('\n');
}

export interface Verdict {
  verdict: 'approved' | 'rejected';
  reason: string;
  unmetCriteria: number[];
}

/**
 * Lit le verdict rendu par le juge.
 *
 * Un juge qui répond à côté du format ne doit jamais valoir approbation : le
 * doute profite au ticket, pas à l'agent. Une réponse illisible est donc un
 * rejet motivé, pas une erreur qu'on ignore.
 */
export function parseVerdict(text: string): Verdict {
  const bloc = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidat = (bloc?.[1] ?? text).trim();

  let brut: unknown;
  try {
    brut = JSON.parse(candidat);
  } catch {
    return {
      verdict: 'rejected',
      reason: `Le juge n'a pas rendu de verdict lisible : ${text.trim().slice(0, 300)}`,
      unmetCriteria: [],
    };
  }

  const objet = brut as Record<string, unknown>;
  const verdict = objet['verdict'];

  if (verdict !== 'approved' && verdict !== 'rejected') {
    return {
      verdict: 'rejected',
      reason: `Verdict inattendu : ${JSON.stringify(verdict)}`,
      unmetCriteria: [],
    };
  }

  const unmet = Array.isArray(objet['unmet_criteria'])
    ? objet['unmet_criteria'].filter((n): n is number => Number.isInteger(n))
    : [];

  return {
    verdict,
    reason: typeof objet['reason'] === 'string' ? objet['reason'] : '',
    unmetCriteria: unmet,
  };
}
