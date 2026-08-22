/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';

  const composant: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>;
  export default composant;
}
