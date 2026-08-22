import { createReadStream, existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Db } from '../db/client.js';
import { artifacts, projects, tickets } from '../db/schema.js';
import { ConfigEditError } from '../config/edit.js';
import { loadProviders, loadProvidersConfig } from '../config/store.js';
import { ExhaustionStore } from '../providers/exhaustion.js';
import type { Scheduler } from '../orchestrator/scheduler.js';
import { ActionRefusee, commenter, lancer, mettreDeCote, repondre } from '../views/actions.js';
import { projectSnapshot, ticketSnapshot } from '../views/snapshot.js';
import { EventFeed } from './feed.js';

/**
 * Le serveur que l'interface interroge.
 *
 * Il ne décide de rien : il sert des snapshots déjà résolus et relaie des
 * actions déjà validées. Toute règle qui vivrait ici serait une deuxième
 * vérité à côté de celle du domaine.
 */

export interface ServerOptions {
  db: Db;
  projectId: string;
  /** Absent quand on sert l'interface sans faire tourner d'agents. */
  scheduler?: Scheduler | undefined;
  /** Intervalle de relecture du journal pour le flux temps réel. */
  feedPollMs?: number | undefined;
}

/** Un refus attendu se répond en 4xx ; le reste est un bug et remonte en 500. */
function statutDe(error: unknown): number | null {
  if (error instanceof ActionRefusee) return 409;
  if (error instanceof ConfigEditError) return 409;
  return null;
}

export function createServer(options: ServerOptions): FastifyInstance {
  const { db, projectId } = options;
  const app = Fastify({ logger: false });

  // L'interface est servie depuis un autre port en développement.
  void app.register(cors, { origin: true });

  app.setErrorHandler((error, _request, reply) => {
    const statut = statutDe(error);

    if (statut) {
      void reply.status(statut).send({ erreur: (error as Error).message });
      return;
    }

    // Un bug ne se maquille pas en message d'usage : il sort en 500 avec son
    // texte, et se retrouve dans les journaux.
    const message = error instanceof Error ? error.message : String(error);
    void reply.status(500).send({ erreur: message });
  });

  app.get('/api/projet', async () => {
    const project = db.select().from(projects).where(eq(projects.id, projectId)).all()[0];
    if (!project) throw new Error('projet introuvable');

    return {
      nom: project.name,
      depot: project.repoPath,
      commandes: project.commands,
      cheminsProteges: project.protectedPaths,
      perimetres: project.writeScope,
    };
  });

  app.get('/api/snapshot', async () => projectSnapshot(db, projectId, options.scheduler?.idleReason ?? null));

  app.get<{ Params: { reference: string } }>('/api/tickets/:reference', async (request, reply) => {
    const snapshot = ticketSnapshot(db, projectId, request.params.reference);

    if (!snapshot) return reply.status(404).send({ erreur: 'Ticket inconnu.' });
    return snapshot;
  });

  /**
   * L'état des agents.
   *
   * `jugeIndependant` est calculé ici plutôt que laissé à l'interface : c'est
   * la promesse principale du produit, et deux écrans qui la calculeraient
   * différemment finiraient par se contredire.
   */
  app.get('/api/agents', async () => {
    const config = loadProvidersConfig(db);
    const exhaustion = new ExhaustionStore(db);
    const montés = loadProviders(db);

    const vendorDe = (id: string | undefined) => montés.find((p) => p.id === id)?.vendor ?? null;
    const implementeur = vendorDe(config.roles.implement?.provider);
    const juge = vendorDe(config.roles.review?.provider);

    return {
      fournisseurs: montés.map((provider) => ({
        id: provider.id,
        vendor: provider.vendor,
        label: provider.label,
        epuise: exhaustion.isExhausted(provider.id),
      })),
      roles: config.roles,
      jugeIndependant: implementeur !== null && juge !== null && implementeur !== juge,
      memeEditeurAutorise: config.constraints?.allow_same_vendor_for_review === true,
    };
  });

  app.post<{ Params: { reference: string } }>('/api/tickets/:reference/lancer', async (request) => ({
    message: lancer(db, projectId, request.params.reference),
  }));

  app.post<{ Params: { reference: string }; Body: { motif?: string } }>(
    '/api/tickets/:reference/de-cote',
    async (request) => ({
      message: mettreDeCote(db, projectId, request.params.reference, request.body?.motif ?? ''),
    }),
  );

  app.post<{ Params: { reference: string }; Body: { texte?: string } }>(
    '/api/tickets/:reference/commentaires',
    async (request) => ({
      message: commenter(db, projectId, request.params.reference, request.body?.texte ?? ''),
    }),
  );

  app.post<{ Params: { id: string }; Body: { reponse?: string } }>(
    '/api/decisions/:id/reponse',
    async (request) => ({
      message: repondre(db, projectId, request.params.id, request.body?.reponse ?? ''),
    }),
  );

  /**
   * Interrompt le travail d'un ticket.
   *
   * Sans elle, un agent parti trop loin ne peut être arrêté qu'en tuant le
   * service — ce qui laisserait tous les autres tickets en plan.
   */
  app.post<{ Params: { reference: string } }>('/api/tickets/:reference/arreter', async (request) => {
    const ticket = db
      .select()
      .from(tickets)
      .where(eq(tickets.reference, request.params.reference))
      .all()[0];

    if (!ticket) throw new ActionRefusee(`Aucun ticket « ${request.params.reference} ».`);

    const interrompu = options.scheduler?.cancel(ticket.id) ?? false;

    return {
      message: interrompu
        ? `Le travail sur « ${ticket.reference} » a été interrompu.`
        : `Rien ne tournait sur « ${ticket.reference} ».`,
    };
  });

  /** Sert le fichier d'un artefact, pour que l'interface affiche l'image. */
  app.get<{ Params: { id: string } }>('/api/artefacts/:id/contenu', async (request, reply) => {
    const artifact = db.select().from(artifacts).where(eq(artifacts.id, request.params.id)).all()[0];
    if (!artifact) return reply.status(404).send({ erreur: 'Artefact inconnu.' });

    const project = db.select().from(projects).where(eq(projects.id, projectId)).all()[0];
    if (!project) return reply.status(404).send({ erreur: 'Projet inconnu.' });

    // Le chemin vient de la base, mais il est résolu SOUS le dépôt et vérifié :
    // un « ../ » glissé là servirait n'importe quel fichier de la machine.
    const racine = resolve(project.repoPath);
    const fichier = resolve(join(racine, artifact.path));

    if (!fichier.startsWith(racine)) return reply.status(400).send({ erreur: 'Chemin refusé.' });
    if (!existsSync(fichier)) return reply.status(404).send({ erreur: 'Fichier absent du dépôt.' });

    const types: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.gif': 'image/gif',
    };

    return reply
      .type(types[extname(fichier).toLowerCase()] ?? 'application/octet-stream')
      .send(createReadStream(fichier));
  });

  /**
   * Le flux temps réel.
   *
   * Un événement dit ce qui a changé ; l'interface décide si elle redemande un
   * snapshot. Faire transiter l'état métier ici créerait deux sources de vérité
   * qui divergeraient au premier écart.
   */
  app.get('/api/flux', async (request, reply) => {
    const feed = new EventFeed(db, projectId);

    // `Last-Event-ID` est renvoyé par le navigateur après une coupure : on
    // reprend là où le flux s'était arrêté, sans rejouer tout le journal.
    const repriseDepuis = Number(request.headers['last-event-id']);
    let cursor = Number.isFinite(repriseDepuis) ? repriseDepuis : feed.head();

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // Sans cela, un proxy tampon garde les événements et le flux paraît mort.
      'X-Accel-Buffering': 'no',
    });

    const écrire = (id: number | null, type: string, data: unknown) => {
      if (id !== null) reply.raw.write(`id: ${id}\n`);
      reply.raw.write(`event: ${type}\n`);
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    écrire(null, 'ouvert', { cursor });

    const battement = setInterval(() => {
      try {
        const page = feed.since(cursor);
        cursor = page.cursor;

        for (const { id, event } of page.events) écrire(id, event.type, event);

        // Un commentaire SSE tient la connexion ouverte quand rien ne bouge :
        // sans trafic, un intermédiaire finit par couper.
        if (page.events.length === 0) reply.raw.write(': .\n\n');
      } catch {
        // Une lecture ratée ne doit pas fermer le flux : on réessaiera.
      }
    }, options.feedPollMs ?? 1_000);

    request.raw.on('close', () => clearInterval(battement));
  });

  return app;
}
