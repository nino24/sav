# Nino Cockpit — brief détaillé : fonctionnalités et technique

Version du 17 décembre 2026, pour le développeur. Ce document complète la note de passation et `docs/api_map.md` (détail des champs de l'API). Il décrit, module par module, ce que l'outil doit faire, d'où viennent les données, les règles de calcul et la façon de le construire.

Trois niveaux de certitude sont utilisés :

- **Vérifié** : observé sur le compte `shoptonstock` entre le 27/11 et le 12/12/2026.
- **Doc** : lu dans la documentation Whatnot, pas encore observé.
- **À confirmer** : hypothèse de conception, à valider par Brice ou par un test.

Le compte `Full Box` n'a pas été testé. Tout ce qui est « vérifié » l'est sur un seul compte.

---

## 1. Architecture d'ensemble

### 1.1 Les cinq briques

| Brique | Rôle | Technique |
|---|---|---|
| Backend | Reçoit les webhooks, interroge l'API Whatnot, calcule, sert le dashboard et l'extension | Python 3.12, FastAPI, APScheduler, SQLite en mode WAL |
| Dashboard | Interface web pour Brice et l'équipe, utilisable sur iPhone | React + Vite + TypeScript, une seule librairie de graphiques (ECharts, qui sait faire la heatmap), PWA |
| Extension Chrome | Bandeau de CA sur nos lives et capture photo des ventes | Manifest V3, TypeScript |
| Agent d'impression | Imprime les étiquettes sur l'imprimante thermique du poste d'expédition | Python, un exécutable par système (Mac, Windows) |
| Serveur MCP | Permet à Claude d'interroger la base en français | Python, SDK MCP officiel, lecture seule |

### 1.2 Circulation des données

1. Une vente a lieu sur Whatnot.
2. Whatnot envoie un webhook `orders.created` au backend (quelques secondes).
3. Le backend vérifie la signature, stocke l'événement brut, répond 204, puis traite : enregistrement de la commande, lecture de ses articles, mise à jour des agrégats du live.
4. Le backend pousse la mise à jour au dashboard et à l'extension par Server-Sent Events.
5. En parallèle, un rattrapage toutes les 5 minutes relit les commandes récentes par l'API, au cas où un webhook manquerait.
6. Chaque nuit à 4 h, un rattrapage complet corrige les statuts, importe les rapports financiers et sauvegarde la base.

### 1.3 Un seul processus qui écrit

SQLite n'accepte qu'un écrivain à la fois. Le backend est donc **un seul processus** (FastAPI + APScheduler dans le même processus), avec SQLite en mode WAL. Le serveur MCP et les exports ouvrent la base en lecture seule. Cette contrainte disparaît si l'on passe à Postgres ; écrire les requêtes avec SQLAlchemy pour garder la porte ouverte.

### 1.4 Arborescence

```
nino-cockpit/
  backend/
    adapters/whatnot/   client HTTP, modèles, limiteur de débit (seul code qui parle à Whatnot)
    db/                 modèles SQLAlchemy, migrations Alembic
    services/           sync, ledger, profit, heatmap, buyers, labels, recap
    api/                routes : dashboard, extension, agent d'impression, webhooks
    mcp_server/
    scheduler.py
  frontend/
  extension/
  print-agent/
  config/               comptes.yaml, fees.yaml, cogs.yaml, grille_vendeurs.yaml, messages.yaml
  data/                 cockpit.db, photos/, labels/, exports/, backups/
  tests/fixtures/       réponses Whatnot enregistrées
  docker-compose.yml
```

---

## 2. Socle technique commun

### 2.1 Adaptateur Whatnot

Toute lecture ou écriture vers Whatnot passe par `adapters/whatnot/`. Le reste du code ne connaît que des objets internes.

- **Client** : `httpx` asynchrone, base `https://api.whatnot.com/seller-api/rest/v2`, en-tête `Authorization: Bearer <jeton>`, un client par compte.
- **Limiteur de débit** : une file par compte, réglée sur l'en-tête `ratelimit-limit` de la dernière réponse (2 requêtes/seconde observées, alors que la doc annonce 10). Sur 429 : attendre `Retry-After`, puis doubler à chaque échec, avec un plafond de 60 s et une part d'aléa.
- **Deux priorités dans la file** : « direct » (live en cours, étiquettes) passe avant « fond » (import, rattrapage nocturne). Sans cela, un import d'historique bloque le suivi d'un live.
- **Pagination** : générateur asynchrone qui suit `next_cursor`, 50 éléments par page.
- **Modèles** : Pydantic, avec `extra="ignore"` (Whatnot ajoute des champs chaque semaine) et tous les champs facultatifs sauf les identifiants.
- **Montants** : `amount` est une chaîne ; convertir en `Decimal`, stocker en centimes entiers.
- **Écritures** : deux méthodes seulement, `generate_label(shipment_id)` et `create_report(params)`. Aucune autre méthode d'écriture n'existe dans le code. Un test vérifie que l'adaptateur n'expose rien d'autre.

Budget d'appels à garder en tête : 2 requêtes/seconde font 7 200 appels par heure et par compte. Lire les articles d'une commande coûte un appel par commande ; un live de 1 856 commandes (28/11) représente donc environ 15 minutes d'appels si on le rattrape d'un coup.

### 2.2 Détection des changements de l'API

L'API évolue une à trois fois par semaine. Deux protections :

- des tests sur réponses enregistrées (`tests/fixtures/`), qui garantissent que le code lit correctement les formats connus ;
- un **contrôle de contrat nocturne** : un appel réel par ressource, comparaison des clés reçues avec la liste attendue, alerte si un champ utilisé a disparu ou changé de type.

### 2.3 Modèle de données

| Table | Clé | Contenu principal |
|---|---|---|
| `accounts` | `seller_id` | nom, devise, coefficient de coût par défaut, interrupteur étiquettes, mode simulation |
| `shows` | `show_id` | compte, titre, statut, début prévu, début réel, fin, animateur saisi, objectif, lot affecté |
| `show_analytics` | `show_id` | copie des analytics Whatnot, date de lecture, statut de calcul |
| `orders` | `order_id` | compte, live, statut, type, sous-total, port, total, remise, dates, pseudo acheteur si connu |
| `order_items` | `order_item_id` | commande, produit, variante, titre vendu, quantité, prix unitaire, envoi |
| `products`, `variants` | identifiants Whatnot | titre, catégorie, coût unitaire saisi, prix, stock disponible |
| `shipments` | `shipment_id` | statut, transporteur, suivi, poids, port payé par le vendeur, `ship_after`, actions requises |
| `shipment_items` | identifiant Whatnot | envoi, commande, article |
| `ledger` | `ledger_transaction_id` | lignes des rapports financiers : type, commande, live, pseudo, montants, commission, traitement, port vendeur |
| `buyers` | pseudo (ou `buyer.id` si disponible) | agrégats : commandes, CA, premier et dernier achat, comptes |
| `lots` | identifiant interne | camion ou lot : libellé, coût total, live(s) affecté(s) |
| `photos` | `order_id` | chemin du fichier, date de capture |
| `label_jobs` | `shipment_id` | état de la demande, date, erreur, état d'impression |
| `events_raw` | `webhook_id` | sujet, corps brut, date de réception, état de traitement |
| `sync_log` | auto | tâche, compte, début, fin, résultat, nombre d'appels |
| `users`, `api_tokens` | auto | comptes du dashboard, jetons de l'extension et de l'agent |

Règles : dates stockées en UTC, conversion en `Europe/Paris` à l'affichage et pour tous les regroupements (jour, heure, semaine). Toutes les écritures sont des « upsert » sur l'identifiant Whatnot, pour qu'un événement reçu deux fois ne crée jamais de doublon.

**Données personnelles** : `buyer_state` et `buyer_country` présents dans les rapports ne sont pas stockés. Le pseudo est stocké. Aucune adresse, aucun e-mail, aucun téléphone.

### 2.4 Configuration

- `comptes.yaml` : les deux comptes, nom de la variable d'environnement de leur jeton, coefficient de coût, objectif hebdomadaire.
- `fees.yaml` : commission 4,5 %, traitement 2,42 % + 0,25 € par commande payante, B2B 4 %, rebate annuel 2,7 %, taux de TVA 20 %.
- `cogs.yaml`, `grille_vendeurs.yaml`, `messages.yaml` : voir M2 et M8.
- `.env` (jamais commité) : `WHATNOT_KEY_SHOP`, `WHATNOT_KEY_FULLBOX`, `WHATNOT_WEBHOOK_SECRET`, secret de session.

Les valeurs modifiables depuis l'interface (coûts, animateur, objectifs) sont en base ; les fichiers YAML ne donnent que les valeurs de départ.

### 2.5 Accès et sécurité

- Dashboard : connexion par identifiant et mot de passe, cookie de session, deux rôles (administrateur, lecture). Les animateurs ne voient pas les coûts ni le profit sauf décision contraire de Brice (**à confirmer**).
- Extension et agent d'impression : jeton personnel par poste, révocable depuis le dashboard.
- Seule la route `/webhooks/whatnot` est publique sans authentification ; elle est protégée par la signature.
- HTTPS obligatoire, fourni par un reverse proxy Caddy (certificat automatique).
- Journaux sans pseudo ni contenu de commande.

---

## 3. M1 — Synchronisation 24/7

### 3.1 Ce que voit l'utilisateur

Une page « Santé » : par compte, heure du dernier webhook reçu, heure du dernier rattrapage, nombre de commandes du jour, erreurs récentes, écarts de rapprochement. Un bouton « resynchroniser ce live ».

### 3.2 Réception des webhooks

Abonnement créé à la main dans le tableau de bord développeur Whatnot, vers `https://<domaine>/webhooks/whatnot`. Sujets à cocher : `orders.created`, `orders.updated`, `shows.created`, `shows.updated`, `shows.started`, `shows.ended`, `shows.cancelled`, tous les `shipments.*`, `products.*`.

Traitement d'une livraison :

1. Lire le corps **brut** (ne pas le re-sérialiser).
2. Vérifier la signature Standard Webhooks : HMAC-SHA256 de `{webhook-id}.{webhook-timestamp}.{corps}`, clé = secret sans le préfixe `wn_wh_`, décodé en base64. Rejeter au-delà de 5 minutes d'écart. Réponse 400 si invalide.
3. Insérer dans `events_raw` avec `webhook_id` unique. Si la ligne existe déjà, répondre 204 sans rien faire.
4. Répondre 204 tout de suite (Whatnot coupe à 5 secondes).
5. Traiter ensuite, dans une tâche de fond.

Whatnot ne garantit pas l'ordre des événements. Règle : on n'écrase une ligne que si le `updated_at` reçu est plus récent que celui en base. Une commande `failed` peut arriver sans `orders.created` préalable : la créer à ce moment-là.

| Événement | Action |
|---|---|
| `orders.created` | Upsert de la commande, puis lecture de ses articles (`GET /orders/{id}/items`, priorité « direct »), mise à jour des agrégats du live, diffusion en SSE |
| `orders.updated` | Upsert (annulation, échec, fin), recalcul des agrégats |
| `shows.started` | Upsert du live en statut `live`, heure de début réelle = `timestamp` de l'événement |
| `shows.ended` | Statut `ended`, planification de la lecture des analytics (voir 3.4), déclenchement du récap (M8) et des étiquettes (M6) |
| `shipments.*` | Upsert de l'envoi et de ses articles ; `shipments.replaced` : marquer l'ancien comme remplacé |
| `products.*` | Relecture du produit et de ses variantes |

Le champ `seller_id` de l'enveloppe indique le compte.

### 3.3 Rattrapage toutes les 5 minutes

- `GET /shows?status=live` par compte, pour détecter un live dont le webhook de début aurait été perdu.
- `GET /orders` du plus récent au plus ancien, arrêt dès que `created_at` est antérieur à la dernière commande connue moins 10 minutes de marge.
- Si un live est en cours et qu'aucun webhook n'est arrivé depuis 3 minutes alors que le rattrapage trouve des commandes : alerte « webhooks en panne ».

### 3.4 Rattrapage nocturne (4 h, heure de Paris)

1. Relire les commandes des 10 derniers jours (les statuts changent : annulations, échecs de paiement).
2. Relire les lives de chaque statut (`scheduled`, `live`, `stopped`, `ended`, `cancelled` : un appel par statut).
3. Relire les analytics des lives dont le statut de calcul n'est pas `GENERATED`. Juste après un live, elles sont `PENDING` : réessayer à 15 minutes, 1 heure, puis chaque nuit.
4. Relire les envois modifiés et le catalogue.
5. Importer les rapports financiers (voir 3.5).
6. Lancer le rapprochement (voir 3.6).
7. Sauvegarder la base (`VACUUM INTO` vers `data/backups/`, 30 jours conservés, copie hors de la machine).

### 3.5 Rapports financiers (le « ledger »)

`POST /reports` avec `seller_financial_report` et une fenêtre de dates, attente du statut `completed` par `GET /reports/{id}` (quelques secondes observées), téléchargement du CSV, upsert dans `ledger` sur `ledger_transaction_id`.

Point **vérifié** et contre-intuitif : la fenêtre porte sur la date d'écriture comptable, pas sur la date de commande. Les ventes d'un live sont écrites en bloc entre 2 minutes et plus de 2 jours après la fin. Chaque nuit, demander les 10 derniers jours glissants ; l'upsert rend l'opération sans risque.

Le ledger apporte ce que l'API ne donne pas autrement : le pseudo acheteur de chaque commande, la commission et les frais de traitement réels, le port payé par le vendeur, les remboursements (`ORDER_REFUND`), les pourboires (`TIP`), les ajustements transporteur.

### 3.6 Import de l'historique

1. Ledger d'abord : un rapport par mois calendaire, du plus récent au plus ancien, jusqu'à obtenir deux mois vides de suite.
2. Lives : pagination complète de `GET /shows?status=ended`, puis analytics de chaque live.
3. Commandes : pagination complète de `GET /orders` (50 par page). Pour les lives anciens, le ledger suffit au calcul du CA ; les articles de commande ne sont lus que pour les 90 derniers jours, pour économiser des appels (**à confirmer** selon le besoin en « top produits » historique).

La profondeur d'historique réellement disponible n'a pas été mesurée.

### 3.7 Rapprochement

Pour chaque live terminé et calculé, comparer trois chiffres : somme des commandes en base, champ `sales` des analytics, somme de `post_coupon_price` du ledger. Les trois coïncidaient à l'euro près sur le live du 28/11. Écart supérieur à 1 % : alerte sur la page Santé. C'est aussi le critère d'acceptation du jalon J1, appliqué par mois.

### 3.8 Critères d'acceptation

- Une vente en live apparaît en base en moins de 60 secondes, Mac de Brice éteint.
- Couper le backend 10 minutes pendant un live puis le relancer : aucune commande manquante, aucun doublon.
- CA mensuels recalculés à ±1 % des chiffres Whatnot.

---

## 4. M2 — Dashboard lives et profit

### 4.1 Règles de calcul

| Indicateur | Formule | Source |
|---|---|---|
| CA TTC d'un live | Somme de `amounts.subtotal` des commandes du live, statut différent de `failed` et `cancelled`, type différent de `giveaway` | Commandes. `subtotal` est déjà net du coupon vendeur (vérifié) |
| CA HT | CA TTC / 1,20 | Taux dans `fees.yaml`. Les champs de taxe de l'API ne sont pas fiables (à 0 sur l'échantillon) |
| Commandes | Nombre de commandes payantes retenues | Commandes |
| Panier moyen | CA TTC / commandes | |
| Durée | Fin − début réel ; si le live est en cours, maintenant − début réel | `shows.started`, `ended_at`, à défaut `start_time` des analytics |
| €/h du live | CA TTC / durée en heures | |
| €/h glissant | CA TTC des 15 dernières minutes × 4 | Commandes |
| Acheteurs | En direct : nombre d'envois distincts du live (Whatnot regroupe les achats d'un acheteur dans un envoi). Après le live : `buyers_count` des analytics, puis pseudos distincts du ledger | Vérifié le 04/12 : 337 envois pour 310 acheteurs, soit une approximation à 9 % près |
| Nouveaux acheteurs | En direct : indisponible sans `read:customers`. Après le live : `first_time_buyers_count` des analytics | |
| Spectateurs | Après le live seulement : pic, vues, spectateurs distincts | Analytics. Rien pendant le live |
| Coût des gives | Somme du port payé par le vendeur sur les commandes `giveaway` du live | `seller_paid_shipping_cost` des envois, puis `seller_shipping_charge` du ledger. 2,09 € par give observé |
| Frais Whatnot estimés | 4,5 % du CA TTC + 2,42 % du total payé par les acheteurs + 0,25 € par commande payante | `fees.yaml` |
| Frais Whatnot réels | Somme de `commission_fee` + `processing_fee` du ledger pour le live | Remplace l'estimation dès que le ledger est arrivé |
| Coût d'achat | Voir 4.2 | Saisi chez nous |
| Profit | CA HT − frais Whatnot − coût d'achat − coût des gives | Traitement de la TVA sur les frais à valider avec le comptable (**à confirmer**) |

Chaque chiffre affiché porte un indicateur discret : « estimé » tant que le ledger n'est pas arrivé, « définitif » ensuite. Le rebate annuel (2,7 % du volume) est affiché à part sur les vues mensuelles et annuelles, jamais déduit live par live.

### 4.2 Coût d'achat

Trois niveaux, appliqués article par article, le premier disponible l'emporte :

1. **Coût unitaire du produit**, saisi dans notre interface (le champ `cost_per_item` de Whatnot est lu s'il est rempli, mais il ne l'est jamais aujourd'hui).
2. **Lot affecté au live** : un lot (camion, palette) a un coût total. Affecté à un live, son coût est réparti sur les articles vendus au prorata du prix de vente. Un lot peut couvrir plusieurs lives : on saisit alors la part consommée par live, ou une répartition au prorata du CA.
3. **Coefficient du compte** : coût = CA HT / coefficient (5 pour `shoptonstock`, 2 pour `Full Box`). Le sens exact du coefficient est **à confirmer** par Brice.

En pratique, les ventes en live portent sur des fiches génériques sans référence (« SAPE #979 »). Le niveau 1 servira donc peu ; le niveau 2 est celui qui donnera un profit réaliste.

### 4.3 Écrans

**Live en cours** (un bloc par compte, mise à jour en direct par SSE) : CA TTC et HT, €/h glissant et €/h depuis le début, commandes, panier moyen, acheteurs approchés, gives distribués et leur coût, jauge vers l'objectif du live, courbe du CA par tranches de 5 minutes, fil des 20 dernières ventes (heure, titre, prix, photo si disponible).

**Liste des lives** : tableau triable et filtrable (compte, période, animateur) avec date, compte, titre, animateur, durée, CA, €/h, commandes, panier, coût des gives, frais, coût d'achat, profit, marge. Ligne de total. Saisie directe de l'animateur, de l'objectif et du lot.

**Fiche d'un live** : en-tête chiffré, courbe du CA par tranches de 15 minutes avec repère à minuit, répartition des paniers (histogramme par tranche de prix), répartition par type de vente (enchère, achat immédiat, flash), top 20 des articles par prix, galerie des photos de ventes, tableau des acheteurs du live, statistiques d'audience une fois calculées, écart de rapprochement.

**Vues consolidées** : jour, semaine, mois ; par compte puis total. Jauge de l'objectif hebdomadaire (seuil 50 K€, cible 75 K€), comparaison avec la période précédente. La semaine va du lundi au dimanche en heure de Paris ; un live qui passe minuit est rattaché au jour de son début (**à confirmer**).

**Fiche animateur** : nombre de lives, heures d'antenne, €/h moyen, panier moyen, évolution sur 8 semaines, palier de rémunération et prime calculés d'après `grille_vendeurs.yaml`. L'animateur est un champ saisi ; il est pré-rempli par `started_by_username` quand Whatnot le fournit (vide si le live est lancé depuis le compte principal).

**Exports** : chaque tableau s'exporte en CSV et en Excel, avec les filtres en cours. Pseudos inclus, aucune autre donnée d'acheteur.

### 4.4 Technique

- Agrégats par live recalculés à chaque commande dans une table `show_stats` (une ligne par live), pour que le dashboard n'ait jamais à sommer des milliers de lignes à l'affichage.
- Table `show_buckets` : CA et commandes par live et par tranche de 5 minutes. Elle alimente les courbes et la heatmap.
- API interne REST en lecture (`/api/shows`, `/api/shows/{id}`, `/api/summary?period=`), flux SSE `/api/stream` pour le direct.
- PWA : manifeste, icônes, service worker limité à la mise en cache de l'interface (les données restent toujours demandées au serveur).

### 4.5 Critères d'acceptation

Fiche d'un live de la veille correcte sur les deux comptes, ventes d'après minuit incluses, à l'euro près par rapport aux analytics Whatnot. Affichage lisible sur iPhone.

---

## 5. M3 — Heatmap des meilleurs créneaux

### 5.1 Fonction

Une grille de 7 jours × 24 heures (heure de Paris). Chaque case affiche, au choix : le CA, le nombre de commandes ou le **€/h quand un live tournait**. Au survol : nombre de lives derrière la case, heures d'antenne, CA total. Les cases reposant sur moins de 3 lives sont grisées. Filtres : compte, période, animateur. Le filtre par catégorie de produit est abandonné : tous les produits sont dans la même catégorie.

### 5.2 Calcul

Pour chaque case (jour de semaine, heure) :

- CA de la case = somme du CA des commandes passées dans cette heure ;
- heures d'antenne = somme, sur tous les lives, des minutes de recouvrement entre le live et cette heure, divisée par 60 ;
- €/h = CA / heures d'antenne.

Ce calcul neutralise le fait qu'on fait plus de lives le soir : il mesure le rendement d'une heure d'antenne, pas le volume.

### 5.3 Heure d'arrêt conseillée

Sur les lives qui dépassent minuit, par tranche de 15 minutes à partir de 23 h : médiane du €/h de la tranche sur la période choisie. L'heure d'arrêt conseillée est le début de la première tranche où cette médiane passe sous le seuil (500 €/h par défaut, réglable) deux tranches de suite. Afficher la courbe et le nombre de lives qui la soutiennent ; pas de recommandation sous 5 lives.

### 5.4 Technique

Tout se calcule à partir de `show_buckets` et des heures de début et de fin des lives. Passage à l'heure d'été et d'hiver géré par `zoneinfo`, jamais par un décalage fixe.

---

## 6. M4 — Acheteurs

### 6.1 Fonction

Tableau des acheteurs par pseudo : nombre de commandes, CA, panier moyen, premier et dernier achat, nombre de lives fréquentés, compte(s). Fiche d'un acheteur : historique de ses commandes, lives, jours et heures habituels.

Segments calculés chaque nuit :

- **Nouveaux** : premier achat il y a moins de 30 jours.
- **Réguliers** : au moins 3 lives différents sur 90 jours.
- **Top 50** : par CA sur la période choisie.
- **Endormis** : dernier achat il y a plus de 30 jours, avec au moins 3 commandes au total.
- **Communs** : acheteurs présents sur les deux comptes.

Les seuils sont réglables.

### 6.2 Source des pseudos, deux modes

- **Mode dégradé (situation actuelle)** : le pseudo vient uniquement du ledger (colonne `buyer_name`, qui contient bien le pseudo et non le nom civil). Il arrive donc de quelques minutes à plus de 2 jours après le live. La page affiche « données acheteurs à jour au … ».
- **Mode complet (si Whatnot accorde `read:customers`)** : le champ `buyer` des commandes donne l'identifiant, le pseudo et le nom affiché en direct. La clé devient l'identifiant, stable même si le pseudo change.

L'adaptateur lit `buyer` s'il est présent et bascule tout seul d'un mode à l'autre. Un bandeau signale le mode actif.

---

## 7. M5 — Inventaire

### 7.1 Fonction

Lecture seule. Liste des produits des deux comptes : titre, photo, prix, stock disponible, coût unitaire saisi, valeur du stock (stock × coût), date de création. Filtres : ruptures (stock à 0), stock faible (seuil réglable), sans coût saisi. Total de la valeur du stock par compte.

### 7.2 Limites à connaître

- Le stock est porté par les variantes : un appel par produit pour le lire. Avec 2 requêtes/seconde, un catalogue de 2 000 produits se relit en 17 minutes. Relecture complète la nuit ; le jour, relecture ciblée sur `products.updated`.
- **Produits dormants** : non calculables de façon fiable. Les ventes en live passent par des fiches créées à la volée, sans lien avec les produits du catalogue. On ne peut afficher que « créé depuis plus de N jours et stock inchangé ».
- Aucun bouton d'écriture dans cette version.

---

## 8. M6 — Étiquettes automatiques

### 8.1 Ce qui change par rapport au brief initial

Le brief prévoyait une étiquette à chaque vente. Ce n'est pas adapté : Whatnot regroupe lui-même les achats d'un acheteur dans un envoi qui grossit pendant le live (vérifié : 5 commandes d'un même live dans un seul envoi). L'unité de travail est donc **l'envoi**, et la demande se fait **une fois le live terminé**.

### 8.2 Déroulé

1. `shows.ended` reçu. Attente réglable (10 minutes par défaut) pour laisser les derniers regroupements se faire.
2. Sélection des envois du live : statut `created`, aucune action requise (`required_actions` vide), pas de `ship_after` dans le futur (envoi retenu pour un regroupement hebdomadaire), mode « expédition » et non « retrait ».
3. **Mode simulation** (par défaut) : écrire dans `label_jobs` ce qui aurait été demandé, sans aucun appel. Un écran liste ces demandes fictives.
4. **Mode réel** (interrupteur par compte, activable par un administrateur) : `POST /shipments/{id}/generate_label` pour chaque envoi. L'appel ne prend que l'identifiant de l'envoi ; poids, dimensions et transporteur sont ceux déjà enregistrés sur l'envoi côté Whatnot.
5. La génération est asynchrone. Attendre le webhook `shipments.label_generated`. Sans nouvelle après 10 minutes, relire l'envoi ; sans étiquette après 30 minutes, marquer « échec » et alerter. Whatnot ne remonte pas les échecs de génération.
6. Récupérer le PDF via `documents.bundled_url` (étiquette + bordereau, lien valable 1 heure) ou `documents.label_url`, le déposer dans `data/labels/`, créer une tâche d'impression.
7. L'agent d'impression imprime et accuse réception.

Garde-fous : une seule demande par envoi (clé unique sur `shipment_id`), plafond du nombre de demandes par heure, bouton d'arrêt d'urgence, journal complet. Un envoi `replaced` annule sa tâche.

### 8.3 Deux blocages à lever avant le mode réel

- **`read:customers`** : sans ce scope, `documents` revient vide et le PDF est inaccessible (vérifié). Tant qu'il n'est pas accordé, M6 produit à la place des **bordereaux de préparation** par live : un PDF généré par notre backend, une page par envoi, avec les articles et les photos, sans adresse.
- **Test France** : l'appel n'a jamais été fait depuis un compte français. Des étiquettes Colissimo existent déjà sur le compte, ce qui est bon signe. Premier essai sur un seul envoi, avec l'accord de Brice, sur `Full Box`. À vérifier à cette occasion : si la demande entraîne un coût.

### 8.4 Agent d'impression

- Petit programme Python empaqueté avec PyInstaller, un exécutable Mac et un Windows, lancé au démarrage du poste.
- Il interroge le backend en HTTPS (« long polling » sur `/api/print/jobs`), avec son jeton. Aucune ouverture de port sur le poste.
- Impression : `lp` (CUPS) sur Mac ; SumatraPDF en ligne de commande sur Windows. Format 100 × 150 mm (4×6 pouces), compatible Rollo, DYMO 4XL et thermiques génériques.
- Fenêtre de réglage minimale : choix de l'imprimante, test d'impression, file en cours, réimpression d'une étiquette.
- États d'une tâche : en attente, envoyée, imprimée, en erreur. Réimpression possible depuis le dashboard.

### 8.5 Données personnelles

Le PDF d'étiquette contient le nom et l'adresse de l'acheteur. Il est conservé 7 jours pour permettre la réimpression, puis supprimé. L'adresse n'est jamais extraite ni mise en base.

### 8.6 Critère d'acceptation

Une journée complète d'étiquettes sans erreur ni doublon, sur `Full Box` d'abord, après une semaine de simulation concordante.

---

## 9. M7 — Photo de chaque vente

### 9.1 Fonction

Chaque vente d'un live suivi sur l'ordinateur du studio reçoit une image du flux au moment de l'adjudication. Les photos apparaissent dans le fil du live, la fiche du live, le récap et les bordereaux de préparation.

### 9.2 Technique

La difficulté : le webhook arrive quelques secondes après la vente, alors que l'article a peut-être déjà quitté l'écran. Solution : une **mémoire tampon d'images**.

1. Sur la page de notre live, l'extension capture l'onglet une fois par seconde (`chrome.tabs.captureVisibleTab`, limité par Chrome à 2 captures par seconde) et garde les 30 dernières images en mémoire, en JPEG qualité 70.
2. Le backend signale chaque vente à l'extension par SSE, avec l'heure exacte de la commande.
3. L'extension choisit l'image la plus proche de cette heure moins 2 secondes (décalage réglable après essai), la recadre sur la zone vidéo et l'envoie au backend.
4. Le backend l'enregistre sous `data/photos/AAAA-MM-JJ/show_id/order_id.jpg`. Purge automatique après 90 jours.

Contraintes : l'onglet du live doit être visible au premier plan d'une fenêtre Chrome (une fenêtre dédiée sur le poste du studio) ; la capture exige la permission d'hôte sur `whatnot.com`. Si le live n'est suivi que sur téléphone, il n'y a pas de photo et tout le reste fonctionne. En Manifest V3, le service worker s'endort : la connexion SSE est tenue par le script de la page du live, pas par le service worker.

---

## 10. M8 — Récap de fin de live

### 10.1 Fonction

À la fin d'un live, une page liste les acheteurs avec leurs articles, leur total, et un message de remerciement prêt à copier. Un bouton « copier », une case « envoyé » cochée à la main, un compteur d'avancement. Aucun envoi automatique : l'API n'a pas de messagerie.

### 10.2 Technique

- Regroupement par envoi dès la fin du live (un envoi ≈ un acheteur), remplacé par le pseudo quand il est connu : tout de suite avec `read:customers`, sinon à l'arrivée du ledger. Tant que le pseudo manque, la ligne affiche le lien vers l'envoi dans le tableau de bord Whatnot, où l'acheteur est visible.
- Messages construits à partir de modèles dans `config/messages.yaml` : plusieurs variantes par situation (un article, plusieurs articles, gros panier, gagnant d'un give, premier achat), variables `{pseudo}`, `{articles}`, `{nb}`. La variante est choisie de façon tournante pour qu'un même acheteur ne reçoive pas deux fois la même.
- Pas d'IA nécessaire ici : des modèles donnent un ton constant et un résultat immédiat. Brice fournit ou valide les textes au ton Nino Jeans.

---

## 11. M9 — Extension Chrome « CA sur Whatnot »

### 11.1 Fonction

- **Bandeau** sur whatnot.com, uniquement sur nos lives et notre profil : CA du live en cours, €/h glissant, commandes, panier moyen, écart avec le même jour de la semaine précédente à durée égale. Repliable, déplaçable.
- **Popup** de l'icône : résumé du jour par compte, lien vers le dashboard, état de la connexion.
- **Capture photo** (M7), activable par poste.

### 11.2 Technique

- Manifest V3, TypeScript. Permissions : hôte `whatnot.com` et l'adresse de notre backend, `storage`, `tabs` (pour la capture).
- Bandeau injecté dans un Shadow DOM, pour ne pas dépendre du style de Whatnot ni le perturber.
- L'extension ne lit que l'adresse de la page et, au besoin, le nom du vendeur affiché, pour savoir si la page est l'une des nôtres. Elle n'appelle aucune API interne de Whatnot, ne lit aucun cookie, ne transmet rien d'autre que les captures d'image.
- Données : `GET /api/ext/live` sur notre backend avec le jeton du poste, puis SSE.
- Distribution hors Chrome Web Store : chargement en mode développeur sur les postes concernés, ou publication privée (**à confirmer**).

### 11.3 Point non vérifié

L'API donne l'adresse du live dans le tableau de bord vendeur, pas son adresse publique. La façon de relier une page publique de live à notre `show_id` reste à établir par essai. Repli : reconnaître notre nom de vendeur dans la page et prendre le live en cours du compte.

---

## 12. M10 — Assistant IA sur nos lives

### 12.1 Fonction

Poser des questions en français dans Claude (application de bureau ou Claude Code) : « Combien a-t-on fait jeudi après minuit sur Full Box ? », « Quel animateur a le meilleur €/h ce mois-ci ? ».

### 12.2 Technique

Serveur MCP en Python (SDK officiel), lancé en local, qui ouvre `cockpit.db` en lecture seule (`mode=ro`). Outils exposés :

| Outil | Paramètres | Réponse |
|---|---|---|
| `ca_periode` | début, fin, compte, heure de début et de fin dans la journée | CA TTC et HT, commandes, panier, nombre de lives |
| `top_lives` | période, compte, critère (CA, €/h, profit), nombre | liste classée |
| `profit_live` | `show_id` ou date | détail complet du profit |
| `comparer_animateurs` | période | tableau par animateur |
| `heatmap` | période, compte, mesure | grille jour × heure |
| `fiche_acheteur` | pseudo | agrégats et historique |
| `segment_acheteurs` | segment, compte | liste de pseudos avec agrégats |
| `etat_stock` | compte, filtre | ruptures, valeur du stock |

Chaque outil réutilise les fonctions des services du backend, pour que l'assistant et le dashboard donnent toujours le même chiffre. Pas d'outil « SQL libre ». Les réponses ne contiennent que des pseudos. Chaque réponse rappelle le fuseau (heure de Paris) et si les chiffres sont estimés ou définitifs.

---

## 13. Hébergement, exploitation, tests

### 13.1 Deux modes de lancement

- **VPS** (recommandé) : Docker Compose avec deux conteneurs, `backend` et `caddy`. Un nom de domaine, HTTPS automatique. 2 Go de mémoire suffisent.
- **PC de l'entrepôt** : même Docker Compose, plus un tunnel (Cloudflare Tunnel ou équivalent) pour donner une adresse publique aux webhooks sans ouvrir la box. Plus fragile : coupure de courant ou mise en veille interrompent le suivi en direct. Le rattrapage récupère les données au redémarrage, mais les étiquettes et les photos du live en cours sont perdues.

### 13.2 Surveillance

Alertes par e-mail ou notification : aucun webhook pendant un live, 429 répétés, écart de rapprochement supérieur à 1 %, échec d'étiquette, champ de l'API disparu, sauvegarde manquée, jeton API proche de l'expiration.

### 13.3 Tests

- Unitaires : calculs de CA, minuit, changement d'heure, frais, coût d'achat, heatmap.
- Adaptateur : sur réponses enregistrées, y compris les cas limites (commande `failed` sans création, envoi remplacé, give à 0 €).
- Webhooks : signature valide et invalide, doublon, désordre. La doc fournit un exemple signé avec son secret, utilisable tel quel.
- Bout en bout : rejouer les événements d'un vrai live enregistré et comparer le résultat aux analytics.

---

## 14. Ordre de réalisation et charge indicative

| Jalon | Contenu | Charge indicative | Dépend de |
|---|---|---|---|
| J1 | Socle, M1, import historique, page Santé | 8 à 10 jours | Deux jetons API, hébergement |
| J2 | M2 et M3 | 8 à 10 jours | J1 |
| J3 | M9 et M7 | 5 à 6 jours | J1, un poste au studio |
| J4 | M6 en simulation, agent d'impression, puis réel | 6 à 8 jours | `read:customers`, test France |
| J5 | M4, M5, M8, M10 | 6 à 7 jours | J1 ; ledger pour M4 et M8 |

Les charges sont des ordres de grandeur pour un développeur à l'aise avec Python et React ; elles ne comptent ni les allers-retours de validation ni les délais de réponse de Whatnot.

## 15. Décisions attendues de Brice

1. Sens du coefficient de coût (coût = CA HT / coefficient ?).
2. Rattachement d'un live qui passe minuit : au jour de son début ?
3. Les animateurs voient-ils le profit et les coûts ?
4. Hébergement : VPS ou PC de l'entrepôt.
5. Textes des messages de remerciement.
6. Grille de rémunération des vendeurs (paliers et primes).
7. Confirmation des taux B2B (4 %) et du rebate annuel (2,7 %).
8. Traitement de la TVA dans le profit, à voir avec le comptable.
