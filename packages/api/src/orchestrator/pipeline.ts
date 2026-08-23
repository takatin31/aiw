import type { RunRole, TicketPhase } from '@aiw/core';
import type { GateResult } from '../execution/gates.js';
import { allPassed, fatalFailure, runGates, summarize, type WriteScope } from '../execution/gates.js';
import { changedFiles, commitAll, diffText } from '../execution/git.js';
import type { AgentProvider } from '../providers/types.js';
import { lireDemandes, type Demande } from './requests.js';
import {
  correctionPrompt,
  implementPrompt,
  judgePrompt,
  parseVerdict,
  specPrompt,
  type TicketBrief,
  type Verdict,
} from './prompts.js';

/**
 * L'enchaînement d'un ticket : spec → contrôles → implémentation → contrôles → juge.
 *
 * Trois règles gouvernent tout ce qui suit :
 *
 * 1. Ce qui se vérifie mécaniquement n'est jamais demandé à un agent.
 * 2. Un échec de PÉRIMÈTRE arrête net. Ce n'est pas un bug à réparer mais une
 *    règle contournée : renvoyer l'agent « corriger » lui demanderait de mieux
 *    s'y prendre la prochaine fois.
 * 3. Le juge n'est jamais l'auteur, et cela se vérifie sur le VENDOR — deux
 *    comptes d'un même éditeur servent le même modèle.
 */

/** Au-delà, on arrête : un agent qui échoue trois fois ne trouvera pas au quatrième. */
export const MAX_CORRECTIONS = 3;

export interface PipelineTicket extends TicketBrief {
  id: string;
  kind: string;
}

export interface PipelineConfig {
  commands: Partial<Record<'tests' | 'typecheck' | 'build' | 'lint', string>>;
  protectedPaths: string[];
  writeScope?: WriteScope | undefined;
  gateTimeoutMs?: number | undefined;
  agentTimeoutMs?: number | undefined;
}

export interface PipelineDeps {
  worktreePath: string;
  /** Commit de départ du ticket. */
  baseCommit: string;
  providerFor: (role: RunRole) => Promise<AgentProvider>;
  config: PipelineConfig;
  /** Journalise un run et rend son identifiant, pour rattacher gates et verdict. */
  onRunStart?: ((role: RunRole, provider: AgentProvider, attempt: number) => void) | undefined;
  onRunEnd?: ((role: RunRole, ok: boolean, error: string | null) => void) | undefined;
  onGates?: ((phase: RunRole, results: GateResult[]) => void) | undefined;
  onActivity?: ((text: string) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export type PipelineOutcome =
  | { phase: Extract<TicketPhase, 'done'>; verdict: Verdict; headCommit: string | null }
  | {
      phase: Extract<TicketPhase, 'needs_human' | 'blocked'>;
      /** Ce qui bloque, en une phrase qui dit quoi faire. */
      holdReason: string;
      verdict?: Verdict | undefined;
      /**
       * Les questions qu'un agent a déposées avant de s'arrêter.
       *
       * Elles deviennent des messages du fil : c'est là que l'humain répond, et
       * la réponse repart dans le prompt du run suivant.
       */
      demandes?: Demande[] | undefined;
    };

export class ProviderExhausted extends Error {
  constructor(readonly providerId: string) {
    super(`Le fournisseur « ${providerId} » n'a plus de quota.`);
    this.name = 'ProviderExhausted';
  }
}

/**
 * Fait travailler un agent et remonte un épuisement de quota comme tel.
 *
 * Un quota vide n'est pas un échec du ticket : le rabattre sur « l'agent n'a
 * pas réussi » ferait consommer les trois tentatives pour rien, puis
 * accuserait le travail.
 */
async function faireTravailler(
  provider: AgentProvider,
  role: RunRole,
  prompt: string,
  deps: PipelineDeps,
  allowWrite: boolean,
): Promise<string> {
  const result = await provider.execute(
    {
      role,
      prompt,
      worktreePath: deps.worktreePath,
      allowWrite,
      ...(deps.config.agentTimeoutMs !== undefined
        ? { timeoutMs: deps.config.agentTimeoutMs }
        : {}),
    },
    deps.onActivity ? (a) => deps.onActivity?.(a.text) : undefined,
    deps.signal,
  );

  if (result.exhausted) throw new ProviderExhausted(provider.id);
  if (!result.ok) throw new Error(result.error ?? 'échec sans message');

  return result.text;
}

/**
 * Le motif d'arrêt quand un agent attend une réponse.
 *
 * Il nomme la question plutôt que de dire « une décision est attendue » : la
 * liste d'attention n'affiche que cette première ligne, et « une décision est
 * attendue » obligerait à ouvrir le ticket pour savoir laquelle.
 */
function arretPourDecision(demandes: Demande[]): string {
  const première = demandes[0]!;
  const reste = demandes.length > 1 ? ` (et ${demandes.length - 1} autre(s))` : '';

  return (
    `${première.question}${reste}

` +
    "L'agent s'est arrêté sur ce choix plutôt que de le trancher seul. " +
    'Réponds dans le fil du ticket, puis remets-le en file : ta réponse repartira ' +
    'dans son prompt.'
  );
}

export async function runPipeline(
  ticket: PipelineTicket,
  deps: PipelineDeps,
): Promise<PipelineOutcome> {
  const { config } = deps;

  // ── Phase SPEC ────────────────────────────────────────────────────────────
  const specProvider = await deps.providerFor('spec');
  deps.onRunStart?.('spec', specProvider, 1);

  try {
    await faireTravailler(specProvider, 'spec', specPrompt(ticket), deps, true);
    deps.onRunEnd?.('spec', true, null);
  } catch (error) {
    if (error instanceof ProviderExhausted) throw error;
    deps.onRunEnd?.('spec', false, (error as Error).message);

    return {
      phase: 'needs_human',
      holdReason: `La phase spec a échoué : ${(error as Error).message}\n\nRelance le ticket, ou précise ses intentions de test.`,
    };
  }

  const demandesSpec = lireDemandes(deps.worktreePath);
  if (demandesSpec.probleme) {
    return { phase: 'needs_human', holdReason: demandesSpec.probleme };
  }
  if (demandesSpec.demandes.length > 0) {
    return {
      phase: 'needs_human',
      holdReason: arretPourDecision(demandesSpec.demandes),
      demandes: demandesSpec.demandes,
    };
  }

  // Le travail de spec est figé ici. C'est ce commit — et non le départ du
  // ticket — qui sert de référence aux fichiers protégés : comparer au départ
  // ferait échouer spec sur les tests qu'elle vient elle-même d'écrire.
  const baselineProtégée = (await commitAll(deps.worktreePath, `spec ${ticket.reference}`)) ?? deps.baseCommit;

  // On ne lance PAS les tests ici : ils doivent échouer, le code n'existe pas
  // encore. Seul le périmètre est vérifié — spec ne doit avoir touché que des
  // tests.
  const gatesSpec = await runGates({
    worktreePath: deps.worktreePath,
    baseline: deps.baseCommit,
    commands: {},
    protectedPaths: [],
    ...(config.writeScope ? { writeScope: config.writeScope } : {}),
    ...(config.gateTimeoutMs !== undefined ? { timeoutMs: config.gateTimeoutMs } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  deps.onGates?.('spec', gatesSpec);

  const périmètreSpec = fatalFailure(gatesSpec);
  if (périmètreSpec) {
    return {
      phase: 'needs_human',
      holdReason: `La phase spec est sortie du périmètre.\n\n${périmètreSpec.detail}\n\nÉlargis le périmètre d'écriture du projet, ou reprends le ticket.`,
    };
  }

  // ── Phase IMPLEMENT, avec ses corrections ────────────────────────────────
  let gates: GateResult[] = [];
  let prompt = implementPrompt(ticket);

  for (let tentative = 1; tentative <= MAX_CORRECTIONS + 1; tentative += 1) {
    const provider = await deps.providerFor('implement');
    deps.onRunStart?.('implement', provider, tentative);

    try {
      await faireTravailler(provider, 'implement', prompt, deps, true);
      deps.onRunEnd?.('implement', true, null);
    } catch (error) {
      if (error instanceof ProviderExhausted) throw error;
      deps.onRunEnd?.('implement', false, (error as Error).message);

      return {
        phase: 'needs_human',
        holdReason: `L'implémentation a échoué : ${(error as Error).message}\n\nRelance depuis l'implémentation quand la cause est levée.`,
      };
    }

    // Avant les contrôles : un agent qui s'est arrêté sur une question n'a pas
    // fini son travail, et lancer les tests dessus ne dirait rien d'utile.
    const demandes = lireDemandes(deps.worktreePath);
    if (demandes.probleme) {
      return { phase: 'needs_human', holdReason: demandes.probleme };
    }
    if (demandes.demandes.length > 0) {
      return {
        phase: 'needs_human',
        holdReason: arretPourDecision(demandes.demandes),
        demandes: demandes.demandes,
      };
    }

    gates = await runGates({
      worktreePath: deps.worktreePath,
      baseline: baselineProtégée,
      commands: config.commands,
      protectedPaths: config.protectedPaths,
      ...(config.writeScope ? { writeScope: config.writeScope } : {}),
      ...(config.gateTimeoutMs !== undefined ? { timeoutMs: config.gateTimeoutMs } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    deps.onGates?.('implement', gates);

    // Une règle contournée ne se corrige pas : on arrête, et on le dit.
    const fatal = fatalFailure(gates);
    if (fatal) {
      return {
        phase: 'needs_human',
        holdReason: `${fatal.detail}\n\nCe contrôle ne repart jamais en correction automatique : il signale une règle contournée, pas un bug. Reprends le ticket, ou ajuste le périmètre du projet.`,
      };
    }

    if (allPassed(gates)) break;

    if (tentative > MAX_CORRECTIONS) {
      return {
        phase: 'needs_human',
        holdReason: `Les contrôles échouent encore après ${MAX_CORRECTIONS} corrections.\n\n${summarize(gates)}\n\nReprends le ticket à la main, ou revois ses critères.`,
      };
    }

    prompt = correctionPrompt(ticket, gates, tentative, MAX_CORRECTIONS);
  }

  // ── Phase JUGE ───────────────────────────────────────────────────────────
  const headCommit = await commitAll(deps.worktreePath, `${ticket.reference} ${ticket.title}`);
  const diff = await diffText(deps.worktreePath, deps.baseCommit);

  if (diff.trim().length === 0 && (await changedFiles(deps.worktreePath, deps.baseCommit)).length === 0) {
    // Rien n'a changé : les contrôles sont verts parce qu'ils l'étaient déjà.
    return {
      phase: 'needs_human',
      holdReason:
        "L'agent n'a modifié aucun fichier. Les contrôles sont verts parce qu'ils l'étaient déjà, pas parce que le travail est fait.\n\nVérifie que le ticket demande bien quelque chose d'absent.",
    };
  }

  const judge = await deps.providerFor('review');
  deps.onRunStart?.('review', judge, 1);

  let verdict: Verdict;
  try {
    // `allowWrite: false` : un juge qui répare ce qu'il devait évaluer rendrait
    // son propre verdict vide de sens.
    const réponse = await faireTravailler(judge, 'review', judgePrompt(ticket, diff), deps, false);
    verdict = parseVerdict(réponse);
    deps.onRunEnd?.('review', true, null);
  } catch (error) {
    if (error instanceof ProviderExhausted) throw error;
    deps.onRunEnd?.('review', false, (error as Error).message);

    return {
      phase: 'needs_human',
      holdReason: `Le jugement a échoué : ${(error as Error).message}\n\nLe travail est conservé. Relance depuis le jugement.`,
    };
  }

  if (verdict.verdict === 'rejected') {
    const critères = verdict.unmetCriteria.length > 0 ? ` (critères ${verdict.unmetCriteria.join(', ')})` : '';

    return {
      phase: 'needs_human',
      holdReason: `Le juge a rejeté le travail${critères} :\n\n${verdict.reason}\n\nLe travail est conservé dans sa branche. Reprends le ticket, ou relance l'implémentation.`,
      verdict,
    };
  }

  return { phase: 'done', verdict, headCommit };
}
