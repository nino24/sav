# Format du fichier de consignes `sav-messages.json`

Ce document décrit le fichier que l'extension SAV importe (options, rubrique
« Consignes de la boutique »). Il est fait pour être transmis tel quel à la personne,
ou à l'assistant, qui rédige le fichier.

## Règles générales

- Un seul fichier **JSON valide**, encodé en UTF-8, de moins de 6 Mo.
- Un import **remplace le précédent en entier** : le fichier doit toujours être complet.
- **Aucune donnée personnelle** : ni pseudo, ni nom, ni e-mail, ni téléphone, ni adresse.
  Une conversation est désignée par sa **référence de 8 caractères** (colonne
  `conversation` des exports CSV).
- Les identifiants de message existants **ne changent pas d'une version à l'autre** :
  l'outil s'en sert pour choisir le message, et le journal pour mesurer ce qui a été
  envoyé.

## Structure

```json
{
  "version": "2026-12-22",
  "langue": "fr",
  "adresse": "tutoiement",
  "mode_global": "brouillon",
  "defauts_connus": ["lampe solaire", "vernis"],
  "messages": [
    {
      "id": "exp_preparation",
      "categorie": "Expédition",
      "quand": "Étiquette créée depuis moins de 5 jours",
      "condition": "Le colis n'est pas encore parti",
      "mode": "auto",
      "texte": "{salut} Ta commande du {date_live} est en préparation, elle part avant le {date_limite}."
    }
  ],
  "clients_a_reprendre": [
    {
      "priorite": 1,
      "conversation": "28037056",
      "dernier_message": "22/12",
      "sujet": "Article manquant",
      "raison": "Il a envoyé la feuille du colis et attend la suite",
      "verification": "Vérifier la préparation de la commande",
      "reponse": "Bonjour, désolé pour l'attente. Je te rappelle [JOUR] à [HEURE]."
    }
  ],
  "colis_bloques_novembre": [
    {
      "conversation": "28037056",
      "commande": "27/11",
      "date_limite_whatnot": "27/12",
      "situation": "Étiquette créée, jamais parti"
    }
  ]
}
```

## Champs à la racine

| Champ | Obligatoire | Valeurs | Rôle |
|---|---|---|---|
| `version` | non | texte libre, de préférence la date | affichée dans les options |
| `langue` | non | `fr` | information |
| `adresse` | non | `tutoiement` (défaut) ou `vouvoiement` | ton demandé au modèle |
| `mode_global` | non | `brouillon` (défaut) | tant que cette valeur est `brouillon`, rien ne part seul |
| `defauts_connus` | non | liste de mots ou d'expressions courtes | un client qui se plaint d'un de ces produits reçoit `prod_defaut_connu` |
| `messages` | **oui** | liste, 400 au plus | les messages types |
| `clients_a_reprendre` | non | liste | dossiers à rouvrir, affichés dans l'onglet « À reprendre » du panneau |
| `colis_bloques…` | non | liste | toute clé qui **commence par** `colis_bloques` est lue (`colis_bloques_novembre`, `colis_bloques_decembre`…) |

Toute autre clé est ignorée.

## Un message (`messages[]`)

| Champ | Obligatoire | Contraintes | Rôle |
|---|---|---|---|
| `id` | **oui** | minuscules, chiffres et `_` uniquement ; unique | identifiant stable |
| `texte` | **oui** | 3 000 caractères au plus | le texte, avec des `{variables}` |
| `categorie` | non | 60 caractères | regroupement dans la liste de choix |
| `quand` | non | 200 caractères | dans quel cas l'utiliser (lu par le salarié et par le modèle) |
| `condition` | non | 300 caractères | ce qui doit être vrai avant d'envoyer ; affiché « À vérifier » |
| `mode` | non | `auto`, `brouillon` (défaut) ou `humain` | voir ci-dessous |

Un message sans `id` valide, sans texte, ou dont l'`id` existe déjà est **écarté**, et
l'import le signale.

Les trois modes :

- `auto` : cas simple. Aujourd'hui proposé en brouillon comme les autres ; c'est lui qui
  partira seul le jour où l'envoi automatique sera ouvert.
- `brouillon` : à relire avant envoi.
- `humain` : une personne vérifie et décide ; le panneau l'affiche en rouge.

## Les variables

Elles s'écrivent entre **accolades simples**, en minuscules : `{salut}`.

Remplies par l'outil à partir de la conversation et de l'API Whatnot :

| Variable | Valeur |
|---|---|
| `{salut}` | « Bonjour Julie ! », « Bonsoir Julie ! » à partir de 18 h, sans prénom s'il n'est pas lisible dans le pseudo |
| `{prenom}` | le prénom seul, vide s'il n'est pas lisible |
| `{date_live}` | date de la commande |
| `{transporteur}` | Colissimo, Mondial Relay… |
| `{etat_suivi}` | « étiquette créée, pas encore scanné », « pris en charge, en cours d'acheminement », « disponible à ton point de retrait », « annoncé livré »… |
| `{date_livraison}` | date de livraison annoncée, quand le suivi en donne une |
| `{date_limite}` | date de la commande + 10 jours |
| `{date_limite_whatnot}` | la plus proche de « achat + 30 jours » et « livraison + 14 jours » |
| `{numero_commande}` | référence de la commande |
| `{numero_article}` | le `#123` cité par le client, s'il n'en cite qu'un |
| `{produit}` | le produit, si la commande n'en contient qu'un |
| `{montant}` | montant de la commande |
| `{mode_livraison}` | domicile ou point relais, quand il est connu |

Laissées à compléter à la main (elles apparaissent en `[… ?]` dans le brouillon, qui ne
peut pas partir tant qu'il en reste) : `{montant_port}`, `{resultat_verification}`,
`{date_retour}`, `{date_facture}`, `{codes}`, `{reponse_stock}`, `{test_simple}`.

Une variable absente de ces deux listes est acceptée, mais signalée à l'import et
toujours à compléter à la main. Une variable remplissable dont la donnée manque (pas de
commande rattachée, par exemple) devient elle aussi un trou.

Dans les réponses des dossiers à reprendre, les repères `[JOUR]`, `[HEURE]`, `[DATE]`
entre crochets sont traités comme des trous à compléter.

## Identifiants que l'outil sait choisir seul

Sans modèle, le message est choisi par règles. Ces règles visent des identifiants
précis : **un message qui porte un de ces noms est proposé automatiquement dans le cas
correspondant**. Un message qui porte un autre nom reste disponible dans la liste de
choix du panneau, et le modèle peut le choisir, mais les règles seules ne le
proposeront pas.

| Famille | Identifiants |
|---|---|
| Expédition | `exp_preparation` `exp_parti_colissimo` `exp_parti_mondial` `exp_livraison_datee` `exp_bloque` `exp_transporteur_dit_non_recu` `exp_relance_sans_reponse` `exp_commande_partielle` `exp_noel` `exp_etranger` `exp_espagnol` `exp_regrouper` `exp_decaler` |
| Livraison | `liv_livre_non_recu` `liv_point_relais_dispo` `liv_relais_ferme` `liv_retour_expediteur` `liv_adresse_modifier` `liv_retrait_sur_place` |
| Frais de port | `port_doublon` `port_deux_lives` `port_domicile_relais` `port_explication` |
| Produit | `prod_defaut` `prod_defaut_connu` `prod_defaut_hors_delai` `prod_non_identifie` `prod_casse_photo` `prod_casse_transport` `prod_antivol` `prod_antivol_envoye` `prod_decu` |
| Article manquant | `manq_listing` `manq_sans_listing` |
| Annulation | `ann_refus` `ann_echange_couleur` `ann_erreur_enfant` `ann_paiement_echoue` `ann_debite_sans_commande` |
| Giveaways | `give_gros_lot` `give_envoi_poste` `give_etranger` `give_bon_achat` `give_avis_negatif` |
| Facture | `fact_demande` `fact_attente` |
| Commercial | `com_palettes` `com_partenariat` `com_rachat_lot` `com_produit_precis` `com_produit_revient` |
| Relation | `rel_cloture` `rel_merci` `rel_voeux` `rel_fache` `rel_partage_live` `rel_defaut_info` |

Cas particulier : un message dont le champ `quand` commence par « Message pour
*Prénom* » est proposé quand le client demande à joindre cette personne.

Les messages d'expédition sont choisis d'après l'état réel du colis, pas d'après les
mots du client :

| Situation | Message |
|---|---|
| Étiquette créée, commande de moins de 5 jours | `exp_preparation` |
| Colis pris en charge, Colissimo | `exp_parti_colissimo` |
| Colis pris en charge, Mondial Relay | `exp_parti_mondial` |
| Commande de 5 à 10 jours sans départ constaté | aucun message, une personne vérifie |
| Plus de 10 jours, ou deuxième relance | `exp_bloque`, une personne |
| Aucune commande rattachée au client | aucun message sur le suivi |

Pour qu'un message d'expédition ne soit pas reproposé une seconde fois dans le même
fil, son texte doit contenir **au moins six mots de quatre lettres ou plus** hors
variables : c'est à cela que l'outil le reconnaît.

## Un dossier à reprendre (`clients_a_reprendre[]`)

| Champ | Obligatoire | Contraintes |
|---|---|---|
| `conversation` | **oui** | exactement 8 caractères parmi `0-9` et `a-f` : la référence de l'export CSV |
| `priorite` | non | `1` (urgent), `2`, `3` (défaut) |
| `dernier_message` | non | date courte, par exemple `22/12` |
| `sujet` | non | 200 caractères |
| `raison` | non | pourquoi le dossier est à reprendre, 400 caractères |
| `verification` | non | ce qu'il faut contrôler **avant** d'envoyer, 300 caractères |
| `reponse` | non | réponse préparée, 3 000 caractères. `[JOUR]`, `[HEURE]`, `[DATE]` pour ce que le salarié doit compléter ; les `{variables}` du colis sont acceptées (voir ci-dessous) |

Un dossier dont la référence n'a pas cette forme est écarté. Les références viennent de
l'historique d'un poste : elles ne se retrouvent que sur un poste dont le relais a
collecté ces conversations.

**Faire vérifier le colis au moment de l'envoi.** L'export ne contient ni pseudo ni numéro
de commande : celui qui rédige les réponses ne peut pas savoir où en est le colis. Le
panneau, lui, le relit chez Whatnot à l'ouverture du dossier (clé installée et commande
du client connue). Une réponse qui dépend du colis s'écrit donc avec les variables du
tableau plus haut, par exemple :

```json
"reponse": "Bonjour, désolé pour l'attente. J'ai vérifié : ton colis est {etat_suivi}. S'il ne bouge pas d'ici [DATE], reviens vers moi."
```

`{etat_suivi}`, `{transporteur}`, `{date_livraison}`, `{numero_commande}`,
`{date_limite_whatnot}` sont remplacées par les valeurs lues à l'instant. Si la commande
n'est pas connue, elles apparaissent en `[… ?]` et la réponse ne peut pas partir tant que
le salarié ne les a pas complétées. Dans tous les cas, une alerte s'affiche quand le
suivi contredit le texte (colis livré, commande annulée, colis en point relais).

## Un colis bloqué (`colis_bloques…[]`)

| Champ | Obligatoire | Contraintes |
|---|---|---|
| `conversation` | **oui** | référence de 8 caractères, comme ci-dessus |
| `commande` | non | date ou repère de la commande, 60 caractères |
| `date_limite_whatnot` | non | date limite pour demander de l'aide à Whatnot, 40 caractères |
| `situation` | non | 200 caractères |

La date limite s'affiche sur la ligne du dossier dans l'onglet « Dossiers ».

## Ce que l'import vérifie

Le fichier est refusé si la liste `messages` est absente ou si aucun message n'est
utilisable. Sinon il est accepté, et les options affichent ce qui a été écarté :
identifiant invalide ou en double, texte vide, variable inconnue, référence de dossier
invalide. Les e-mails et numéros de téléphone trouvés dans les dossiers sont masqués
avant enregistrement.
