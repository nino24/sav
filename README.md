# Assistant SAV Whatnot

Automatisation du service après-vente d'une boutique Whatnot : l'outil classe chaque
demande client, rassemble le contexte commande, **envoie seul les réponses à faible
risque** et prépare un brouillon pour tout le reste.

Whatnot n'expose pas d'API publique. L'outil fonctionne donc dans la session déjà
authentifiée de votre salarié, via une extension Chrome — aucun mot de passe Whatnot
n'est stocké nulle part.

---

> **Mode d'emploi illustré pour l'équipe : [`docs/MODE-EMPLOI.pdf`](docs/MODE-EMPLOI.pdf)** — captures
> d'écran à l'appui (pseudos inventés). `npm run manuel` le refait après un changement d'interface.

## La journée type, pour ne rien laisser passer

Le panneau s'ouvre sur **« Ma journée »** : quatre étapes dans l'ordre, la prochaine à
faire mise en avant, celles qui sont faites cochées.

1. **Mettre l'historique à jour** — la collecte relit les conversations déjà lues (jamais
   les non lues), pour que le suivi parte de la réalité du jour.
2. **Répondre aux nouveaux messages** — onglet « À traiter » : les conversations non
   lues, et celles déjà lues où le client a écrit en dernier.
3. **Reprendre les dossiers préparés** — onglet « À reprendre » : les cas relevés par
   Claude dans l'historique, avec la réponse déjà écrite, l'état du colis lu chez
   Whatnot, et **« Envoyer et suivant »** : un clic par dossier, après relecture.
4. **Envoyer le rapport au responsable (N+1)** — ce qui a été répondu ou classé dans la
   journée, et les dossiers qui attendent sa décision, chacun avec la réponse proposée.
   Le texte se copie, ou s'ouvre dans un e-mail prérempli ; **l'outil n'envoie aucun
   e-mail lui-même**. L'étape se coche quand le rapport est copié ou l'e-mail ouvert.

Une fois par semaine : exporter l'historique (CSV sans pseudo), le faire analyser par
Claude, réimporter le fichier de consignes. C'est ce qui alimente l'onglet « À
reprendre ».

## Ce que fait l'outil, concrètement

Un client écrit « Bonjour, où en est ma commande ? ». En moins de deux secondes :

1. L'extension lit la conversation ouverte et l'envoie au relais local.
2. Le relais classe la demande (`suivi de commande`, confiance 96 %, client neutre),
   retrouve la commande et l'état réel du colis via l'API Whatnot, et vérifie **27 garde-fous**.
3. Aucun ne bloque → la réponse est composée depuis un gabarit, avec le vrai
   transporteur et le vrai numéro de suivi, puis part automatiquement après un délai
   d'annulation de 15 secondes.
4. La décision entière est écrite dans un journal d'audit.

Le même client écrit « La carte est abîmée, je veux un remboursement ». Là, l'outil
**n'envoie rien** : il détecte une demande financière, prépare un brouillon, liste les
informations à récupérer et laisse le salarié décider.

### Répartition typique

| Type de demande | Traitement |
|---|---|
| Suivi de commande, délai d'expédition, regroupement de colis, facture, remerciement | **envoi automatique** |
| Produit manquant dans le colis | réponse enregistrée (bordereau d'envoi + photo des produits numérotés), à valider en un clic — automatisable |
| Colis non reçu, article endommagé, mauvais produit | réponse enregistrée adaptée à l'état réel du colis, à valider |
| Retour, remboursement, annulation, paiement, authenticité, changement d'adresse | brouillon rédigé par le modèle, à valider |
| Message agressif, menace juridique, litige / chargeback | escalade prioritaire, jamais d'envoi automatique |

---

## Architecture

```
┌─────────────────────────┐        ┌──────────────────────────────┐
│  Chrome du salarié      │        │  Relais local (Node)         │
│                         │        │  127.0.0.1:8787              │
│  whatnot.com            │        │                              │
│   └─ extension          │───────▶│  1. classification (Claude)  │
│       · lit le fil      │  HTTP  │  2. contexte commande        │
│       · panneau latéral │  local │  3. 27 garde-fous            │
│       · écrit + envoie  │◀───────│  4. décision + gabarit       │
└─────────────────────────┘        │  5. journal d'audit          │
                                   └──────────────┬───────────────┘
                                                  │
                                   ┌──────────────▼───────────────┐
                                   │ data/                        │      ┌──────────────────┐
                                   │  catalog.json (commandes,    │◀─────│  API Whatnot     │
                                   │               colis, suivis) │ sync │  2 requêtes / s  │
                                   │  links.json  (client↔cmd)    │ 5 min└──────────────────┘
                                   │  replies.json (vos réponses) │
                                   │  history.jsonl (historique   │
                                   │                 anonymisé)   │
                                   │  orders.csv  (export, option)│
                                   │  audit.jsonl (journal)       │
                                   │  config.json (seuils)        │
                                   └──────────────────────────────┘
```

**Pourquoi un relais séparé et pas tout dans l'extension** : la clé API Anthropic reste
sur le poste et n'entre jamais dans le navigateur, où n'importe quel script tiers chargé
par whatnot.com pourrait la lire. Le relais centralise aussi les quotas, le
coupe-circuit et le journal — l'extension et le runner Playwright partagent donc
exactement la même politique, sans logique dupliquée.

| Dossier | Rôle |
|---|---|
| `core/` | Moteur de décision. Fonctions pures, sans I/O ni horloge implicite. C'est le code à lire en premier. |
| `server/` | Relais local : HTTP, appel du modèle, client et catalogue API Whatnot, rapprochement client ↔ commande, journal. |
| `extension/` | Extension Chrome MV3 (aucune étape de build). |
| `agent/` | Runner Playwright autonome, **optionnel**. |
| `scripts/` | Outils en ligne de commande : calibrage des seuils, diagnostic de l'API, analyse de l'historique. |
| `test/` | 318 tests, dont un par garde-fou, un faux serveur Whatnot et le relais lancé pour de bon. `npm test` |

---

## Installation

**Le plus simple :** installez Node.js (version LTS, nodejs.org), téléchargez le dossier,
puis double-cliquez **`Demarrer-SAV.bat`** (Windows) ou **`Demarrer-SAV.command`** (Mac).
Le lanceur installe les composants la première fois, crée le fichier `.env` avec
l'**envoi automatique désactivé** (brouillons seulement), puis démarre le relais et
affiche le jeton d'accès. Il sert ensuite à redémarrer le relais chaque jour. Passez
alors directement à l'étape 4 (extension Chrome). Sur Mac, au premier lancement :
clic droit → Ouvrir.

**La clé Anthropic** (nécessaire au tri des demandes et à l'analyse de l'historique) :
double-cliquez **`Configurer-cle-Anthropic.bat`** (Windows) ou
**`Configurer-cle-Anthropic.command`** (Mac), collez la clé créée sur
console.anthropic.com, validez. Elle n'est pas affichée, est vérifiée auprès d'Anthropic,
puis écrite dans `.env` — nulle part ailleurs. Fermez ensuite la fenêtre du relais et
relancez `Demarrer-SAV` : la clé n'est lue qu'au démarrage. Ne la collez jamais dans un
message, un e-mail ou une conversation.

Les étapes manuelles équivalentes :

### 1. Le relais

```bash
npm install
cp .env.example .env
```

Renseignez dans `.env` au minimum :

```
ANTHROPIC_API_KEY=sk-ant-...
SAV_SELLER_NAME=Nino            # signature en bas des réponses
SAV_SHOP_NAME=Nino Cards
SAV_SHIPPING_SLA=Expédition sous 3 jours ouvrés après le live.
SAV_RETURN_POLICY=Retour accepté sous 14 jours si l'article n'est pas conforme.
```

Puis :

```bash
npm start
```

Le relais affiche un **jeton d'accès** au démarrage. Copiez-le, il sert à l'étape 4.

### 2. L'API Whatnot — commandes, colis et suivis en direct

Whatnot expose désormais une API vendeur. Le relais s'en sert pour savoir, à tout
moment, **ce que contient une commande, où en est son colis et quel est son numéro
de suivi**.

**Sous Windows, le plus simple : double-cliquez `Configurer-cle-Whatnot.bat`.** La clé
se colle dans la fenêtre (elle ne s'affiche pas), elle est essayée en lecture auprès de
Whatnot — le script dit si les commandes sont lisibles et si Whatnot indique l'acheteur
— puis rangée dans les variables d'environnement de votre session Windows (`setx`),
jamais dans le dossier de l'outil. Relancez ensuite `Demarrer-SAV`.

**Un autre logiciel utilise déjà l'API ?** Créez une **nouvelle** clé (« Generate new
token » dans l'onglet « Personal access tokens » du tableau de bord développeur) : les
clés coexistent, chacune avec son nom et ses droits. N'utilisez pas « Regenerate » sur
la clé existante : cela la remplace, et le logiciel qui s'en sert s'arrête aussitôt. Le
quota d'appels peut être commun au compte : le relais se limite à **une requête par
seconde** (`WHATNOT_API_PER_SECOND` pour changer), quand Whatnot en annonce deux.

À la main : créez une clé en ne cochant **que les droits de lecture**, puis passez-la par
une variable d'environnement — jamais dans un fichier du projet, `.env` compris :

```bash
export WHATNOT_API_KEY=...
npm run whatnot:check      # diagnostic, en lecture seule
npm start
```

L'adresse par défaut est `https://api.whatnot.com/seller-api/rest/v2`, avec l'en-tête
`Authorization: Bearer <clé>`.

#### Deux règles appliquées par le code

**Lecture seule.** Le relais ne crée, ne modifie, n'annule ni ne supprime rien chez
Whatnot. Ce n'est pas une convention : le client HTTP refuse toute méthode autre que
`GET` avant d'ouvrir une connexion, et n'expose aucune opération d'écriture. Un test le
vérifie sur chaque appel émis. Pour les sessions Claude Code ouvertes sur ce dépôt,
`.claude/settings.json` interdit en plus les outils d'écriture du connecteur Whatnot
(création ou modification de produit, stock, annulation de commande, étiquette, numéro
de suivi, génération de rapport, déconnexion).

**Aucune donnée acheteur dans les fichiers.** Ni nom, ni adresse, ni e-mail, ni même le
pseudo. Le relais a besoin de reconnaître un client d'une conversation à l'autre, pas de
savoir qui il est : il écrit donc une **empreinte** du pseudo, salée par une valeur
propre à votre installation (`data/.salt`). `catalog.json`, `links.json` et le journal
d'audit ne contiennent que des empreintes ; les extraits de messages conservés au
journal sont masqués (e-mail, téléphone, moyens de paiement). Si l'API se met un jour à
renvoyer l'acheteur, seul son pseudo est lu, le temps d'en calculer l'empreinte — un
test vérifie qu'aucun fichier n'en garde trace.

```
1. Authentification
  ✓ compte  maboutique (FR, EUR)
2. Ressources
  ✓ commandes  20 lue(s)  [/orders]
  ✓ colis  20 lu(s)  [/shipments]
3. Identite de l'acheteur
  ! non renvoyee  `buyer` et `recipient` sont vides sur tout l'echantillon
4. Apercu d'une commande reconstituee
     commande      #1700000004
     avancement    delivered
     transporteur  Colissimo a domicile
     suivi         8J00000000017
```

Si une étape échoue, le script dit laquelle et quoi régler. L'adresse de base, le
mode d'authentification et chaque chemin de ressource se surchargent par variable
d'environnement (`WHATNOT_API_BASE_URL`, `WHATNOT_API_AUTH_HEADER`, `WHATNOT_API_PATHS`)
sans toucher au code.

#### Ce que l'API apporte, et ce qu'elle ne donne pas

| | |
|---|---|
| Contenu de la commande, montant, statut | ✅ |
| Transporteur, **numéro de suivi**, livraison à domicile ou en point relais | ✅ |
| Date limite d'expédition | ✅ |
| Regroupement de plusieurs commandes dans un colis | ✅ |
| **Messagerie** (lire ou envoyer un message) | ❌ aucun point d'accès — l'extension reste nécessaire |
| **Identité de l'acheteur** | ❌ les champs `buyer` et `recipient` existent mais reviennent vides |

Ce dernier point est le seul vrai manque : l'API sait tout d'une commande, sauf **à
qui elle appartient**. Trois moyens de le combler, cumulables :

1. **Vérifier les droits de l'application côté Whatnot.** Les champs existent dans les
   réponses ; ils sont peut-être soumis à une permission « données acheteur ». Le jour
   où ils sont renseignés, le rapprochement devient automatique sans rien changer :
   le relais les lit déjà.
2. **Déposer l'export de commandes** dans `data/orders.csv` (étape suivante). L'export
   porte le pseudo de l'acheteur, l'API apporte le suivi à jour : les deux se
   complètent.
3. **Rattacher d'un clic dans le panneau.** Le salarié colle le numéro de commande ou
   le lien du dashboard ; le lien est mémorisé et vaut aussi pour les autres commandes
   du même colis.

#### Le rapprochement client ↔ commande

| Origine | Certitude | Envoi automatique d'un suivi |
|---|---|---|
| l'API renvoie l'acheteur et son pseudo correspond | vérifiée | oui |
| un salarié a rattaché ce client à cette commande | vérifiée | oui |
| l'export CSV associe ce pseudo à cette commande | vérifiée | oui |
| le client **cite** un numéro de commande | non vérifiée | **non** — confirmation d'un clic |
| un article ressemble à ce qu'il décrit | proposition | **non** — le salarié choisit |

Pourquoi un numéro cité ne suffit pas : les identifiants de commande sont numériques et
se suivent. Répondre automatiquement à « où en est la commande 1668280000 ? » reviendrait
à dire à n'importe qui où et quand un autre client reçoit son colis. La commande est donc
présentée au salarié, pré-remplie, avec un bouton **Oui, la rattacher**.

#### Pourquoi un catalogue local

L'API est limitée à **2 requêtes par seconde**, et reconstituer
« commande → articles → colis → suivi » en demande trois ou quatre. Le relais tient donc
un catalogue local (`data/catalog.json`), synchronisé toutes les 5 minutes avec un budget
de requêtes par cycle, et ne fait un appel direct que pour rafraîchir un colis en cours
d'acheminement au moment où un client en parle.

```bash
curl -s -H "x-sav-token: VOTRE_JETON" http://127.0.0.1:8787/v1/whatnot        # état du catalogue
curl -s -X POST -H "x-sav-token: VOTRE_JETON" http://127.0.0.1:8787/v1/whatnot/sync   # forcer une synchro
```

Pour essayer sans jeton réel, un faux serveur reproduit les réponses de l'API :

```bash
npm run whatnot:mock          # dans un terminal
WHATNOT_API_BASE_URL=http://127.0.0.1:8799/seller-api/rest/v2 WHATNOT_API_KEY=test npm start
```

### 3. L'export de commandes (complément)

Avec l'API, l'export n'est plus indispensable pour le suivi. Il garde un rôle précis :
**c'est lui qui dit quel pseudo a passé quelle commande**, ce que l'API ne renvoie pas.
Sans jeton API, il reste la seule source de contexte.

Sans numéro de suivi, « votre colis est parti » ne vaut rien — le garde-fou
`missing_context` bloquerait l'envoi. Téléchargez votre export de commandes depuis le
dashboard Whatnot et déposez-le en `data/orders.csv`.

Les noms de colonnes ne sont pas codés en dur : le relais reconnaît les intitulés
français et anglais courants. Vérifiez ce qu'il a compris :

```bash
curl -s -H "x-sav-token: VOTRE_JETON" http://127.0.0.1:8787/v1/orders
```

```json
{
  "orderCount": 143,
  "recognizedFields": ["reference","buyer","status","totalAmount","carrier","trackingNumber"],
  "missingFields": ["trackingUrl","shippedAt"]
}
```

`trackingUrl` manquant n'est pas un problème : le lien est reconstruit à partir du
transporteur (Colissimo, Mondial Relay, Chronopost, UPS, DHL, FedEx, DPD, GLS, USPS).
Un transporteur absent de cette liste laisse le champ vide, et la conversation part en
relecture humaine plutôt que de recevoir un lien inventé. Pour en ajouter un, éditez
`TRACKING_URLS` dans `server/orders.js`.

Le fichier est rechargé automatiquement dès que sa date de modification change : il
suffit de déposer un export frais.

### 4. L'extension Chrome

1. `chrome://extensions` → activez **Mode développeur**
2. **Charger l'extension non empaquetée** → sélectionnez le dossier `extension/`
3. Ouvrez les options de l'extension, collez le jeton, enregistrez, cliquez
   **Tester la connexion**

### 5. Lecture de la page — rien à régler sur Whatnot

Sur la messagerie du tableau de bord vendeur (`/dashboard/inbox`), l'extension reconnaît
la page à ses repères (`conversation-messages`, `conversation-message`,
`conversation-preview`, `input-message`…) : **aucune calibration n'est nécessaire**, et
une calibration faite auparavant est ignorée. Ouvrez une conversation, cliquez **SAV**,
puis **⋯** (Outils) et **Vérifier la lecture de la page** : il doit afficher « Messagerie
Whatnot reconnue ».

Deux particularités de cette page sont prises en compte :

- **les listes sont virtualisées** : seuls les messages proches de l'écran existent dans
  la page. Pour lire un fil entier (collecte de l'historique), l'outil le remonte
  jusqu'en haut, puis le redescend pas à pas en relevant les messages, et le laisse en
  bas. Chaque message porte un numéro stable qui évite doublons et trous ;
- **si vous avez remonté le fil** pour relire un échange, l'analyse automatique attend :
  les derniers messages ne sont plus dans la page, et un ancien message serait pris pour
  le plus récent. Elle reprend dès que le fil est revenu en bas.

L'auteur d'un message se lit dans la structure de la page (boutique à droite, client à
gauche avec son avatar), les dates dans les séparateurs centrés (« Hier 09:12 »,
« 12 nov. 16:20 » ; une heure seule désigne aujourd'hui) et dans l'ancienneté affichée
par la liste des conversations (« 5 m », « 2 h », « 3 j »).

**Sur une autre interface**, ou si Whatnot refond la sienne, l'extension retombe sur des
heuristiques et sur la calibration au clic : **Calibrer l'interface** vous demande de
désigner :

1. la zone contenant la liste des messages ;
2. **une bulle envoyée par votre boutique** (c'est ce qui permet de distinguer vos
   messages de ceux du client — l'étape la plus importante) ;
3. le champ de saisie ;
4. le bouton d'envoi ;
5. le nom du client ;
6. une conversation dans la **liste** des conversations (sert uniquement à la collecte de
   l'historique ; l'étape peut être passée).

**Vérifier la lecture de la page** (bouton **⋯** du panneau) dit à tout moment ce qui est
détecté et ce qui manque. Son bouton
**Rapport de structure** produit une description de la page à transmettre pour un
réglage à distance : noms de balises et de classes, dimensions, et « forme » des textes
(lettres remplacées par `x`, chiffres par `9`, jours et mois par leur catégorie). Il ne
contient ni texte de message ni pseudo, et s'affiche en entier avant envoi. C'est le
document à envoyer si la lecture se dérègle.

---

## Régler les seuils avant de laisser partir des messages

Ne branchez pas l'envoi automatique sur de vrais clients avant d'avoir vu le moteur
tourner sur vos propres messages. L'outil en ligne de commande n'envoie rien à
personne :

```bash
node scripts/demo.js "Bonjour, où en est ma commande ?"
node scripts/demo.js --name marie_lecoq "Je veux un remboursement, la carte est abîmée"
node scripts/demo.js --file scripts/scenarios.json     # 15 cas types d'un coup
```

Sortie :

```
──────────────────────────────────────────────────────────────────────────────
Client   : marie_lecoq
Message  : Bonjour, où en est ma commande ?
──────────────────────────────────────────────────────────────────────────────
 ENVOI AUTO   Suivi de commande   confiance 96 %   sentiment 0   urgence 1
Résumé   : Le client demande où en est sa commande.
Commande : WN-1001 (buyer) — expediee

Réponse (gabarit, envoyable seule) :
    Bonjour Marie,

    Votre commande est bien partie. Vous pouvez suivre le colis ici :
    Mondial Relay — 8H1234567890
    ...
```

Collez-y vos 30 derniers messages clients réels. Si des cas partent en automatique
alors qu'ils ne devraient pas, resserrez ; si trop de cas simples partent en relecture,
regardez **quel** garde-fou a bloqué (il est affiché) et ajustez le bon.

### Progression recommandée

| Semaine | Réglage |
|---|---|
| 1 | `autoSendEnabled: false` — brouillons uniquement. Mesurez le gain de temps et lisez le journal. |
| 2 | Activez l'envoi automatique sur `greeting_thanks` et `invoice_request` seulement, `autoSendDelayMs: 30000`. |
| 3 | Ajoutez `order_status` et `shipping_delay` si le journal est propre. Descendez le délai à 15 s. |
| 4+ | Relisez `topBlockers` dans les statistiques : c'est la liste de ce qui vous coûte encore du temps humain. |

---

## Les réponses enregistrées

Les messages que votre équipe envoie déjà, écrits une fois, que le relais **remplit avec
les données réelles de la commande** : prénom du client, contenu du colis, transporteur,
numéro de suivi, livraison à domicile ou en point relais, état de livraison.

Dans le panneau, une liste déroulante **Réponse** propose celle qui correspond à la
demande (marquée ★), et laisse choisir n'importe quelle autre. La rédaction du modèle
reste disponible en dernier choix, pour les cas sans réponse enregistrée.

### La procédure « produit manquant »

Quand un client signale qu'il manque un produit, la réponse proposée est toujours la
même demande de pièces :

```
Bonjour Marie,

Merci de nous avoir prévenus, nous allons vérifier cela.

Pour lancer la vérification, pouvez-vous nous envoyer :
1. une photo du bordereau d'envoi qui se trouve à l'intérieur de votre colis ;
2. une photo de tous les produits reçus, avec le numéro inscrit sur chaque produit bien visible.

D'après notre préparation, votre colis contenait : bol pokémon, 2 × mug Evoli.

Dès réception de ces éléments, nous comparons avec notre préparation et nous revenons vers vous.
```

La ligne « votre colis contenait… » vient de l'API : ce sont les articles de **toutes**
les commandes regroupées dans le colis. Elle n'apparaît que si ce contenu est connu en
entier et que la commande est bien rattachée au client.

Par défaut cette réponse est proposée au salarié, qui l'envoie d'un clic. Comme elle
n'engage ni argent ni décision, elle peut partir seule : ajoutez `missing_item` à
`autoSendIntents` dans `data/config.json`. Les garde-fous restent actifs — un client qui
réclame un remboursement dans le même message repasse en relecture.

### Réponses fournies

| Réponse | Proposée quand |
|---|---|
| Produit manquant — demande du bordereau et des photos | un produit manque dans le colis |
| Mauvais produit reçu — demande du bordereau et des photos | produit reçu à la place d'un autre |
| Article endommagé — demande de photos | article abîmé |
| Colis non reçu — le suivi indique « livré » | le colis est annoncé livré ; le texte renvoie vers le point relais ou vers la boîte aux lettres et les voisins selon le mode de livraison |
| Colis non reçu — encore en cours d'acheminement | le colis a un numéro de suivi et n'est pas livré |
| Colis non reçu — pas encore expédié | le colis n'est pas parti ; donne la date limite d'expédition |
| Suivi, délai, regroupement, facture, prochain live, giveaway, remerciement | les demandes envoyées automatiquement |

Ces textes sont un point de départ : les trois derniers « colis non reçu » et les
demandes de photos pour article endommagé ou mauvais produit sont des propositions de ma
part, construites sur le modèle de votre procédure. **Remplacez-les par vos propres
messages.**

### Ajouter ou modifier vos messages

Options de l'extension → **Réponses enregistrées**. Pour chaque réponse : un titre, les
demandes pour lesquelles la proposer, éventuellement l'état du colis requis, et le texte.
Un aperçu se met à jour pendant la saisie, avec un colis d'exemple dans l'état de votre
choix.

Le texte peut contenir des variables et des passages conditionnels :

```
{{greeting}}

Votre colis {{carrier}} a pris du retard.{{#if trackingNumber}} Suivi : {{trackingNumber}}.{{/if}}
{{#if isPickupPoint}}Il sera à retirer en point relais.{{else}}Il sera livré à votre adresse.{{/if}}

{{sellerName}}
```

| Variable | Contenu |
|---|---|
| `greeting` | « Bonjour Marie, » (ou « Bonjour, » si le pseudo n'est pas un prénom) |
| `sellerName`, `shopName` | signature et nom de la boutique |
| `orderRef`, `items`, `parcelItems` | numéro de commande, ses articles, contenu complet du colis |
| `carrier`, `trackingNumber`, `trackingUrl` | transporteur, numéro et lien de suivi |
| `deliveryMode`, `shippedLine` | « en point relais » / « à domicile », phrase d'annonce d'expédition |
| `shipByDate` | date limite d'expédition, dans la langue du client |
| `returnPolicy`, `shippingSla`, `nextShowLabel` | réglages de la boutique |
| `hasOrder`, `isPending`, `isShipped`, `isDelivered`, `isCancelled`, `isPickupPoint`, `isHomeDelivery` | pour les passages conditionnels |

Trois règles protègent les envois :

- **Une donnée absente se voit.** Dans un brouillon, elle apparaît entre crochets —
  `[numéro de suivi ?]` — avec un avertissement, et le bouton Envoyer refuse le texte
  tant qu'il en reste.
- **Un envoi automatique exige un texte complet.** Si une variable manque, la réponse ne
  part pas : elle est proposée au salarié.
- **Un texte invalide n'est pas enregistré.** Variable inconnue ou bloc mal fermé : l'éditeur
  dit laquelle.

Une réponse portant le même identifiant qu'une réponse fournie la remplace ;
« Rétablir le texte par défaut » revient en arrière. Vos réponses sont dans
`data/replies.json`, un fichier lisible que vous pouvez aussi éditer ou sauvegarder à la
main. Les statistiques indiquent quelles réponses servent le plus, et lesquelles sont
souvent retouchées avant envoi — signe d'un texte à revoir.

## Partir de vos vraies conversations : historique et typologie

Avant de régler quoi que ce soit, l'outil peut relire ce que la boutique a réellement
reçu et répondu ces 3 à 6 derniers mois. Il en tire trois choses : **la typologie des
demandes** (quels types, en quelles proportions), **les réponses que vous envoyez déjà
à l'identique**, et des **propositions de réponses enregistrées** rédigées avec vos
propres mots.

### 1. Collecter (dans le panneau, sur la messagerie Whatnot)

Ouvrez une conversation, cliquez **SAV**, puis **⋯** (Outils) et **Collecter
l'historique**.
L'écran d'accueil fait d'abord un essai sur la conversation ouverte — « 4 messages lus
(2 du client, 2 de la boutique), dates reconnues sur 100 % ». S'il annonce zéro message
de la boutique ou zéro du client, ne lancez pas la collecte : envoyez le rapport de
structure (Outils, « Vérifier la lecture de la page »). S'il affiche des « formes de date non reconnues », transmettez-les
aussi : ce sont des gabarits (`‹jour›. 99:99`), sans aucun texte, qui permettent de
compléter la lecture des dates. Choisissez la période (3 ou 6 mois) et le volume, puis
**Lancer la collecte**.

Le collecteur fait ce que ferait un salarié qui relirait sa messagerie : il ouvre les
conversations une à une, de la plus récente à la plus ancienne, remonte chaque fil
jusqu'en haut, et transmet le texte au relais. Comptez environ cinq secondes par
conversation (davantage pour les fils très longs), onglet au premier plan.

- **Lecture seule.** Rien n'est écrit ni envoyé ; le collecteur n'utilise pas le champ
  de saisie. Pendant la collecte, l'analyse et l'envoi automatiques sont suspendus, et
  tout envoi est refusé.
- **Il s'arrête seul** quand cinq conversations d'affilée sont plus anciennes que la
  période demandée, à la fin de la liste, ou au volume choisi. **Arrêter** fonctionne à
  tout moment.
- **Il reprend où il s'est arrêté.** Une conversation déjà lue et sans nouveau message
  est sautée : la collecte peut se faire en plusieurs fois.
- **Les conversations non lues ne sont jamais ouvertes.** Ouvrir une conversation la
  fait passer en « lue » dans Whatnot, ce qui fausserait le suivi de l'équipe : le
  collecteur reconnaît les non lues (aperçu en gras dans la liste), les laisse telles
  quelles et les compte à part. Elles seront collectées à une prochaine passe, une fois
  traitées. Dans le doute sur l'état d'une ligne, elle est tenue pour non lue. Hors
  Whatnot, cet état n'est pas détectable : l'écran d'accueil l'indique.

Si l'essai ou la ligne d'état montre une lecture incorrecte (aucune date reconnue,
presque aucun message de la boutique), la collecte ne vaut rien : **Effacer l'historique
collecté et repartir de zéro**, en bas de l'écran Historique, la supprime sans rien
toucher dans Whatnot.

À moins de 50 demandes par jour, six mois représentent jusqu'à quelques milliers de
conversations. Quelques centaines suffisent pour une typologie fiable ; le reste affine
les pourcentages.

### 2. Aucune donnée client dans le fichier

L'historique est écrit dans `data/history.jsonl`, sur le poste, hors du dépôt. Avant
écriture, le relais retire de chaque message : le pseudo du client et ses morceaux (avec
ou sans accents), le prénom après une salutation, les adresses e-mail, numéros de
téléphone et moyens de paiement, les adresses postales, les « je m'appelle … » et la
signature en fin de message. Une conversation est désignée par une empreinte, jamais
par un pseudo.

```
Bonjour [PRENOM],
Votre colis 8J00000000017 est parti.
c est [CLIENT], mon mail [EMAIL_MASQUE] — livraison au [ADRESSE_MASQUEE], [VILLE_MASQUEE]
```

Limite : un nom écrit en toutes lettres au milieu d'une phrase, sans rien qui
l'annonce, ne se reconnaît pas de façon fiable. Ne partagez pas ce fichier ; supprimez-le
une fois la typologie établie si vous ne comptez pas relancer l'analyse.

### 3. Analyser

Dans les options de l'extension, onglet **Historique**, cliquez
**Analyser** — ou, en ligne de commande :

```bash
npm run history:analyze                  # 6 derniers mois
npm run history:analyze -- --months 3    # 3 derniers mois
npm run history:analyze -- --no-llm      # sans modèle : réponses récurrentes seules
npm run history:analyze -- --min 5       # « récurrente » à partir de 5 envois (3 par défaut)
```

L'analyse :

1. découpe chaque conversation en échanges « demande du client → réponse de la
   boutique » ;
2. regroupe les réponses quasi identiques, prénom, numéros et liens mis à part — ce
   comptage se fait sans modèle ;
3. fait classer les demandes par le modèle dans la taxonomie, les demandes identiques
   une seule fois ; ce qui n'entre dans aucun type reçoit un libellé, et un libellé qui
   revient au moins trois fois est signalé comme **type manquant** ;
4. fait transformer chaque réponse récurrente en gabarit : vos mots, avec
   `{{greeting}}`, `{{trackingNumber}}`, `{{sellerName}}`… à la place de ce qui change.
   Un gabarit invalide est écarté.

Seuls des textes déjà nettoyés sont transmis au modèle.

### 4. Lire le résultat et adopter les propositions

- `data/history-report.md` : le rapport complet, avec les exemples.
- Le tableau des options : par type de demande, le nombre, la part, la proportion déjà
  traitée par un texte récurrent, et s'il existe une réponse enregistrée. Une ligne
  fréquente marquée « non » est une réponse à écrire.
- **Propositions issues de l'historique** : chaque proposition indique combien de fois
  le texte d'origine a été envoyé, et si elle recoupe une réponse existante. **Ouvrir
  dans l'éditeur** la charge comme une nouvelle réponse ; elle n'entre dans la
  bibliothèque qu'après votre relecture et un clic sur **Enregistrer**. **Écarter** la
  retire ; une proposition traitée ne revient pas à l'analyse suivante.

Rien n'est activé automatiquement, et l'analyse ne modifie ni la bibliothèque ni la
liste des demandes envoyables seules.

## Les consignes de la boutique (`sav-messages.json`)

Le circuit de travail tient en cinq temps :

1. **collecter** les conversations (panneau, « Ma journée », étape 1 « Mettre à jour l'historique ») ;
2. **exporter** le CSV (options, « Suivi et export ») et le donner à Claude dans une
   conversation ;
3. Claude en tire vos **messages types**, vos **règles** et la liste des **dossiers à
   reprendre**, dans un fichier `sav-messages.json` ;
4. ce fichier **revient dans l'extension** : options, onglet **Consignes**, bouton
   **Choisir le fichier** (l'import part dès le fichier choisi) ;
5. chaque réponse est **validée à la main** dans le panneau.

Le fichier n'est pas dans le dépôt : il est rangé dans `data/consignes.json`, sur votre
poste. Un nouvel import remplace le précédent en entier ; « Retirer les consignes »
revient aux réponses enregistrées.

### Ce que le fichier contient

| Rubrique | Contenu |
|---|---|
| `messages` | vos messages : `id`, `categorie`, `quand`, `condition` (ce qui doit être vrai pour l'envoyer), `mode` (`auto`, `brouillon`, `humain`), `texte` avec des `{variables}` |
| `defauts_connus` | produits dont le défaut a déjà été signalé |
| `clients_a_reprendre` | dossiers à rouvrir : priorité, référence de la conversation, sujet, raison, vérification à faire, réponse préparée |
| `colis_bloques_…` | colis en souffrance, avec la date limite Whatnot |
| `adresse`, `mode_global` | tutoiement ou vouvoiement ; `brouillon` tant que rien ne part seul |

Variables remplies par l'outil : `{salut}` (« Bonjour Julie ! », « Bonsoir ! » après
18 h, sans prénom s'il n'est pas lisible dans le pseudo), `{date_live}`, `{transporteur}`,
`{etat_suivi}`, `{date_limite}`, `{date_limite_whatnot}`, `{numero_commande}`,
`{numero_article}`, `{produit}`, `{montant}`. Les autres (`{codes}`, `{date_retour}`,
`[JOUR]`, `[HEURE]`…) restent des trous `[… ?]` à compléter : **un texte à trous ne
part pas**.

### Comment un message est choisi

Tant que des consignes sont chargées, **tout est proposé en brouillon** : le mode `auto`
d'un message dit seulement qu'il est simple, `humain` qu'une personne doit vérifier et
décider. Dans l'ordre :

1. un partage de live ou un message vide est ignoré ;
2. tous les messages du client depuis votre dernière réponse sont lus ensemble ; s'il
   pose deux questions, le brouillon répond aux deux ;
3. colère, menace, santé, usurpation : une personne ;
4. pour une question d'expédition, **la commande et le suivi sont lus d'abord** ;
5. la `condition` du message est rappelée dans le panneau (« À vérifier »), les variables
   sont remplies, ce qui manque est listé.

L'expédition suit l'état réel du colis dans l'API Whatnot :

| Situation | Message |
|---|---|
| Étiquette créée, commande de moins de 5 jours | `exp_preparation` |
| Colis pris en charge, Colissimo | `exp_parti_colissimo` |
| Colis pris en charge, Mondial Relay | `exp_parti_mondial` |
| Commande de 5 à 10 jours sans départ constaté | aucun message : une personne vérifie à l'entrepôt |
| Plus de 10 jours, ou deuxième relance | `exp_bloque`, une personne |
| Le client dit que le transporteur n'a pas le colis | `exp_transporteur_dit_non_recu`, une personne |
| Aucune commande rattachée au client | aucun message sur le suivi |

Une **étiquette créée n'est pas un départ** : Whatnot donne un numéro de suivi dès la
création de l'étiquette, l'outil attend que le transporteur ait pris le colis en charge
avant de proposer « parti ». Un message déjà envoyé dans le fil n'est pas proposé une
seconde fois. La **date limite Whatnot** est la plus proche de « achat + 30 jours » et
« livraison + 14 jours » : le panneau alerte à 5 jours de l'échéance et quand elle est
passée.

Avec une clé Anthropic, le modèle choisit le message parmi les vôtres et rédige un
brouillon libre en complément ; les règles ci-dessus passent devant son choix (il ne peut
pas faire dire « parti » à un colis qui ne l'est pas). **Sans clé, ou si le modèle ne
répond pas, le choix se fait par mots-clés** : le panneau le dit, et le journal garde la
cause (`llm_cle_absente`, `llm_cle_refusee`, `llm_credit_epuise`, `llm_quota`,
`llm_delai`, `llm_reseau`, `llm_refus_modele`).

Pendant la saisie, le panneau signale les formules à éviter (« vois avec Whatnot » sans
le chemin, « bjr », promesse de remboursement, « comme déjà dit »…) et quelques fautes
fréquentes. Ce sont des avertissements : la décision reste à la personne qui envoie.

### Les dossiers à reprendre

Ils ont leur onglet dans le panneau, **« À reprendre »**, triés par priorité, avec le
pseudo retrouvé en direct, le sujet, la raison, **ce qu'il faut vérifier**, la date
limite Whatnot et un aperçu de la réponse (« Réponse prête » ou « À compléter : … »).
Un clic sur le dossier ouvre la conversation et place la réponse du fichier en
brouillon ; **« Envoyer et suivant »** l'envoie et ouvre le dossier d'après. Rien n'est
envoyé en masse, ni sans validation : un dossier a pu bouger depuis l'export, et le
panneau le signale quand c'est le cas.

**Le colis est vérifié à l'ouverture**, quand la clé Whatnot est installée et que la
commande du client est connue : état et numéro de suivi sont relus chez Whatnot, reportés
dans la réponse (`{etat_suivi}`, `{transporteur}`…), et une alerte s'affiche si la
réalité contredit le texte préparé (colis déjà livré, commande annulée, colis en point
relais, date limite de dépôt dépassée). La commande est connue quand Whatnot indique
l'acheteur, quand le client cite son numéro dans la conversation, ou après un
rattachement d'un clic dans le panneau — fait une fois, retenu ensuite (sous forme
d'empreinte, sans le pseudo). Le fichier de consignes, lui, ne peut pas porter ce lien :
l'export qu'analyse Claude ne contient ni pseudo ni numéro de commande.

Dans la réponse, **« Voir ses commandes »** liste d'un clic les commandes rattachées à ce
client (six au plus), avec l'état de chaque colis relu à l'instant chez Whatnot et le
numéro de suivi à copier.

Les références du fichier sont celles de **votre** historique : elles ne se retrouvent
que sur un poste dont le relais a collecté ces conversations.

## Suivi des dossiers et exports CSV

L'historique collecté sert aussi à voir **où en sont vos dossiers** et à **sortir les
données** pour les travailler ailleurs. Options de l'extension, rubrique « Suivi et
export ».

### Le suivi

Chaque conversation reçoit un état, calculé sans modèle :

| État | Règle |
|---|---|
| **En attente de la boutique** | le client a écrit en dernier — sauf simple « merci » après une réponse, et sauf partage de live |
| **En attente du client** | votre dernier message lui demandait quelque chose (question, bordereau, photo) |
| **Répondu, à vérifier** | vous avez répondu, mais le client avait relancé au moins deux fois, ou a reçu deux fois le même texte |
| **Répondu** | réponse donnée sans rien demander, pas de retour du client |
| **Clos** | le client a remercié ou confirmé la réception |

Les partages de live (carte « vendeur • date • heure », lien vers un live) et les
messages vides ne comptent ni comme une demande ni comme une relance. Un message sans
date lisible prend celle du message daté suivant (colonne `date_approx` de l'export), et
un message lu deux fois n'est gardé qu'une fois.

et une ancienneté : moins d'un jour, 1 à 7 jours, **plus de 7 jours** (le dossier oublié).
L'attente court depuis le premier message resté sans réponse. La liste des dossiers en
attente donne, pour chacun, une référence, le dernier message du client et le vôtre.

**Dans le panneau, sur Whatnot — onglet « Dossiers ».** C'est la vue de travail. À
l'ouverture du panneau, l'outil parcourt la liste des conversations **sans en ouvrir
aucune** (3 derniers mois, quelques secondes) et range chacune, pseudo à l'appui :

| Sous-onglet | Ce qu'on y trouve |
|---|---|
| **À traiter** | les non lues, les lues restées sans réponse (d'après l'historique, ou d'après l'aperçu de la liste quand la collecte n'est pas encore passée), les « répondu, à vérifier » ; repliées en dessous, celles où vous attendez le client |
| **À reprendre** | les dossiers des consignes, par priorité, avec la réponse déjà écrite (présent quand un fichier de consignes est importé) |
| **Responsable** | ce qu'un salarié a passé au responsable (N+1) pour décision |
| **Traités** | ce qui a été marqué traité, ou répondu depuis le panneau |

Le parcours tient en trois gestes :

1. **cliquer un dossier** : la conversation s'ouvre et le panneau passe sur l'onglet
   **Réponse**, avec le nom du client, ce qu'il faut vérifier avant d'envoyer et le
   message proposé ;
2. **Envoyer** (ou, s'il n'y a rien à envoyer, **Traité** / **Responsable (N+1)**) ;
3. **Dossier suivant** : le panneau enchaîne sur le dossier d'après, dans l'ordre de la
   liste, puis revient sur ceux qui ont été sautés. « ← Liste » revient à la liste à
   tout moment.

Dans la liste, **Traité** et **Responsable** classent un dossier sans l'ouvrir, **À traiter** le
remet dans la file, et « Plus anciens d'abord ⇅ » inverse l'ordre. Le nombre de dossiers
à traiter reste visible sur l'onglet et sur la pastille « SAV » quand le panneau est
replié. Si le client réécrit après coup, la ligne de la liste change : un dossier traité
**revient dans « À traiter »**, un dossier passé au responsable y reste avec la mention
« le client a réécrit depuis ». Ces états vivent dans `data/suivi.json`, désignés par empreinte, et se
partagent donc entre les postes qui utilisent le même relais. Les pseudos sont lus sur
la page au moment du parcours : le relais s'en sert pour retrouver une empreinte, et ne
les écrit ni dans l'historique ni dans le journal.

**Une conversation lue, que la collecte n'a pas encore relue** (jamais collectée, ou
qui a bougé depuis) est rangée d'après l'aperçu de sa ligne dans la liste Whatnot, sans
l'ouvrir. La liste fait précéder vos propres messages de « Moi : » : une ligne sans ce
préfixe se termine donc sur un message du client, et va dans « À traiter » avec la
mention « Le client a écrit en dernier » — sauf simple « merci » ou partage de live, et,
pour une conversation jamais collectée, seulement si elle a moins de deux semaines.
Garde-fou : si aucune ligne de la liste ne montre le préfixe (page différente, langue
non prévue), l'outil ne devine pas ; ces conversations sont seulement comptées
(« N autres conversations ne sont pas à jour dans l'historique »), avec le bouton pour
lancer la collecte. La liste est relue d'elle-même quand elle a plus d'un quart d'heure.

Trois sécurités encadrent l'envoi depuis le panneau :

- une réponse **ne part que dans la conversation pour laquelle elle a été préparée** : si
  une autre conversation est affichée au moment du clic, rien n'est envoyé et le panneau
  le dit ;
- changer de conversation dans Whatnot **retire aussitôt** la proposition affichée ;
- **Envoyer** est grisé tant que le texte est vide ou contient un élément entre crochets,
  et un double clic n'envoie qu'une fois.

Le panneau se déplace en le glissant par son en-tête (double-clic pour le remettre à sa
place) : utile quand il masque un message.

**Dans les options — onglet « Suivi et export ».** La même analyse sur tout
l'historique, sans pseudo : décompte par état et ancienneté, et liste des dossiers
désignés par une référence et leurs derniers messages.

Trois limites à connaître :

- **le suivi date de la dernière collecte** : relancez-la pour le mettre à jour (elle ne
  relit que ce qui a changé) ;
- **les conversations non lues ne sont pas ouvertes**, donc pas lues : le suivi indique
  seulement combien la collecte en a croisé, et depuis quand elles attendent ;
- **aucun pseudo n'est conservé** : dans les options et les exports, un dossier se
  retrouve par sa référence et son contenu ; seul le panneau, sur la page Whatnot, peut
  afficher le nom. Les dates sont au jour près.

### Les exports

| Fichier | Contenu |
|---|---|
| `sav-conversations-AAAA-MM-JJ.csv` | une ligne par message collecté : référence de la conversation, rang, date, auteur, texte, état et ancienneté du dossier |
| `sav-reponses-AAAA-MM-JJ.csv` | une ligne par demande traitée avec l'outil : type de demande, ce que l'outil proposait, ce qui est parti (telle quelle, modifiée, écrite par un salarié), réponse enregistrée utilisée, motifs de blocage, textes |

La même référence désigne une conversation dans les deux fichiers. Ils s'ouvrent dans
Excel (point-virgule, UTF-8), et ne contiennent ni pseudo, ni prénom, ni e-mail, ni
téléphone, ni adresse. Le nettoyage est automatique, donc pas infaillible : relisez
quelques lignes avant de transmettre un fichier pour la première fois.

En ligne de commande : `npm run history:export` écrit les deux fichiers dans
`data/exports/`.

### Alimenter l'outil dans la durée

Rien à saisir : une collecte régulière (une fois par semaine, par exemple) ajoute les
nouveaux échanges, et le journal enregistre de lui-même chaque demande traitée avec
l'outil. Un export des deux fichiers, à intervalle régulier, donne la matière pour ajuster
la typologie, les réponses enregistrées et les seuils d'envoi automatique à partir de cas
réels plutôt que d'hypothèses.

---

## Les garde-fous

C'est le cœur du produit. Un seul garde-fou qui déclenche suffit à empêcher l'envoi
automatique. Chacun a son test dans `test/policy.test.js`.

| Garde-fou | Bloque quand | Vers |
|---|---|---|
| `kill_switch` | le coupe-circuit est activé | brouillon |
| `auto_send_disabled` | l'envoi automatique est coupé en configuration | brouillon |
| `intent_not_allowlisted` | l'intention n'est pas dans la liste blanche | brouillon |
| `low_confidence` | confiance < 0,85 | brouillon |
| `multi_intent` | le message contient plusieurs demandes | brouillon |
| `missing_context` | numéro de suivi, transporteur ou date manquants | brouillon |
| `unsupported_language` | langue hors `fr`/`en` | brouillon |
| `money_or_legal_content` | le texte évoque argent, litige, procédure | brouillon |
| `money_request_flagged` | le classifieur détecte une demande financière | brouillon |
| `legal_threat_flagged` | avocat, plainte, mise en demeure | **escalade** |
| `abusive_content` | insultes ou menaces | **escalade** |
| `negative_sentiment` | client mécontent | brouillon |
| `high_urgency` | urgence maximale | **escalade** |
| `thread_flagged` | conversation déjà escaladée | **escalade** |
| `human_took_over` | un salarié a déjà répondu sur ce fil | brouillon |
| `repeated_customer_messages` | le client a relancé ≥ 2 fois sans réponse humaine | brouillon |
| `auto_reply_loop` | une réponse automatique est déjà partie sur ce fil | brouillon |
| `order_value_too_high` | commande > 150 € | brouillon |
| `message_too_long` | message > 700 caractères | brouillon |
| `hourly_quota_exhausted` | 20 envois automatiques dans l'heure | brouillon |
| `outside_business_hours` | hors plage horaire (désactivé par défaut) | brouillon |
| `unverified_order_match` | la commande vient d'un numéro cité, son appartenance au client n'est pas établie | brouillon |
| `ambiguous_orders` | le client a plusieurs colis en cours | brouillon |
| `multiple_shipments` | la commande est répartie sur plusieurs colis | brouillon |
| `order_cancelled` | la commande est annulée | brouillon |
| `order_failed` | la commande est en échec côté Whatnot | brouillon |
| `delivered_but_asking` | « où est mon colis ? » alors que le suivi indique livré | brouillon |

Les six derniers s'appuient sur l'état réel remonté par l'API. Ils ne s'appliquent
qu'aux réponses qui divulguent une donnée de commande : un « merci » reste traité
automatiquement même si aucune commande n'est rattachée.

**Reroutage.** Une question de suivi posée avant l'expédition (« où est ma commande ? »
le lendemain d'un live) ne reçoit pas un numéro de suivi qui n'existe pas : elle est
traitée comme une question de délai, et la réponse donne la date limite d'expédition
fournie par l'API, dans la langue du client.

Trois principes de conception qui expliquent ces choix :

**Les réponses automatiques ne sont pas générées par le modèle.** Elles viennent des
réponses enregistrées (voir plus haut) remplies avec vos données réelles. Le modèle *classe* et
*rédige les brouillons* — il n'écrit jamais le texte qui part sans relecture. C'est ce
qui rend chaque envoi reproductible, relisible à l'avance et auditable après coup.

**Un gabarit incomplet bloque au lieu de s'envoyer.** Si une valeur manque, le rendu
lève une erreur et la conversation part en relecture avec le motif exact. Vous ne verrez
jamais « votre colis {{trackingNumber}} » partir chez un client.

**La taxonomie a le dernier mot sur la configuration.** Écrire `refund_request` dans
`autoSendIntents` ne l'autorise pas : la validation filtre sur la route déclarée dans
`core/intents.js`. Une erreur de configuration ne peut pas ouvrir la porte à un envoi
automatique de remboursement.

### Coupe-circuit

Case à cocher dans les outils du panneau (bouton **⋯**), effet immédiat sur tous les postes. À utiliser dès qu'un
doute apparaît. En ligne de commande :

```bash
curl -X POST -H "x-sav-token: VOTRE_JETON" -H 'content-type: application/json' \
  -d '{"killSwitch":true}' http://127.0.0.1:8787/v1/config
```

---

## Journal d'audit et statistiques

Chaque décision et chaque résultat sont écrits en JSONL dans `data/audit.jsonl`, une
ligne par événement. C'est ce qui permet de répondre à « pourquoi ce message est-il parti
tout seul ? » trois semaines plus tard.

Une conversation y est désignée par une **empreinte**, jamais par son identifiant lu dans
la page (qui, sur Whatnot, contient le pseudo du client), et les textes y sont nettoyés
du pseudo et du prénom. Un journal écrit par une version antérieure à la 1.5 est mis en
conformité au démarrage du relais : c'est la seule réécriture que ce fichier connaisse.

```bash
# les 20 dernières décisions
curl -s -H "x-sav-token: $T" 'http://127.0.0.1:8787/v1/audit?limit=20' | jq

# où part le temps de l'équipe
curl -s -H "x-sav-token: $T" http://127.0.0.1:8787/v1/stats | jq
```

```json
{
  "total": 412,
  "byAction": { "auto_send": 173, "draft": 221, "escalate": 18 },
  "autoRate": 0.42,
  "topBlockers": [
    { "id": "missing_context", "count": 96 },
    { "id": "intent_not_allowlisted", "count": 71 }
  ],
  "outcomes": { "sent": 168, "cancelled": 5, "edited": 47 }
}
```

Deux chiffres à surveiller : `topBlockers` (96 blocages sur `missing_context` = votre
export de commandes est incomplet, c'est le gain le plus facile) et `outcomes.edited`
(beaucoup de brouillons corrigés avant envoi = le prompt ou la politique retour du
`.env` mérite d'être précisé).

`data/` contient les données d'exploitation de la boutique. Les clients n'y figurent que
sous forme d'empreintes, mais le texte des messages peut contenir ce qu'un client y a
écrit de lui-même. Le `.gitignore` l'exclut du dépôt, sauf l'exemple. Sauvegardez-le comme vous sauvegardez votre comptabilité, et purgez-le
selon votre politique de conservation RGPD.

---

## Le runner Playwright (option 3, désactivé par défaut)

`agent/run.js` pilote un Chromium autonome qui parcourt les conversations non lues sans
personne devant l'écran, en appelant le même relais et donc la même politique.

```bash
npm install playwright && npx playwright install chromium
cp agent/selectors.example.json agent/selectors.json   # à remplir
export SAV_TOKEN=votre_jeton

node agent/run.js --headed            # lecture seule : affiche, n'envoie rien
node agent/run.js --send --limit 5    # envoi réel, 5 conversations
```

Aucun mot de passe n'est stocké : le navigateur utilise un profil persistant, vous vous
connectez une fois à la main au premier lancement.

**Dites-vous bien ce que vous activez.** Un robot qui poste seul sur le dashboard
vendeur est en tension avec les CGU Whatnot, et il casse à chaque refonte de
l'interface — c'est pour ça que le fichier de sélecteurs est obligatoire et qu'il
refuse de démarrer sans, plutôt que de cliquer à l'aveugle. L'extension fait le même
travail sans ces deux inconvénients. N'activez ce runner que si le traitement de nuit a
une valeur réelle pour vous, et gardez `--dry-run` (le défaut) plusieurs jours d'abord.

---

## API du relais

Tous les appels sauf `/health` exigent l'en-tête `x-sav-token`. Le relais n'écoute que
sur `127.0.0.1` et n'accepte en CORS que l'origine de l'extension.

| Route | Rôle |
|---|---|
| `GET /health` | test de vie, sans authentification |
| `POST /v1/triage` | classe une conversation et rend une décision |
| `POST /v1/outcome` | remonte le résultat (`sent`, `sent_edited`, `sent_by_human`, `cancelled`, `failed`) |
| `GET /v1/config` · `POST /v1/config` | lecture / modification à chaud des seuils |
| `GET /v1/audit?limit=N` | dernières lignes du journal |
| `GET /v1/stats` | statistiques agrégées |
| `GET /v1/orders` | diagnostic de l'export de commandes |
| `GET /v1/whatnot` | état de la connexion API et du catalogue (commandes, colis, dernière synchro, identité acheteur disponible ou non) |
| `POST /v1/whatnot/sync` | force une synchronisation |
| `GET /v1/replies` · `POST /v1/replies` · `POST /v1/replies/delete` | bibliothèque de réponses enregistrées : lecture, création ou modification, suppression |
| `POST /v1/replies/preview` | aperçu d'un texte avec une commande d'exemple |
| `POST /v1/link` · `POST /v1/unlink` | rattache / détache un pseudo client et une commande (`{customerName, reference}`) |
| `GET /v1/intents` | taxonomie complète |
| `GET /v1/history` | état de l'historique collecté et de l'analyse en cours |
| `POST /v1/history` | enregistre une conversation lue par le collecteur (nettoyée avant écriture) |
| `POST /v1/history/reset` | efface l'historique collecté |
| `POST /v1/history/unread` | anciennetés des conversations non lues croisées par la collecte |
| `POST /v1/followup/lookup` | état de lignes de la liste lues en direct (rien n'est écrit) : suivi, marque, dossier à reprendre, et `hint` — qui a écrit en dernier d'après l'aperçu (`shop`, `customer`, `closing`) |
| `POST /v1/followup/mark` | marque une conversation `traite`, `n1` ou `a_traiter` (`{name, key, state}`) |
| `GET /v1/consignes` · `POST /v1/consignes` · `POST /v1/consignes/reset` | consignes de la boutique : état, import (`{content}`), retrait |
| `POST /v1/consignes/case` | prépare en brouillon la réponse d'un dossier à reprendre (`{name, key, text}`), colis vérifié chez Whatnot si la commande est connue |
| `POST /v1/customer/orders` | commandes rattachées à un client et état de leurs colis (`{customerName, refresh}`) ; `refresh` relit le suivi chez Whatnot |
| `GET /v1/day` | où en est la journée : historique, consignes, réponses envoyées, dossiers chez le responsable, rapport fait ou non |
| `POST /v1/report` | texte du rapport au responsable (`{day?, counts, names}`) ; les pseudos fournis par le panneau servent à composer le texte et ne sont pas enregistrés |
| `POST /v1/report/done` | le rapport a été copié ou l'e-mail ouvert (`{via, summary}`) : note au journal, en chiffres ; c'est ce qui coche l'étape 4 |
| `POST /v1/history/done` | fin d'une collecte (`{reason, read, saved, alreadyKnown, unread}`) : l'historique est à jour à cet instant, même si rien de nouveau n'a été lu |
| `GET /v1/followup` | suivi des dossiers : en attente de la boutique, du client, à vérifier, répondus, clos |
| `GET /v1/export?what=conversations\|replies` | export CSV de l'historique ou du journal des réponses |
| `POST /v1/history/known` | pour des lignes de la liste des conversations : déjà collectées ou non, et date du dernier message |
| `POST /v1/history/preview` | lit une conversation sans l'enregistrer (essai avant collecte) |
| `POST /v1/history/analyze` · `GET /v1/history/analysis` | lance l'analyse en tâche de fond (`{months, llm}`) · son état et le dernier résultat |
| `GET /v1/replies/proposals` · `POST /v1/replies/proposals/dismiss` | propositions de réponses issues de l'historique : lecture, retrait |

---

## Mettre à jour

Téléchargez de nouveau le ZIP et décompressez-le **par-dessus le dossier existant**, en
acceptant de remplacer les fichiers : `.env` et le dossier `data/` (réglages, réponses,
historique) ne sont pas dans le ZIP et restent en place. Puis fermez la fenêtre du
relais et relancez le lanceur, cliquez la flèche ⟳ de l'extension dans
`chrome://extensions`, et rechargez l'onglet Whatnot.

## Dépannage

| Symptôme | Cause probable |
|---|---|
| « Clé API Anthropic absente » ou « refusée » | lancez `Configurer-cle-Anthropic`, puis fermez et relancez le relais. « Plus de crédit » : rechargez le compte sur console.anthropic.com |
| « Le relais ne répond pas », « Il manque le jeton » ou « Le relais refuse le jeton » dans le panneau | suivez les deux étapes affichées, puis **Réessayer**. Le relais n'est pas lancé (`Demarrer-SAV` ou `npm start`), ou le jeton des options ne correspond plus (il est régénéré si `data/config.json` est supprimé). La page d'options, onglet **Démarrage**, liste ce qui est en place et ce qui manque |
| « Rien n'a été envoyé : la conversation affichée n'est plus celle de… » | vous avez changé de conversation avant d'envoyer. Rouvrez le dossier depuis l'onglet **Dossiers** |
| « Impossible de lire la conversation » | aucune conversation ouverte, ou fil remonté : revenez en bas. Si cela persiste, **⋯** → **Vérifier la lecture de la page** → **Rapport de structure** |
| Les messages du client sont pris pour les vôtres | Whatnot a changé sa page : envoyez le rapport de structure. Hors Whatnot : refaites l'étape 2 de la calibration (bulle sortante) |
| Collecte : « dates reconnues sur 0 % » ou « formes de date non reconnues » | Whatnot affiche les dates sous une forme inconnue de l'outil : transmettez les formes affichées |
| `suivi de commande` ne part jamais seul | regardez le motif dans le panneau. `unverified_order_match` : la commande n'est pas rattachée au client (bouton **Oui, la rattacher**, ou export CSV). `missing_context` : pas encore de numéro de suivi, ou transporteur sans lien connu (à ajouter dans `core/carriers.js`) |
| `npm run whatnot:check` échoue en 401/403 | clé refusée : valeur, expiration, droits de lecture, ou mode d'authentification (`WHATNOT_API_AUTH_SCHEME`, `WHATNOT_API_AUTH_HEADER`) |
| `npm run whatnot:check` échoue en 404 | adresse de base ou chemin différent de la valeur par défaut : `WHATNOT_API_BASE_URL`, `WHATNOT_API_PATHS` |
| Le catalogue est vide ou ancien | `GET /v1/whatnot` : `lastSyncError` donne la cause ; le relais continue sur le dernier état connu |
| Tout part en brouillon | regardez `blockedBy` dans le panneau ou `topBlockers` dans les stats — le motif exact y est toujours |
| « Envoi échoué : le champ ne s'est pas vidé » | le bouton d'envoi n'a pas réagi ; le texte reste dans le champ, envoyez-le à la main et transmettez le rapport de structure |

---

## Choix techniques et limites assumées

- **Aucune dépendance hors SDK Anthropic.** `node:http` suffit pour un service local à
  quelques requêtes par minute, et l'extension est en JavaScript natif sans étape de
  build : rien à recompiler pour corriger un sélecteur.
- **Un fichier JSONL au lieu d'une base de données.** À moins de 50 demandes par jour,
  un fichier reste lisible avec `grep` et sauvegardable par copie.
- **Le moteur de décision est pur.** Aucune I/O, aucun `Date.now()` implicite dans
  `core/` : les mêmes entrées donnent toujours la même sortie, ce qui rend la politique
  testable et l'audit rejouable.
- **La lecture du DOM restera le point fragile.** C'est inhérent à l'absence d'API de
  messagerie. La lecture de Whatnot s'appuie sur ses repères `data-testid`, plus stables
  que des classes ; elle a été écrite d'après un rapport de structure de la page réelle
  et vérifiée sur une maquette qui en reproduit l'arborescence et la virtualisation —
  pas sur whatnot.com, inaccessible depuis l'environnement de développement. Les formes
  de date réellement affichées par Whatnot au-delà d'« aujourd'hui » restent à confirmer :
  l'outil signale celles qu'il ne sait pas lire.
- **L'intégration API a été validée sur la forme des données, pas sur les chemins.**
  Les réponses (champs, valeurs nulles, quota) ont été relevées sur l'API réelle et
  reproduites dans les tests. L'adresse de base est celle fournie par la boutique ; les
  chemins des ressources en dessous (`/orders`, `/shipments`…) sont déduits du nom des
  opérations et n'ont pas été confrontés à la documentation : `npm run whatnot:check`
  les vérifie un par un en dix secondes.
- **Le collecteur d'historique a été validé sur une maquette, pas sur Whatnot.** La
  messagerie réelle n'est pas accessible depuis l'environnement de développement. La
  collecte a été exercée de bout en bout dans un navigateur sur une page imitant une
  messagerie (liste chargée au défilement, messages anciens chargés en remontant,
  séparateurs de date). L'essai de lecture affiché avant la collecte est là pour
  confirmer, sur la vraie page, que les auteurs et les dates sont compris.
- **Le classement et la mise en gabarit n'ont pas été exercés avec le vrai modèle**
  (pas de clé API dans l'environnement de développement) : la chaîne est testée avec un
  modèle simulé. Relisez les premières propositions avec attention.
- **Deux comptes Whatnot.** Un relais sert un compte : celui de la clé. Pour un second
  compte, lancez un second relais avec sa clé, son port (`SAV_PORT`) et son dossier de
  données (`SAV_DATA_DIR`).
- **Un lien client ↔ commande vaut pour un colis, pas pour toujours.** Faute
  d'identifiant acheteur dans l'API, rattacher une commande ne dit rien de la
  suivante du même client. L'export CSV, lui, couvre toutes les commandes qu'il
  contient.
- **Multi-poste :** chaque salarié fait tourner son propre relais. Pour deux personnes
  travaillant sur les mêmes conversations, faites tourner un seul relais et pointez les
  deux extensions dessus (`SAV_PORT` accessible sur le réseau local) — les compteurs
  anti-boucle et les quotas seront alors partagés, ce qui est le comportement souhaité.

## Tests

```bash
npm test         # 318 tests du moteur et du relais, ~8 s, aucun appel réseau
npm run test:ui  # essais de l'interface dans un vrai navigateur (19 scénarios), ~6 min
```

L'API Whatnot est remplacée par un faux `fetch` dont les réponses sont calquées sur
celles de l'API réelle, `buyer: null` compris.

Chaque garde-fou a son test nominal et son test de blocage. Un test vérifie qu'aucune
intention à risque ne peut produire un envoi automatique, un autre que la décision est
déterministe, un autre que les compteurs anti-boucle survivent au redémarrage du relais.
Si vous modifiez `core/`, ces tests sont votre filet.

### Essais de l'interface

`npm run test:ui` lance le vrai relais (dossier de données temporaire, sans clé), le vrai
service worker de l'extension et les vrais scripts du panneau dans Chromium, sur une
maquette de la messagerie (`test/ui/mock-inbox.html`, 70 conversations inventées, liste
virtualisée comme sur Whatnot). Il demande Playwright (`npm install playwright`, puis
`npx playwright install chromium`) et se saute de lui-même s'il est absent. Quatorze
scénarios rejouent les gestes d'un salarié et vérifient ce qui s'affiche, ce qui part
chez le client et ce qui est écrit sur le disque :

- relais arrêté, jeton manquant, jeton faux, page qui n'est pas la messagerie ;
- parcours complet : dossiers → ouvrir → « Envoyer et suivant », sans ouvrir de
  conversation pendant la lecture de la liste, sans pseudo sur le disque ;
- « Ma journée » : les quatre étapes, puis le rapport au responsable, avec et sans
  pseudos, tracé en chiffres seulement ;
- « À reprendre » avec un faux API Whatnot : colis sur la ligne, réponse complétée avec
  le suivi réel, commandes du client relues d'un clic, un clic par dossier ;
- texte à trous ou vide, formules à éviter, triple clic sur « Envoyer » ;
- changement de conversation juste avant l'envoi : rien ne part chez le mauvais client ;
- relais lent : une analyse qui revient en retard ne s'affiche pas chez un autre client ;
- dernier mot à la boutique, partage de live, client en colère, passage au responsable ;
- marquage depuis la liste, actualisation, collecte de l'historique en parallèle ;
- petit écran, thème sombre, déplacement du panneau ;
- page d'options : état d'ensemble, import des consignes, export CSV, relais arrêté.

`SAV_UI_SHOTS=dossier npm run test:ui` enregistre une capture d'écran par étape. La
maquette reproduit les repères de la page réelle, pas la page elle-même : un changement
côté Whatnot ne se voit que sur la vraie messagerie (outil « Vérifier la lecture de la
page »).
