# ADR-0001 — SQLite plutôt que Postgres

Statut : Accepté
Date : 2026-08-20

## Contexte

L'outil est local et mono-utilisateur. La version précédente utilisait Postgres via
Docker ; en pratique Docker n'était pas lancé, et les tests qui touchaient la base
échouaient tous pour cette seule raison.

## Options

### Postgres (via Docker)
- **+** proche d'un déploiement serveur, concurrence réelle.
- **−** exige un démon lancé, un `docker-compose`, une base à démarrer avant tout.
  Aucun de ces coûts n'achète quoi que ce soit pour un usage local mono-utilisateur.

### SQLite (fichier)
- **+** zéro dépendance externe ; `npm install && npm run dev` suffit. Les tests
  tournent sur une base en mémoire, sans service à démarrer.
- **−** un seul écrivain à la fois — sans importance ici, l'ordonnanceur sérialise
  déjà les départs.

## Décision

SQLite, via Drizzle (`better-sqlite3`).

## Conséquences

- Plus de `docker-compose`, plus de démarrage de base.
- La concurrence entre agents reste gérée dans le code (verrou par fournisseur,
  réservation atomique du ticket), pas déléguée à la base.
- Une bascule vers Postgres reste possible : Drizzle abstrait le dialecte, le coût
  retomberait sur les quelques requêtes spécifiques.
