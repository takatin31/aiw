# Index

Carte du projet. Chaque document dit ce qu'il contient et ce qu'il ne contient pas.

| Document | Contenu | État |
|---|---|---|
| [01_VISION.md](01_VISION.md) | À quoi sert l'outil, pour qui, ce qu'il ne fera pas | rédigé |
| [02_ARCHITECTURE.md](02_ARCHITECTURE.md) | Modules, dépendances, cycle de vie d'un ticket | rédigé |
| [03_DOMAIN_MODEL.md](03_DOMAIN_MODEL.md) | Entités, vocabulaire, règles invariantes | à écrire |
| [04_CONTRAT_IMPORT.md](04_CONTRAT_IMPORT.md) | Format JSON d'entrée des tickets — interface publique | rédigé |
| [decisions/](decisions/) | ADR — choix difficiles à inverser, et leurs raisons | 2 |
| [features/](features/) | Une spec par fonctionnalité | vide |
| [tickets/](tickets/) | Tickets prêts pour un agent | vide |

## Séparation des rôles

Ce dossier `docs/` est écrit à la main et contient **ce qui n'est pas dérivable du code** :
intentions, règles métier, décisions. Tout ce qui se déduit du dépôt — stack,
arborescence, scripts, conventions — n'a rien à faire ici : ça périmerait en silence,
et une documentation fausse est pire que pas de documentation.
