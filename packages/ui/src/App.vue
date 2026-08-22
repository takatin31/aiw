<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import type { ProjectSnapshot, TicketSnapshot } from '@aiw/core';
import { api, ecouterFlux, type EtatAgents, type Projet } from './api';
import Attention from './composants/Attention.vue';
import Tickets from './composants/Tickets.vue';
import Detail from './composants/Detail.vue';

/**
 * L'écran unique.
 *
 * Il n'a qu'une règle : ne rien décider. Tout ce qu'il affiche arrive déjà
 * résolu du serveur — l'ordre de la liste d'attente, le motif d'un arrêt,
 * l'indépendance du juge. Recalculer quoi que ce soit ici créerait une
 * seconde vérité.
 */

const projet = ref<Projet | null>(null);
const snapshot = ref<ProjectSnapshot | null>(null);
const agents = ref<EtatAgents | null>(null);
const detail = ref<TicketSnapshot | null>(null);
const choisi = ref<string | null>(null);
const panne = ref<string | null>(null);

/** Ce qu'un agent fait en ce moment, relayé par le flux. */
const activite = ref<string | null>(null);

let fermerFlux: (() => void) | null = null;
let horloge: ReturnType<typeof setInterval> | null = null;

async function rafraichir(): Promise<void> {
  try {
    const [photo, etat] = await Promise.all([api.snapshot(), api.agents()]);
    snapshot.value = photo;
    agents.value = etat;
    panne.value = null;

    if (choisi.value) detail.value = await api.ticket(choisi.value);
  } catch {
    // Le serveur peut redémarrer sous nos pieds : on le dit sans vider l'écran,
    // ce qui laisse au moins la dernière photo connue à l'utilisateur.
    panne.value = 'Le serveur ne répond pas. Vérifie que « aiw serveur » tourne.';
  }
}

async function ouvrir(reference: string): Promise<void> {
  choisi.value = reference;

  try {
    detail.value = await api.ticket(reference);
  } catch {
    detail.value = null;
  }
}

function fermer(): void {
  choisi.value = null;
  detail.value = null;
}

onMounted(async () => {
  try {
    projet.value = await api.projet();
  } catch {
    panne.value = 'Le serveur ne répond pas. Vérifie que « aiw serveur » tourne.';
  }

  await rafraichir();

  // Un événement dit ce qui a changé ; on redemande la photo. On ne
  // reconstruit pas l'état à partir des événements : deux sources de vérité
  // divergeraient au premier écart.
  fermerFlux = ecouterFlux((evenement) => {
    if (evenement.type === 'run.started') {
      activite.value = `${evenement.ticketReference} · ${evenement.role} par ${evenement.provider}`;
    }

    if (evenement.type === 'ticket.activity') {
      activite.value = `${evenement.ticketReference} · ${evenement.text}`;
    }

    if (evenement.type === 'run.finished' || evenement.type === 'ticket.phase_changed') {
      activite.value = null;
    }

    void rafraichir();
  });

  // Filet : le flux peut tomber sans qu'on le sache, et un écran figé est
  // indiscernable d'un système à l'arrêt.
  horloge = setInterval(() => void rafraichir(), 5_000);
});

onUnmounted(() => {
  fermerFlux?.();
  if (horloge) clearInterval(horloge);
});
</script>

<template>
  <div class="ecran" :class="{ 'avec-detail': detail }">
    <div class="colonne">
      <header class="marque">
        <h1>aiw</h1>
        <p v-if="projet" class="mono depot" :title="projet.depot">{{ projet.nom }}</p>
      </header>

      <p v-if="panne" class="panne">{{ panne }}</p>

      <!--
        L'indépendance du juge est la promesse principale du produit : quand
        elle ne tient plus, ça doit se voir sans avoir à chercher.
      -->
      <p v-if="agents && !agents.jugeIndependant" class="alerte">
        <template v-if="agents.memeEditeurAutorise">
          Le juge partage son éditeur avec l'implémenteur — autorisé
          explicitement. Un agent qui relit sa propre production valide à peu
          près tout.
        </template>
        <template v-else> Aucun juge configuré : les tickets ne partiront pas. </template>
      </p>

      <Attention
        v-if="snapshot"
        :items="snapshot.attention"
        :idle-reason="snapshot.idleReason"
        @ouvrir="ouvrir"
      />

      <section v-if="agents?.fournisseurs.length" class="agents">
        <p class="titre-colonne">Agents</p>
        <p v-for="fournisseur in agents.fournisseurs" :key="fournisseur.id" class="agent">
          <span class="mono">{{ fournisseur.id }}</span>
          <span class="pastille">{{ fournisseur.vendor }}</span>
          <span v-if="fournisseur.epuise" class="pastille arret">quota épuisé</span>
        </p>
      </section>
    </div>

    <div class="colonne">
      <!--
        Un ticket traverse la chaîne en plusieurs minutes sans changer de
        phase. Sans cette ligne, l'écran paraît figé alors que tout avance.
      -->
      <p v-if="activite" class="activite">
        <span class="point"></span>
        {{ activite }}
      </p>

      <Tickets
        v-if="snapshot"
        :tickets="snapshot.tickets"
        :choisi="choisi"
        @ouvrir="ouvrir"
      />
    </div>

    <div v-if="detail" class="colonne">
      <Detail :detail="detail" @change="rafraichir" @fermer="fermer" />
    </div>
  </div>
</template>

<style scoped>
.marque {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 18px;
}

h1 {
  margin: 0;
  font-size: 19px;
  letter-spacing: 0.02em;
}

.depot {
  color: var(--encre-3);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.panne,
.alerte {
  margin: 0 0 14px;
  padding: 9px 12px;
  border-radius: 6px;
  font-size: 13.5px;
}

.panne {
  background: var(--arret-doux);
  color: var(--arret);
}

.alerte {
  background: var(--attention-doux);
  color: var(--attention);
}

.agents {
  margin-top: 22px;
  border-top: 1px solid var(--trait-doux);
  padding-top: 14px;
}

.agent {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 0 6px;
  font-size: 12.5px;
}

.activite {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 14px;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--accent-doux);
  color: var(--accent);
  font-size: 13px;
}

.point {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  animation: battement 1.4s ease-in-out infinite;
  flex-shrink: 0;
}

@keyframes battement {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.25;
  }
}

@media (prefers-reduced-motion: reduce) {
  .point {
    animation: none;
  }
}
</style>
