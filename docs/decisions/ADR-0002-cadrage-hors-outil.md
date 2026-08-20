# ADR-0002 — Le cadrage se fait hors de l'outil

Statut : Accepté
Date : 2026-08-20

## Contexte

Produire un ticket (comprendre le besoin, décider, découper) peut se faire par un
agent, mais cela consomme le quota agentique — le plus rare et le plus cher. Or cette
étape n'a pas besoin d'écrire dans le dépôt : elle produit du texte.

## Décision

L'outil n'a pas de rôle « cadrage » automatique. Les tickets sont produits dans un chat
classique (ChatGPT, ou tout autre), au format d'import JSON, puis déposés dans l'outil.
L'import valide entièrement le lot avant d'écrire quoi que ce soit.

## Raisons

- Le mode non agentique d'un chat ne coûte pas de quota agentique.
- Le cadrage bénéficie d'un aller-retour humain que l'automatisation supprimerait.
- L'outil garde une frontière nette : il exécute, il ne décide pas du périmètre.

## Conséquences

- Le contrat d'import (schéma JSON) est une interface publique : il doit rester stable
  et documenté.
- Un contexte projet compact, dérivé du dépôt, doit pouvoir être fourni au chat pour
  qu'il produise des tickets justes. Ce contexte est généré, jamais écrit à la main.
