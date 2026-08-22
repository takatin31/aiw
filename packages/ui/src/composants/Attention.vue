<script setup lang="ts">
import type { AttentionItem } from '@aiw/core';

/**
 * La seule liste à lire pour savoir quoi faire.
 *
 * L'ordre vient du serveur et n'est JAMAIS retrié ici : une décision demandée
 * bloque un agent qui attend, un quota épuisé arrête toute la file. Deux
 * écrans qui classeraient différemment finiraient par se contredire.
 */
defineProps<{
  items: AttentionItem[];
  idleReason: string | null;
}>();

const emit = defineEmits<{ ouvrir: [reference: string] }>();

/** Ce que chaque nature d'attente veut dire, en clair. */
const LIBELLE: Record<AttentionItem['kind'], string> = {
  decision: 'décision attendue',
  provider_exhausted: 'quota épuisé',
  blocked: 'ticket retenu',
  asset_review: 'image à juger',
};

const CLASSE: Record<AttentionItem['kind'], string> = {
  decision: 'humain',
  provider_exhausted: 'arret',
  blocked: 'arret',
  asset_review: 'auto',
};
</script>

<template>
  <div>
    <p class="titre-colonne">
      <span>À toi de jouer</span>
      <span v-if="items.length" class="pastille">{{ items.length }}</span>
    </p>

    <p v-if="!items.length" class="vide">Rien ne t'attend.</p>

    <component
      :is="item.ticketReference ? 'button' : 'div'"
      v-for="(item, index) in items"
      :key="`${item.kind}-${item.ticketReference}-${index}`"
      class="carte attente"
      :class="item.kind"
      @click="item.ticketReference && emit('ouvrir', item.ticketReference)"
    >
      <span class="entete">
        <span class="pastille" :class="CLASSE[item.kind]">{{ LIBELLE[item.kind] }}</span>
        <!-- Un quota épuisé n'a pas de ticket : on montre le fournisseur. -->
        <span class="mono reference">{{ item.ticketReference || item.ticketTitle }}</span>
      </span>

      <span v-if="item.ticketReference" class="titre">{{ item.ticketTitle }}</span>
      <span class="resume">{{ item.summary }}</span>
    </component>

    <!--
      Le motif d'inactivité n'est jamais masqué, même quand la liste est vide.
      Une file arrêtée sans explication ressemble à « il ne se passe rien »,
      et c'est le problème le plus difficile à diagnostiquer.
    -->
    <p v-if="idleReason" class="repos">
      <span class="mono etiquette">rien ne part</span>
      {{ idleReason }}
    </p>
  </div>
</template>

<style scoped>
.attente {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.attente.decision {
  border-left: 3px solid var(--attention);
}

.attente.blocked,
.attente.provider_exhausted {
  border-left: 3px solid var(--arret);
}

.entete {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.reference {
  color: var(--encre-3);
  font-size: 12px;
}

.titre {
  font-weight: 600;
  font-size: 14.5px;
}

.resume {
  color: var(--encre-2);
  font-size: 13.5px;
  /* Le motif complet s'affiche dans le détail ; ici, sa première ligne. */
  overflow-wrap: anywhere;
}

.repos {
  margin: 16px 0 0;
  padding: 10px 12px;
  border: 1px dashed var(--trait);
  border-radius: 6px;
  color: var(--encre-2);
  font-size: 13.5px;
}

.etiquette {
  display: block;
  font-size: 10.5px;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: var(--encre-3);
  margin-bottom: 3px;
}
</style>
