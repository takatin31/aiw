<script setup lang="ts">
import { computed } from 'vue';
import type { TicketPhase, TicketView } from '@aiw/core';

/**
 * Les tickets, groupés par phase.
 *
 * L'ordre des phases suit le cycle de vie, pas l'alphabet : on lit l'écran
 * comme on lit la chaîne, de ce qui travaille vers ce qui est classé.
 */
const props = defineProps<{
  tickets: TicketView[];
  choisi: string | null;
}>();

const emit = defineEmits<{ ouvrir: [reference: string] }>();

/** Ce qui bouge en premier, ce qui est classé en dernier. */
const ORDRE: TicketPhase[] = [
  'implement',
  'verify',
  'ready',
  'needs_human',
  'blocked',
  'spec',
  'done',
];

const CLASSE: Record<TicketPhase, string> = {
  spec: '',
  ready: 'humain',
  implement: 'auto',
  verify: 'auto',
  done: 'fini',
  needs_human: 'arret',
  blocked: 'arret',
};

const groupes = computed(() =>
  ORDRE.map((phase) => ({
    phase,
    tickets: props.tickets.filter((ticket) => ticket.phase === phase),
  })).filter((groupe) => groupe.tickets.length > 0),
);

/** Les dépendances qui ne sont pas encore terminées expliquent une attente. */
function bloquantes(ticket: TicketView): string[] {
  const terminés = new Set(
    props.tickets.filter((t) => t.phase === 'done').map((t) => t.reference),
  );

  return ticket.dependsOn.filter((reference) => !terminés.has(reference));
}
</script>

<template>
  <div>
    <p class="titre-colonne">
      <span>Tickets</span>
      <span class="pastille">{{ tickets.length }}</span>
    </p>

    <p v-if="!tickets.length" class="vide">
      Aucun ticket. Importe un lot avec <code>aiw import</code>.
    </p>

    <section v-for="groupe in groupes" :key="groupe.phase" class="groupe">
      <h3 class="entete-groupe">
        <span class="pastille" :class="CLASSE[groupe.phase]">{{ groupe.phase }}</span>
        <span class="compte">{{ groupe.tickets.length }}</span>
      </h3>

      <button
        v-for="ticket in groupe.tickets"
        :key="ticket.reference"
        class="carte ligne"
        :class="{ choisie: ticket.reference === choisi }"
        @click="emit('ouvrir', ticket.reference)"
      >
        <span class="haut">
          <span class="mono reference">{{ ticket.reference }}</span>
          <span class="titre">{{ ticket.title }}</span>
        </span>

        <!-- Le motif, jamais la phase seule : « needs_human » ne dit rien. -->
        <span v-if="ticket.holdReason" class="motif">
          {{ ticket.holdReason.split('\n')[0] }}
        </span>

        <!--
          Un ticket en file qui ne part pas a presque toujours une dépendance
          non tenue. Le dire ici évite de chercher dans l'ordonnanceur.
        -->
        <span v-if="bloquantes(ticket).length" class="depend mono">
          attend {{ bloquantes(ticket).join(', ') }}
        </span>
      </button>
    </section>
  </div>
</template>

<style scoped>
.groupe {
  margin-bottom: 18px;
}

.groupe:last-child {
  margin-bottom: 0;
}

.entete-groupe {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 500;
}

.compte {
  color: var(--encre-3);
  font-size: 12px;
}

.ligne {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.haut {
  display: flex;
  align-items: baseline;
  gap: 9px;
  min-width: 0;
}

.reference {
  color: var(--encre-3);
  font-size: 12px;
  flex-shrink: 0;
}

.titre {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.motif {
  color: var(--encre-2);
  font-size: 13px;
  overflow-wrap: anywhere;
}

.depend {
  color: var(--attention);
  font-size: 11.5px;
}
</style>
