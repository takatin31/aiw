import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

/**
 * L'interface parle à l'API locale.
 *
 * En développement, Vite sert l'écran sur un port et l'API tourne sur un
 * autre : le proxy évite d'écrire l'adresse du serveur dans le code, qui
 * deviendrait fausse dès qu'on change de port.
 */
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@aiw/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    },
  },
  server: {
    port: 4318,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4319',
        changeOrigin: true,
        // Le flux d'événements ne doit pas être mis en tampon par le proxy,
        // sinon l'écran paraît figé alors que tout avance derrière.
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            if (proxyRes.headers['content-type']?.includes('event-stream')) {
              proxyRes.headers['cache-control'] = 'no-cache';
            }
          });
        },
      },
    },
  },
});
