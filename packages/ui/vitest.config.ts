import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

/**
 * Les composants sont montés dans un DOM simulé.
 *
 * Aucun navigateur n'est piloté : on ne vérifie pas à quoi l'écran ressemble,
 * mais ce qu'il AFFICHE — l'ordre de la liste d'attente, le motif complet d'un
 * arrêt, le fait qu'un motif d'inactivité ne disparaisse jamais. Ce sont des
 * règles, pas de l'esthétique, et elles se prouvent.
 */
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@aiw/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'happy-dom',
    include: ['tests/**/*.test.ts'],
  },
});
