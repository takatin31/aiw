import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { RunRole, TicketPhase } from '@aiw/core';
import type { Db } from '../db/client.js';
import {
  comments,
  events,
  gates as gatesTable,
  projects,
  runs,
  tickets,
  verdicts,
} from '../db/schema.js';
import type { GateResult } from '../execution/gates.js';
import {
  addWorktree,
  archiveBranch,
  branchExists,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
  samePath,
} from '../execution/git.js';
import { ExhaustionStore } from '../providers/exhaustion.js';
import type { ProviderLock } from '../providers/lock.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AgentProvider, ProvidersConfig } from '../providers/types.js';
import { ProviderExhausted, runPipeline, type PipelineTicket } from './pipeline.js';
import { formaterDemande } from './requests.js';

/**
 * Faire passer UN ticket dans la chaîne, et en garder la trace.
 *
 * Le pipeline ne connaît ni la base ni les fournisseurs : il reçoit de quoi
 * travailler et rend un résultat. C'est ici que tout se branche — le worktree,
 * le verrou par compte, l'épuisement des quotas, et l'écriture de ce qui s'est
 * passé.
 */

export interface ExecuteOptions {
  db: Db;
  ticketId: string;
  registry: ProviderRegistry;
  providersConfig: ProvidersConfig;
  lock: ProviderLock;
  /** Où vivent les espaces de travail. Hors du dépôt piloté. */
  worktreeRoot: string;
  signal?: AbortSignal | undefined;
  onActivity?: ((text: string) => void) | undefined;
}

export interface ExecuteResult {
  phase: TicketPhase;
  holdReason: string | null;
}

function journaliser(
  db: Db,
  projectId: string,
  ticketId: string | null,
  type: string,
  payload: Record<string, unknown> = {},
): void {
  db.insert(events)
    .values({ projectId, ...(ticketId ? { ticketId } : {}), type, payload })
    .run();
}

/**
 * Enveloppe un fournisseur du verrou de son compte.
 *
 * Le verrou porte sur l'instance parce qu'un quota est par compte : deux runs
 * sur le même abonnement le vident deux fois plus vite. Les demandes sont mises
 * en file, jamais rejetées — un ticket qui attend son tour finit par partir.
 */
function sousVerrou(provider: AgentProvider, lock: ProviderLock, label: string): AgentProvider {
  return {
    ...provider,
    capabilities: () => provider.capabilities(),
    health: () => provider.health(),
    execute: (task, sink, signal) =>
      lock.run(provider.id, label, () => provider.execute(task, sink, signal)),
  };
}

export async function executeTicket(options: ExecuteOptions): Promise<ExecuteResult> {
  const { db, ticketId } = options;

  const ticket = db.select().from(tickets).where(eq(tickets.id, ticketId)).all()[0];
  if (!ticket) throw new Error(`ticket inconnu : ${ticketId}`);

  const project = db.select().from(projects).where(eq(projects.id, ticket.projectId)).all()[0];
  if (!project) throw new Error(`projet inconnu : ${ticket.projectId}`);

  const exhaustion = new ExhaustionStore(db);
  const branche = `aiw/${ticket.reference}`;
  const chemin = join(options.worktreeRoot, ticket.reference);

  mkdirSync(options.worktreeRoot, { recursive: true });

  let worktree;
  try {
    // Un arrêt brutal laisse des enregistrements sans dossier ; git refuse alors
    // de recréer un worktree au même endroit, et le ticket échouerait pour une
    // raison sans rapport avec lui.
    await pruneWorktrees(project.repoPath);

    const connus = await listWorktrees(project.repoPath);
    if (connus.some((existant) => samePath(existant, chemin))) {
      await removeWorktree(project.repoPath, chemin);
    }

    // Le dossier peut survivre à l'oubli de son enregistrement — après un
    // `prune`, par exemple. git refuse alors d'écrire dans un emplacement
    // occupé, et le ticket échouerait pour un reste de la fois précédente.
    rmSync(chemin, { recursive: true, force: true });

    // Une relance retombe sur la branche de la fois précédente. La créer
    // échouerait — « a branch named … already exists » — et le ticket
    // repartirait en boucle sans que rien ne le dise. On range l'ancienne de
    // côté : elle a coûté du quota, l'écraser en silence serait la perdre.
    if (await branchExists(project.repoPath, branche)) {
      const archive = await archiveBranch(project.repoPath, branche);
      journaliser(db, project.id, ticketId, 'ticket.activity', {
        text: `travail précédent rangé sous « ${archive} »`,
      });
    }

    worktree = await addWorktree(project.repoPath, chemin, branche);
  } catch (error) {
    // Sans ce rattrapage, l'échec remonte au scheduler qui l'avale, relâche la
    // réservation, et retente au cycle suivant — indéfiniment, en silence.
    const message = error instanceof Error ? error.message : String(error);

    db.update(tickets)
      .set({
        phase: 'needs_human',
        holdReason: `Impossible d'ouvrir l'espace de travail du ticket :

${message}`,
        updatedAt: new Date(),
      })
      .where(eq(tickets.id, ticketId))
      .run();

    journaliser(db, project.id, ticketId, 'ticket.phase_changed', {
      from: 'ready',
      to: 'needs_human',
    });

    return { phase: 'needs_human', holdReason: message };
  }

  db.update(tickets)
    .set({ branch: branche, baseCommit: worktree.baseCommit, phase: 'implement', updatedAt: new Date() })
    .where(eq(tickets.id, ticketId))
    .run();

  journaliser(db, project.id, ticketId, 'ticket.phase_changed', {
    from: 'ready',
    to: 'implement',
  });

  /** Le run en cours : gates et verdict s'y rattachent. */
  let runId: string | null = null;
  /** Qui a parlé en dernier : une demande porte le nom de son auteur. */
  let dernierProvider: string | null = null;

  /*
   * Ce que l'humain a déjà écrit sur ce ticket, remis à l'agent.
   *
   * Sans cela, un ticket relancé après une décision reposerait la même
   * question : l'agent n'a aucune mémoire d'un run à l'autre, et la réponse
   * vit en base, pas dans son contexte. Les demandes elles-mêmes sont
   * écartées — lui relire sa propre question n'apprend rien.
   */
  const fil = db
    .select()
    .from(comments)
    .where(eq(comments.ticketId, ticketId))
    .orderBy(comments.createdAt)
    .all()
    .filter((message) => message.type !== 'decision_request')
    .map((message) => ({ auteur: message.authorLabel, texte: message.body }));

  const brief: PipelineTicket = {
    id: ticket.id,
    kind: ticket.kind,
    reference: ticket.reference,
    title: ticket.title,
    description: ticket.description,
    acceptanceCriteria: ticket.acceptanceCriteria,
    testIntentions: ticket.testIntentions,
    ...(fil.length > 0 ? { fil } : {}),
  };

  try {
    const outcome = await runPipeline(brief, {
      worktreePath: worktree.path,
      baseCommit: worktree.baseCommit,
      config: {
        commands: project.commands,
        protectedPaths: project.protectedPaths,
        ...(project.writeScope[ticket.kind] ? { writeScope: project.writeScope[ticket.kind] } : {}),
      },
      providerFor: async (role: RunRole) => {
        const chaîne = await options.registry.resolveChain(role, options.providersConfig);
        return sousVerrou(chaîne[0]!, options.lock, ticket.reference);
      },
      onRunStart: (role, provider, attempt) => {
        const ligne = db
          .insert(runs)
          .values({
            ticketId,
            role,
            providerId: provider.id,
            // Recopié dans la ligne : c'est lui qui prouve que le juge n'est
            // pas l'implémenteur, et une preuve relue depuis la configuration
            // se périmerait à la première édition de celle-ci.
            providerVendor: provider.vendor,
            status: 'running',
            attempt,
            pid: process.pid,
            worktreePath: worktree.path,
            baseCommit: worktree.baseCommit,
            startedAt: new Date(),
          })
          .returning()
          .get();

        runId = ligne!.id;
        dernierProvider = provider.id;
        journaliser(db, project.id, ticketId, 'run.started', { role, provider: provider.id });
      },
      onRunEnd: (role, ok, error) => {
        if (runId) {
          db.update(runs)
            .set({
              status: ok ? 'succeeded' : 'failed',
              endedAt: new Date(),
              ...(error ? { error } : {}),
            })
            .where(eq(runs.id, runId))
            .run();
        }
        journaliser(db, project.id, ticketId, 'run.finished', { role, ok });
      },
      onGates: (_phase, results: GateResult[]) => {
        if (!runId) return;

        for (const result of results) {
          // Un contrôle sauté n'est pas un fait mesuré : l'enregistrer ferait
          // croire à une vérification qui n'a pas eu lieu.
          if (result.skipped) continue;

          db.insert(gatesTable)
            .values({
              runId,
              kind: result.kind,
              passed: result.passed,
              ...(result.exitCode !== undefined && result.exitCode !== null
                ? { exitCode: result.exitCode }
                : {}),
              output: (result.output ?? result.detail).slice(0, 100_000),
            })
            .run();
        }
      },
      ...(options.onActivity ? { onActivity: options.onActivity } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    // Le verdict est enregistré qu'il approuve ou rejette : un rejet est le
    // résultat le plus utile à relire, et le perdre laisserait un ticket
    // retenu sans trace de la raison.
    const rendu = outcome.verdict;
    if (rendu && runId) {
      db.insert(verdicts)
        .values({
          runId,
          verdict: rendu.verdict,
          reason: rendu.reason,
          unmetCriteria: rendu.unmetCriteria,
        })
        .run();
    }

    /*
     * Les demandes deviennent des messages du fil.
     *
     * C'est là que l'interface les affiche avec leurs boutons, et là que la
     * réponse sera rattachée. Une demande qui resterait dans son fichier
     * n'existerait pour personne.
     */
    if (outcome.phase !== 'done' && outcome.demandes?.length) {
      for (const demande of outcome.demandes) {
        db.insert(comments)
          .values({
            projectId: project.id,
            ticketId,
            type: 'decision_request',
            author: 'agent',
            authorLabel: dernierProvider ?? 'agent',
            body: formaterDemande(demande),
            ...(demande.options.length > 0 ? { options: demande.options } : {}),
            ...(demande.recommended ? { recommended: demande.recommended } : {}),
          })
          .run();
      }

      journaliser(db, project.id, ticketId, 'ticket.activity', {
        text: `${outcome.demandes.length} décision(s) demandée(s)`,
      });
    }

    const holdReason = outcome.phase === 'done' ? null : outcome.holdReason;

    db.update(tickets)
      .set({ phase: outcome.phase, holdReason, updatedAt: new Date() })
      .where(eq(tickets.id, ticketId))
      .run();

    journaliser(db, project.id, ticketId, 'ticket.phase_changed', {
      from: 'implement',
      to: outcome.phase,
    });

    return { phase: outcome.phase, holdReason };
  } catch (error) {
    if (error instanceof ProviderExhausted) {
      // Un quota vide n'est pas la faute du ticket : il retourne en file et
      // repartira dès qu'un fournisseur redevient disponible. Le marquer
      // « needs_human » demanderait une intervention pour un problème qui se
      // résout tout seul.
      exhaustion.markExhausted({
        providerId: error.providerId,
        vendor: vendorDe(options.registry, error.providerId),
        detail: 'refus signalé par un run',
      });

      db.update(tickets)
        .set({
          phase: 'ready',
          holdReason: `En attente : le quota de « ${error.providerId} » est épuisé.`,
          updatedAt: new Date(),
        })
        .where(eq(tickets.id, ticketId))
        .run();

      journaliser(db, project.id, ticketId, 'provider.exhausted', { provider: error.providerId });

      return { phase: 'ready', holdReason: `Quota épuisé : ${error.providerId}` };
    }

    const message = error instanceof Error ? error.message : String(error);

    db.update(tickets)
      .set({
        phase: 'blocked',
        holdReason: `Le ticket s'est arrêté sur une erreur inattendue :\n\n${message}\n\nLe travail est conservé dans sa branche.`,
        updatedAt: new Date(),
      })
      .where(eq(tickets.id, ticketId))
      .run();

    journaliser(db, project.id, ticketId, 'ticket.phase_changed', {
      from: 'implement',
      to: 'blocked',
    });

    return { phase: 'blocked', holdReason: message };
  } finally {
    if (runId) {
      // Uniquement ceux restés « en cours » : un run terminé porte déjà son
      // issue, et l'écraser effacerait précisément ce qu'on voulait garder.
      // Sans ce rattrapage, un plantage entre le départ et l'arrivée laisserait
      // un run éternellement en cours, faisant croire à l'interface qu'un agent
      // travaille encore.
      db.update(runs)
        .set({ status: 'interrupted', endedAt: new Date() })
        .where(and(eq(runs.id, runId), eq(runs.status, 'running')))
        .run();
    }
  }
}

function vendorDe(registry: ProviderRegistry, providerId: string) {
  return registry.get(providerId)?.vendor ?? 'google';
}
