<script setup lang="ts">
import { ref } from 'vue';
import type { TicketSnapshot } from '@aiw/core';
import { api, ErreurApi } from '../api';

/**
 * Le détail d'un ticket, ouvert à la demande.
 *
 * Il montre ce que la liste ne peut pas : le motif complet d'un arrêt, la
 * succession des agents, le verdict, et le fil. C'est aussi d'ici que partent
 * toutes les actions.
 */
const props = defineProps<{ detail: TicketSnapshot }>();
const emit = defineEmits<{ change: []; fermer: [] }>();

const note = ref('');
const motif = ref('');
const reponses = ref<Record<string, string>>({});
const message = ref<string | null>(null);
const enCours = ref(false);

/**
 * Toute action passe par ici.
 *
 * Le message du serveur s'affiche tel quel — un refus explique déjà pourquoi,
 * et le remplacer par « une erreur est survenue » perdrait l'information.
 */
async function agir(action: () => Promise<{ message: string }>): Promise<void> {
  enCours.value = true;
  message.value = null;

  try {
    message.value = (await action()).message;
    emit('change');
  } catch (erreur) {
    message.value =
      erreur instanceof ErreurApi ? erreur.message : 'Le serveur ne répond pas.';
  } finally {
    enCours.value = false;
  }
}

async function envoyerNote(): Promise<void> {
  const texte = note.value;
  await agir(() => api.commenter(props.detail.ticket.reference, texte));
  note.value = '';
}

async function mettreDeCote(): Promise<void> {
  const raison = motif.value;
  await agir(() => api.mettreDeCote(props.detail.ticket.reference, raison));
  motif.value = '';
}

async function repondre(commentId: string, texte: string): Promise<void> {
  await agir(() => api.repondre(commentId, texte));
  reponses.value[commentId] = '';
}

function duree(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

/** Les phases depuis lesquelles un ticket peut repartir. Le serveur refuse le reste. */
const RELANÇABLES = ['spec', 'needs_human', 'blocked', 'done'];
</script>

<template>
  <div class="detail">
    <header>
      <div class="titre-ligne">
        <span class="mono reference">{{ detail.ticket.reference }}</span>
        <span class="pastille">{{ detail.ticket.phase }}</span>
        <button class="fermer" title="Fermer le détail" @click="emit('fermer')">✕</button>
      </div>
      <h2>{{ detail.ticket.title }}</h2>
    </header>

    <!-- Le motif ENTIER, pas sa première ligne : c'est ici qu'on vient le lire. -->
    <pre v-if="detail.ticket.holdReason" class="motif">{{ detail.ticket.holdReason }}</pre>

    <section class="actions">
      <button
        class="primaire"
        :disabled="enCours || !RELANÇABLES.includes(detail.ticket.phase)"
        :title="
          RELANÇABLES.includes(detail.ticket.phase)
            ? 'Met le ticket en file'
            : 'Le ticket travaille déjà : mets-le de côté avant de le relancer'
        "
        @click="agir(() => api.lancer(detail.ticket.reference))"
      >
        Mettre en file
      </button>

      <button
        :disabled="enCours"
        @click="agir(() => api.arreter(detail.ticket.reference))"
      >
        Arrêter le travail
      </button>
    </section>

    <p v-if="message" class="message">{{ message }}</p>

    <section v-if="detail.verdict" class="bloc verdict" :class="detail.verdict.verdict">
      <h3>
        Verdict du juge
        <span class="pastille" :class="detail.verdict.verdict === 'approved' ? 'fini' : 'arret'">
          {{ detail.verdict.verdict === 'approved' ? 'approuvé' : 'rejeté' }}
        </span>
      </h3>
      <p>{{ detail.verdict.reason }}</p>
      <p v-if="detail.verdict.unmetCriteria.length" class="criteres">
        Critères non tenus : {{ detail.verdict.unmetCriteria.join(', ') }}
      </p>
    </section>

    <section v-if="detail.runs.length" class="bloc">
      <h3>Agents</h3>
      <!--
        La succession complète, y compris les tentatives ratées : c'est ici
        qu'on lit qu'il a fallu trois essais.
      -->
      <ol class="runs">
        <li v-for="(run, index) in detail.runs" :key="index">
          <span class="pastille" :class="run.ok ? 'fini' : 'arret'">{{ run.role }}</span>
          <span class="mono fournisseur">{{ run.provider }}</span>
          <span class="mono temps">{{ duree(run.durationMs) }}</span>
        </li>
      </ol>
    </section>

    <section v-if="detail.gates.length" class="bloc">
      <h3>Contrôles mécaniques</h3>
      <ul class="gates">
        <li v-for="gate in detail.gates" :key="gate.kind">
          <details>
            <summary>
              <span class="pastille" :class="gate.ok ? 'fini' : 'arret'">
                {{ gate.ok ? '✓' : '✗' }} {{ gate.kind }}
              </span>
            </summary>
            <pre class="sortie">{{ gate.detail }}</pre>
          </details>
        </li>
      </ul>
    </section>

    <section v-if="detail.artifacts.length" class="bloc">
      <h3>Images</h3>
      <div class="images">
        <figure v-for="artefact in detail.artifacts" :key="artefact.id">
          <img :src="artefact.url" :alt="artefact.kind" loading="lazy" />
          <figcaption>
            <span class="pastille" :class="artefact.status === 'approved' ? 'fini' : ''">
              {{ artefact.status }}
            </span>
            <span class="mono">v{{ artefact.version }}</span>
          </figcaption>
        </figure>
      </div>
    </section>

    <section class="bloc">
      <h3>Fil</h3>

      <p v-if="!detail.comments.length" class="vide">
        Rien encore. Une note repart dans le prompt du prochain agent.
      </p>

      <article
        v-for="commentaire in detail.comments"
        :key="commentaire.id"
        class="commentaire"
        :class="[commentaire.type, { ouverte: commentaire.type === 'decision_request' && !commentaire.resolvedAt }]"
      >
        <header class="auteur">
          <span class="mono">{{ commentaire.authorLabel }}</span>
          <span v-if="commentaire.type === 'decision_request'" class="pastille humain">
            {{ commentaire.resolvedAt ? 'décision tranchée' : 'décision attendue' }}
          </span>
        </header>

        <p class="corps">{{ commentaire.body }}</p>

        <!--
          Répondre doit coûter un clic : les options proposées par l'agent
          deviennent des boutons, celle qu'il conseille en premier.
        -->
        <div v-if="commentaire.options && !commentaire.resolvedAt" class="options">
          <button
            v-for="option in commentaire.options"
            :key="option.title"
            :class="{ primaire: option.title === commentaire.recommended }"
            :title="option.description"
            :disabled="enCours"
            @click="repondre(commentaire.id, option.title)"
          >
            {{ option.title }}
            <span v-if="option.title === commentaire.recommended"> · conseillé</span>
          </button>
        </div>

        <div v-if="commentaire.type === 'decision_request' && !commentaire.resolvedAt" class="repondre">
          <textarea
            v-model="reponses[commentaire.id]"
            rows="2"
            placeholder="…ou réponds librement"
          ></textarea>
          <button
            :disabled="enCours || !reponses[commentaire.id]?.trim()"
            @click="repondre(commentaire.id, reponses[commentaire.id] ?? '')"
          >
            Répondre
          </button>
        </div>
      </article>

      <div class="ajouter">
        <textarea v-model="note" rows="2" placeholder="Ajouter une note au ticket"></textarea>
        <button :disabled="enCours || !note.trim()" @click="envoyerNote">Ajouter</button>
      </div>
    </section>

    <section class="bloc">
      <h3>Mettre de côté</h3>
      <!-- Le motif est obligatoire : un ticket retenu sans raison est inutilisable. -->
      <div class="ajouter">
        <textarea v-model="motif" rows="2" placeholder="Pourquoi tu le mets de côté"></textarea>
        <button :disabled="enCours || !motif.trim()" @click="mettreDeCote">Mettre de côté</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.detail {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.titre-ligne {
  display: flex;
  align-items: center;
  gap: 9px;
}

.reference {
  color: var(--encre-3);
  font-size: 12.5px;
}

.fermer {
  margin-left: auto;
  border: none;
  background: none;
  color: var(--encre-3);
  padding: 2px 6px;
}

h2 {
  margin: 6px 0 0;
  font-size: 20px;
  line-height: 1.25;
  text-wrap: balance;
}

h3 {
  margin: 0 0 9px;
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}

.motif {
  margin: 0;
  padding: 11px 13px;
  border: 1px solid var(--arret);
  border-radius: 6px;
  background: var(--arret-doux);
  color: var(--encre);
  font-family: var(--texte);
  font-size: 13.5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.message {
  margin: 0;
  padding: 9px 12px;
  border-radius: 6px;
  background: var(--surface-2);
  font-size: 13.5px;
  overflow-wrap: anywhere;
}

.bloc {
  border-top: 1px solid var(--trait-doux);
  padding-top: 14px;
}

.verdict {
  border: 1px solid var(--trait);
  border-radius: 6px;
  padding: 12px 14px;
}

.verdict.approved {
  border-color: var(--ok);
  background: var(--ok-doux);
}

.verdict.rejected {
  border-color: var(--arret);
  background: var(--arret-doux);
}

.verdict p {
  margin: 0;
  font-size: 14px;
}

.criteres {
  margin-top: 6px !important;
  color: var(--encre-2);
  font-size: 13px !important;
}

.runs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.runs li {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 13px;
}

.fournisseur {
  color: var(--encre-2);
}

.temps {
  color: var(--encre-3);
  margin-left: auto;
  font-size: 12px;
}

.gates {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

summary {
  cursor: pointer;
}

.sortie {
  margin: 7px 0 0;
  padding: 10px;
  background: var(--surface);
  border: 1px solid var(--trait-doux);
  border-radius: 5px;
  font-size: 12px;
  max-height: 260px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.images {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}

figure {
  margin: 0;
}

figure img {
  width: 100%;
  border: 1px solid var(--trait);
  border-radius: 5px;
  background: var(--surface-2);
}

figcaption {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
  font-size: 11.5px;
  color: var(--encre-3);
}

.commentaire {
  border: 1px solid var(--trait-doux);
  border-radius: 6px;
  padding: 9px 11px;
  margin-bottom: 8px;
  background: var(--surface);
}

.commentaire.ouverte {
  border-color: var(--attention);
  background: var(--attention-doux);
}

.auteur {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--encre-3);
  margin-bottom: 4px;
}

.corps {
  margin: 0;
  font-size: 14px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.options {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
  margin-top: 9px;
}

.repondre,
.ajouter {
  display: flex;
  gap: 7px;
  align-items: flex-start;
  margin-top: 9px;
}

.repondre button,
.ajouter button {
  flex-shrink: 0;
}
</style>
