# Assistant SAV Whatnot

Automatisation du service après-vente d'une boutique Whatnot : l'outil classe chaque
demande client, rassemble le contexte commande, **envoie seul les réponses à faible
risque** et prépare un brouillon pour tout le reste.

Whatnot n'expose pas d'API publique. L'outil fonctionne donc dans la session déjà
authentifiée de votre salarié, via une extension Chrome — aucun mot de passe Whatnot
n'est stocké nulle part.

---

## Ce que fait l'outil, concrètement

Un client écrit « Bonjour, où en est ma commande ? ». En moins de deux secondes :

1. L'extension lit la conversation ouverte et l'envoie au relais local.
2. Le relais classe la demande (`suivi de commande`, confiance 96 %, client neutre),
   retrouve la commande dans votre export Whatnot, et vérifie **21 garde-fous**.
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
| Colis non reçu, article endommagé, non conforme, retour, remboursement, annulation, paiement, authenticité, changement d'adresse | brouillon à valider |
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
│       · panneau latéral │  local │  3. 21 garde-fous            │
│       · écrit + envoie  │◀───────│  4. décision + gabarit       │
└─────────────────────────┘        │  5. journal d'audit          │
                                   └──────────────┬───────────────┘
                                                  │
                                   ┌──────────────▼───────────────┐
                                   │ data/                        │
                                   │  orders.csv  (export Whatnot)│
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
| `server/` | Relais local : HTTP, appel du modèle, export commandes, journal. |
| `extension/` | Extension Chrome MV3 (aucune étape de build). |
| `agent/` | Runner Playwright autonome, **optionnel**. |
| `scripts/` | Outil en ligne de commande pour calibrer les seuils. |
| `test/` | 80 tests, dont un par garde-fou. `npm test` |

---

## Installation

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

Le relais affiche un **jeton d'accès** au démarrage. Copiez-le, il sert à l'étape 3.

### 2. L'export de commandes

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

### 3. L'extension Chrome

1. `chrome://extensions` → activez **Mode développeur**
2. **Charger l'extension non empaquetée** → sélectionnez le dossier `extension/`
3. Ouvrez les options de l'extension, collez le jeton, enregistrez, cliquez
   **Tester la connexion**

### 4. Calibration de l'interface (5 clics, une seule fois)

L'extension devine l'interface Whatnot par heuristiques, ce qui marche souvent mais pas
toujours. Ouvrez une conversation, cliquez **SAV** en haut à droite, puis
**Calibrer l'interface**. L'outil vous demande de désigner au clic :

1. la zone contenant la liste des messages ;
2. **une bulle envoyée par votre boutique** (c'est ce qui permet de distinguer vos
   messages de ceux du client — l'étape la plus importante) ;
3. le champ de saisie ;
4. le bouton d'envoi ;
5. le nom du client.

**Diagnostic** vous dit à tout moment ce qui est détecté et ce qui manque. Refaites la
calibration si Whatnot change son interface — aucune réinstallation nécessaire.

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

Trois principes de conception qui expliquent ces choix :

**Les réponses automatiques ne sont pas générées par le modèle.** Elles viennent de
gabarits (`core/templates.js`) remplis avec vos données réelles. Le modèle *classe* et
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

Case à cocher dans le panneau, effet immédiat sur tous les postes. À utiliser dès qu'un
doute apparaît. En ligne de commande :

```bash
curl -X POST -H "x-sav-token: VOTRE_JETON" -H 'content-type: application/json' \
  -d '{"killSwitch":true}' http://127.0.0.1:8787/v1/config
```

---

## Journal d'audit et statistiques

Chaque décision et chaque résultat sont écrits en JSONL dans `data/audit.jsonl`, une
ligne par événement, jamais modifiée. C'est ce qui permet de répondre à « pourquoi ce
message est-il parti tout seul ? » trois semaines plus tard.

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

`data/` contient des données personnelles de clients. Le `.gitignore` l'exclut du dépôt,
sauf l'exemple. Sauvegardez-le comme vous sauvegardez votre comptabilité, et purgez-le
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
| `GET /v1/intents` | taxonomie complète |

---

## Dépannage

| Symptôme | Cause probable |
|---|---|
| « Relais injoignable » dans le panneau | `npm start` n'est pas lancé, ou le jeton des options ne correspond plus (il est régénéré si `data/config.json` est supprimé) |
| « Impossible de lire la conversation » | l'heuristique DOM a échoué → **Calibrer l'interface** |
| Les messages du client sont pris pour les vôtres | l'étape 2 de la calibration n'a pas été faite (bulle sortante) |
| `suivi de commande` ne part jamais seul | `GET /v1/orders` : le numéro de suivi ou le transporteur manque dans l'export, ou le transporteur est absent de `TRACKING_URLS` |
| Tout part en brouillon | regardez `blockedBy` dans le panneau ou `topBlockers` dans les stats — le motif exact y est toujours |
| « Envoi échoué : le champ ne s'est pas vidé » | le sélecteur du bouton d'envoi est faux ; le texte reste dans le champ, envoyez-le à la main |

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
- **La lecture du DOM restera le point fragile.** C'est inhérent à l'absence d'API. La
  calibration au clic est là pour que le réglage prenne deux minutes à un salarié au
  lieu d'un ticket de développement.
- **Multi-poste :** chaque salarié fait tourner son propre relais. Pour deux personnes
  travaillant sur les mêmes conversations, faites tourner un seul relais et pointez les
  deux extensions dessus (`SAV_PORT` accessible sur le réseau local) — les compteurs
  anti-boucle et les quotas seront alors partagés, ce qui est le comportement souhaité.

## Tests

```bash
npm test    # 80 tests, ~0,2 s, aucun appel réseau
```

Chaque garde-fou a son test nominal et son test de blocage. Un test vérifie qu'aucune
intention à risque ne peut produire un envoi automatique, un autre que la décision est
déterministe, un autre que les compteurs anti-boucle survivent au redémarrage du relais.
Si vous modifiez `core/`, ces tests sont votre filet.
