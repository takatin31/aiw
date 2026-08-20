import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

/**
 * Ouverture de la base. Un fichier local, ou la mémoire pour les tests.
 *
 * Aucun service à démarrer, aucun démon : c'est tout l'intérêt de SQLite ici
 * (ADR-0001). Les tests tournent sur `:memory:` et passent par les MÊMES
 * migrations que la vraie base — appliquer le schéma autrement en test
 * reviendrait à ne jamais éprouver ce qui tourne en production.
 */

export type Db = ReturnType<typeof drizzle<typeof schema>>;

export interface Database$ {
  db: Db;
  /** Ferme la base. Après ça, `db` n'est plus utilisable. */
  close(): void;
}

/** Où vivent les migrations générées par drizzle-kit. */
const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

export interface OpenOptions {
  /** Chemin du fichier, ou `:memory:`. */
  file: string;
  /** Appliquer les migrations à l'ouverture. Vrai par défaut. */
  migrateOnOpen?: boolean;
}

export function openDatabase(options: OpenOptions): Database$ {
  const inMemory = options.file === ':memory:';
  const sqlite = new Database(options.file);

  // SQLite désactive les clés étrangères par défaut et le fait en silence :
  // sans elles, tous les `onDelete: cascade` du schéma sont décoratifs et la
  // base accumule des orphelins sans qu'aucune erreur ne le dise. better-sqlite3
  // les active de lui-même — on l'écrit quand même, pour que la garantie tienne
  // à notre code plutôt qu'au défaut d'un pilote qu'on pourrait changer.
  sqlite.pragma('foreign_keys = ON');

  // Un écrivain, plusieurs lecteurs, sans blocage mutuel. Sans objet en
  // mémoire, où il n'y a ni fichier de journal ni second processus.
  if (!inMemory) sqlite.pragma('journal_mode = WAL');

  // Plutôt attendre qu'échouer : l'ordonnanceur et le serveur HTTP écrivent
  // depuis le même processus, mais pas depuis la même pile d'appels.
  sqlite.pragma('busy_timeout = 5000');

  const db = drizzle(sqlite, { schema });

  if (options.migrateOnOpen ?? true) {
    migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }

  return {
    db,
    close: () => sqlite.close(),
  };
}

/** Base jetable pour un test : rien sur le disque, schéma à jour. */
export function openTestDatabase(): Database$ {
  return openDatabase({ file: ':memory:' });
}
