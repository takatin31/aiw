# Contrat d'import

Le format JSON par lequel les tickets entrent dans l'outil.

C'est une **interface publique** ([ADR-0002](decisions/ADR-0002-cadrage-hors-outil.md)) :
le cadrage se fait dans un chat classique qui ne connaît rien de l'outil, et qui doit
pouvoir produire ce format à partir de cette seule page. C'est la raison d'être de ce
document — le reste de `docs/` ne décrit jamais ce qui se déduit du code.

## Forme

```json
{
  "version": 1,
  "project": "petit-pecheur",
  "tickets": [
    {
      "ref": "PP-12",
      "title": "Vider le panier depuis la page de commande",
      "kind": "code",
      "description": "Le bouton existe mais ne fait rien.",
      "acceptance_criteria": [
        "cliquer sur « Vider » retire tous les articles",
        "le total repasse à 0,00 €",
        "un panier déjà vide n'affiche pas d'erreur"
      ],
      "test_intentions": [
        "vider un panier à trois articles et vérifier le total",
        "vider un panier vide"
      ],
      "depends_on": ["PP-7"],
      "priority": 200
    }
  ]
}
```

## Champs

### À la racine

| Champ | Obligatoire | Défaut | Rôle |
|---|---|---|---|
| `version` | non | `1` | Version du contrat. Un lot d'une version plus récente que l'outil est refusé. |
| `project` | non | — | Nom du projet visé. S'il est présent et ne correspond pas au projet d'import, le lot est refusé. Garde-fou contre l'erreur la plus coûteuse : verser un lot dans le mauvais dépôt. |
| `tickets` | **oui** | — | Au moins un ticket. |

### Par ticket

| Champ | Obligatoire | Défaut | Rôle |
|---|---|---|---|
| `ref` | **oui** | — | Référence lisible, unique dans le projet. Lettres, chiffres et tirets, sans espace. |
| `title` | **oui** | — | Titre actionnable. |
| `kind` | non | `code` | `code`, `asset`, `decision` ou `doc`. |
| `description` | non | `""` | Contexte, contraintes, hors-périmètre. |
| `acceptance_criteria` | **oui si `code`** | `[]` | Ce qui rend le travail vérifiable. |
| `test_intentions` | non | `[]` | Ce qu'il faudrait tester, **en français, jamais en code**. |
| `depends_on` | non | `[]` | Références attendues avant celui-ci. |
| `priority` | non | `100` | Plus grand = servi plus tôt. |
| `asset` | **oui si `asset`** | — | Contrat d'usage : à quoi sert l'image, où elle se branche. |

**Tout champ inconnu fait refuser le lot.** Une faute de frappe dans
`acceptance_criteria` produirait sinon un ticket sans critère, accepté puis bloqué
bien plus tard, loin de sa cause.

## Deux points qui surprennent, et pourquoi

**Les intentions de test sont du texte, jamais du code.** Écrites au cadrage sans voir
le dépôt, des tests réels ne compileraient contre rien : noms de fonctions, signatures
et imports seraient inventés. La phase SPEC les traduit sur place, dans le vrai code.

**Un ticket `code` sans critère d'acceptation est refusé.** Sans critère, rien ne
permet de vérifier le travail — ni les contrôles mécaniques, ni le juge. Un agent
inventerait ses propres critères, et c'est précisément ce que toute la chaîne cherche
à empêcher.

## Ce que l'import vérifie

Tout, **avant d'écrire quoi que ce soit**. Un lot est accepté en entier ou refusé en
entier : à moitié appliqué, on ne saurait plus ce qui est passé, et le lot corrigé ne
serait plus rejouable.

- le JSON est lisible et n'a aucun champ inconnu ;
- les références sont uniques dans le lot ;
- un ticket `code` a des critères, un ticket `asset` a son contrat d'usage ;
- aucun ticket ne dépend de lui-même ;
- chaque dépendance existe **dans le lot ou déjà en base** ;
- le graphe **résultant** — lot et base fusionnés — n'a aucun cycle.

Le lot est validé en entier, y compris les tickets qui seront écartés : un lot est un
document, il est juste ou il ne l'est pas.

Un refus rassemble **tous** les problèmes, jamais le premier seul.

### Pourquoi le graphe fusionné

Un réimport peut modifier un ticket déjà en base. `PP-7` existe et ne dépend de rien ;
`PP-12` dépend de `PP-7` ; un lot réimporte `PP-7` en le faisant dépendre de `PP-12`.
Chaque moitié est saine, le résultat tourne en rond. Vérifier le lot seul laisserait
passer ce cycle, et l'ordonnanceur ne trouverait plus jamais de ticket éligible — sans
rien signaler.

## Réimporter

Corriger un ticket dans le chat et relancer l'import est le cas **normal**.

| État du ticket | Ce qui arrive |
|---|---|
| absent | créé, en phase `spec` |
| en `spec` | mis à jour ; son motif de blocage est effacé |
| en `ready` ou au-delà | **écarté**, et signalé au compte-rendu |

`ready` est une décision de lancement, et l'ordonnanceur peut réserver le ticket à tout
instant. Le mettre à jour sous son nez reviendrait à déplacer la cible d'un run sur le
point de partir. En réservant la mise à jour à `spec`, la course n'est pas gérée : elle
n'existe pas.

Pour réimporter un ticket écarté, remets-le en `spec` depuis l'interface.

## Ce que l'import ne fait jamais

**Il ne lance rien.** Les tickets arrivent en `spec`. Les amener en `ready` est une
décision humaine — c'est la seule phase que l'ordonnanceur prend
([02_ARCHITECTURE](02_ARCHITECTURE.md)).

**Il ne touche pas au travail en cours** : phase, réservation, branche et commit de
référence appartiennent à l'outil, pas au cadrage.
