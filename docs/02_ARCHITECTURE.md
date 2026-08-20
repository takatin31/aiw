# Architecture

## Modules

| Paquet | Rôle |
|---|---|
| `packages/core` | Vocabulaire du domaine, partagé par l'API et l'interface. Aucune dépendance. |
| `packages/api` | Orchestrateur, persistance, serveur HTTP. |
| `packages/ui` | Interface, seule surface de pilotage. |

## Cycle de vie d'un ticket

    spec → ready → implement → verify → done
                 ↘ needs_human / blocked

- `spec` : le ticket existe, il n'est pas encore lancé.
- `ready` : **décision humaine**. Seule cette phase est prise par l'ordonnanceur.
- `implement`, `verify` : phases automatiques.
- `needs_human`, `blocked` : l'outil s'arrête et dit pourquoi, en une phrase actionnable.

## Ce qui est mécanique, ce qui est jugé

Un contrôle vérifiable par une machine n'est jamais confié à un agent. Les tests, le
typage, le build, le périmètre d'écriture et les fichiers protégés sont vérifiés sur le
diff. L'agent juge ne tranche qu'une question : *ce travail répond-il au ticket ?*

## Persistance

SQLite, fichier local. Voir [ADR-0001](decisions/ADR-0001-persistance-sqlite.md).
