import { defineConfig } from 'drizzle-kit';

/**
 * Volontairement autonome : drizzle-kit charge ce fichier avec son propre
 * résolveur, qui ne suit pas nos imports « .js » vers des sources TypeScript.
 * Rien d'autre du projet ne doit y entrer.
 */
export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
  strict: true,
});
