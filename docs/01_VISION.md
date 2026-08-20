# Vision

## Le problème

Faire travailler des agents de code sur un projet réel demande trois choses qu'aucun
agent ne fournit seul : un cadrage qui ne dérive pas, des contrôles qu'on ne peut pas
contourner, et un relecteur qui n'est pas l'auteur.

## Ce que fait l'outil

Un orchestrateur **local**, mono-utilisateur. Il prend des tickets, les fait exécuter
par des agents de code, et n'accepte le résultat que s'il passe des contrôles
mécaniques puis le jugement d'un agent différent de celui qui a écrit le code.

## Utilisateur

Une seule personne, sur sa machine, qui pilote un ou plusieurs projets de code.
Pas de multi-utilisateur, pas d'hébergement, pas de compte.

## Le cadrage se fait dehors

La réflexion produit — comprendre le besoin, décider, découper en tickets — se fait
**hors de l'outil**, dans un chat classique qui ne consomme pas de quota agentique.
L'outil reçoit des tickets déjà formés et n'invente rien.

## Non-objectifs

- Pas de tracker externe. L'interface de l'outil est la seule interface.
- Pas d'agent qui décide du périmètre : un agent exécute, il ne cadre pas.
- Pas d'exécution distante, pas de CI hébergée.
- Pas de multi-projet tant qu'un seul projet n'est pas confortable.
