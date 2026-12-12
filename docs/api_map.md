# Cartographie de l'API Whatnot Seller — Phase 0 (Nino Cockpit)

Relevé du 12/12/2026. Sources : doc officielle `developers.whatnot.com` (pages + spec OpenAPI 2.0.0 + spec webhooks) et appels réels `get_*` / `list_*` via le connecteur MCP. Aucun appel d'écriture n'a été fait.

Légende : **[réel]** = vu dans une réponse de l'API ; **[doc]** = lu dans la doc, pas observé ; **[non vérifié]** = à contrôler.

## 0. Ce qui a été testé, et ce qui ne l'a pas été

| Point | Résultat |
|---|---|
| Compte `shoptonstock` | Répond. `id` 9144574, `seller_currency` EUR, `country_code` FR, `can_go_live` true. |
| Compte `Full Box` | **Non testé.** Un seul connecteur Whatnot est branché dans cette session et il pointe sur `shoptonstock`. Tout ce document décrit donc un seul compte. |
| Les 13 outils du §6 du brief | Tous appelés sur `shoptonstock`, tous en HTTP 200. |
| Webhooks | Lus dans la doc uniquement. Aucun abonnement créé, aucune livraison observée. |
| Profondeur de l'historique | Non mesurée (il faudrait paginer toutes les commandes). Un rapport financier existant couvre 01/01/2026 → 25/11/2026. |
| Règle « analytics coupées à minuit » du brief | **Vérifiée et infirmée** sur le live du 28/11. Voir §3.2. |
| `POST /reports` | Autorisé par Brice le 12/12. 3 rapports financiers générés pour ces vérifications. |

## 1. Généralités

| Sujet | Constat |
|---|---|
| Statut | **[doc]** « Seller API v2 is generally available » depuis le 29/10/2026. Ce n'est plus une Developer Preview, mais le changelog montre 1 à 3 changements par semaine, dont un cassant (05/11). La couche `adapters/whatnot/` reste nécessaire. |
| Base | `https://api.whatnot.com/seller-api/rest/v2` |
| Auth | `Authorization: Bearer <jeton>`. Jeton personnel `wn_pat_tk_…` créé dans le tableau de bord développeur (propriétaire du compte seulement), ou OAuth `wn_access_tk_…`. |
| Scopes | `read:inventory`, `write:inventory`, `read:merchandising`, `write:merchandising`, `read:orders`, `write:orders`, `read:shipments`, `write:shipments`, `read:customers`, `read:reports`, `write:reports`, `read:shows`. Écrire inclut lire. |
| Limite de débit | **[réel]** en-tête `ratelimit-limit: 2, 2;w=1` → **2 requêtes/seconde**. **[doc]** annonce 10/s. On code sur la valeur lue dans l'en-tête, pas sur une constante. 429 avec `Retry-After`. |
| Pagination | Curseur opaque `next_cursor` (null en fin de liste), `limit` 1 à 50 (10 par défaut), `reverse` (true = plus récent d'abord). |
| Dates | UTC, ISO 8601 à la milliseconde. Dans les CSV de rapports : `2026-12-04 11:05:21.207000` (UTC, sans fuseau). |
| Montants | Objet `{"amount": "6.65", "currency": "EUR"}`, `amount` est une **chaîne**. |
| Erreurs | RFC 9457 (`type`, `title`, `status`, `detail`), sauf 422 de validation (`detail[]`). |
| Données client | `buyer`, `recipient`, `documents` exigent `read:customers`. **[doc]** pour les webhooks : « only if Whatnot has approved your app for access ». **[réel]** ces trois champs sont `null` partout sur ce connecteur. |

## 2. Endpoints

Lecture : `GET /users/me`, `/shows`, `/shows/{id}`, `/analytics/shows/{id}`, `/orders`, `/orders/{id}`, `/orders/{id}/items`, `/orders/{id}/items/{item_id}`, `/products`, `/products/{id}`, `/products/{id}/variants`, `/products/{id}/variants/{id}`, `/merchandising/products/{id}`, `/merchandising/products/{id}/shows`, `/shipments`, `/shipments/{id}`, `/shipments/{id}/items`, `/shipments/{id}/items/{item_id}`, `/shipping/dimension_profiles`, `/shipping/dimension_profiles/{id}`, `/reports`, `/reports/{id}`.

Écriture (aucune appelée) : `POST /shipments/{id}/generate_label`, `POST /shipments/add_tracking_code`, `POST /orders/{id}/cancel`, `POST /products`, `PATCH /products/{id}`, `DELETE /products/{id}`, `PATCH /products/{id}/variants`, `POST /inventory/set`, `POST /inventory/adjust`, `POST /merchandising/products/{id}`, `POST /reports`, `POST /users/disconnect`.

Filtres disponibles : `status` sur `/shows` et `/reports`. **Rien d'autre.** Pas de filtre par date, par live, par statut ou par acheteur sur `/orders` ni sur `/shipments`.

Absent de l'API : messagerie, litiges, retours, avis, abonnés, liste d'acheteurs, courbe de spectateurs dans le temps, données d'autres vendeurs, gestion des abonnements webhooks.

## 3. Ressources

### 3.1 Show — `list_shows`, `get_a_show`

| Champ | Type | Observé |
|---|---|---|
| `id` | uuid | rempli |
| `title` | string | rempli |
| `url` | string | lien tableau de bord vendeur |
| `description` | string / null | **null** sur les 3 lives vus |
| `status` | `scheduled` `live` `stopped` `ended` `cancelled` | `ended` |
| `visibility` | string | `public` |
| `scheduled_start_at` | datetime | rempli. **[doc]** « Not updated when the show goes live » : ce n'est pas l'heure réelle de début. |
| `ended_at` | datetime / null | rempli |
| `thumbnail` | `{id, url, alt}` | rempli |
| `created_at`, `updated_at` | datetime | remplis |

Pièges :
- **Pas d'heure réelle de début dans Show.** Elle est dans `get_show_analytics.start_time` (écart observé : 66 ms avec `scheduled_start_at`, mais rien ne garantit que ce soit toujours le cas).
- `list_shows` exige un `status` (défaut `scheduled`) : il faut un appel par statut. Tri par `scheduled_start_at`.
- `get_a_show` renvoie exactement les mêmes champs que la liste.
- Pas de champ animateur, pas de catégorie, pas d'objectif.

Webhooks : `shows.created`, `shows.updated`, `shows.started`, `shows.ended`, `shows.cancelled` (scope `read:shows`). Exemple doc pour `shows.started` : `data` = `{"show_id": …}` seulement.

### 3.2 Analytics d'un live — `get_show_analytics` (scope `read:reports`)

Relevé sur le live du 10/12 (19:50 → 00:11 UTC, soit 20:50 → 01:11 heure de Paris) :

| Champ | Valeur observée |
|---|---|
| `show_id`, `title` | remplis |
| `start_time` | `2026-12-10T19:50:49.478Z` |
| `started_by_username` | **null** (null quand le live est lancé depuis le compte principal) |
| `calculation_status` | `GENERATED` (autres : `NOT_ENDED`, `PENDING`, `WILL_NOT_BE_CALCULATED`) |
| `sales` | 12 406,37 EUR |
| `estimated_earnings` | 11 193,75 EUR |
| `orders_count` | 1 041 (hors giveaways) |
| `average_order_value` | 11,92 EUR |
| `giveaway_orders_count` / `giveaway_spend` | 35 / −64,79 EUR (frais de port des gives) |
| `show_impression_count` / `show_clickthrough_rate` | 42 775 / 18,65 |
| `buyers_count`, `first_time_buyers_count`, `returning_buyers_count` | 309 / 113 / 196 |
| `giveaway_winners_count` (+ first_time / returning) | 32 / 13 / 19 |
| `buyer_shares_count` | 49 |
| `stream_minutes` | **260** |
| `max_concurrent_viewers`, `total_views`, `distinct_viewers_count` | 438 / 10 137 / 4 745 |
| `average_rating` | **null** |

Constats :
- `stream_minutes` = 260 correspond à toute la durée 19:50 → 00:11 UTC, donc au-delà de minuit heure de Paris (23:00 UTC). Sur ce live, la durée n'est ni à 0 ni coupée à minuit.
- **Pas de coupure du CA à minuit [réel].** Contrôle sur le live du 28/11 (19:00 → 01:06 UTC, soit 20:00 → 02:06 heure de Paris), rapproché du rapport financier :

  | | Analytics API | Rapport financier (ventes payantes du live) |
  |---|---|---|
  | CA | 17 706,68 | 17 706,68 (somme de `post_coupon_price`) |
  | Commandes | 1 856 | 1 856 |
  | Acheteurs | 493 | 493 pseudos |
  | Gains estimés | 15 978,93 | 16 070,05 net des ventes − 91,12 de port des gives = 15 978,93 |

  Les 706 commandes passées après minuit heure de Paris (6 330,70 €) sont bien dans `sales`. Sur ce live, `sales` = CA après coupon vendeur, hors port, hors gives, minuit inclus. Un seul live contrôlé : le recalcul par les commandes reste la règle, et l'écart avec `sales` devient un test automatique.
- Pendant un live : `NOT_ENDED` avec métriques nulles **[doc]**. Aucun chiffre de spectateurs en direct.
- Aucune série temporelle : uniquement des totaux par live.

### 3.3 Order — `list_orders`, `get_an_order` (scope `read:orders`)

| Champ | Type | Observé |
|---|---|---|
| `id` | string numérique | rempli |
| `url` | string | rempli |
| `status` | `pending` `pending_fulfillment` `completed` `cancelled` `failed` | `pending_fulfillment` |
| `failure_reason` | `payment_failed` / `other` / null | null (ajouté le 11/12/2026) |
| `show_id` | uuid / null | rempli (null hors live) |
| `transaction_type` | `auction` `buy_it_now` `giveaway` `other` | `auction`, `giveaway` |
| `buyer` | `{id, username, display_name}` / null | **null sur les 11 commandes vues** (ventes et gives) |
| `amounts.subtotal` | Money | rempli |
| `amounts.shipping` | Money | 0 sur l'échantillon |
| `amounts.tax` | Money | 0 sur l'échantillon |
| `amounts.applied_discount` | `{type, amount}` / null | `{"type":"percentage","amount":0,35 EUR}` sur 2 commandes |
| `amounts.total` | Money | rempli |
| `created_at`, `updated_at` | datetime | remplis |
| `cancelled_at` | datetime / null | null |

Constats :
- `subtotal` est **déjà net du coupon vendeur** (6,65 avec une remise de 0,35 ; l'article est parti à 7,00).
- `tax` = 0 et `shipping` = 0 sur l'échantillon alors que le rapport financier montre un `buyer_paid` supérieur au prix des articles. Le sens exact de ces deux champs pour un vendeur français reste **[non vérifié]** ; ne pas s'en servir pour la TVA.
- Liste triée par création, plus récente d'abord. Aucun filtre : pour un live ou une période, il faut paginer et s'arrêter sur `created_at`.
- `get_an_order` = mêmes champs que la liste.

Webhooks : `orders.created`, `orders.updated` (annulation, fin, échec). `data` = l'objet Order ci-dessus. Une commande `failed` peut arriver sans `orders.created` préalable.

### 3.4 Order item — `list_order_items`

| Champ | Observé |
|---|---|
| `id`, `order_id` | remplis |
| `product_id` | rempli |
| `variant_id` | rempli (uuid) |
| `product_external_id`, `variant_external_id` | **null** |
| `purchased_item` `{title, description, sku}` | titre `SAPE #979`, `sku` **null** |
| `quantity` | 1 |
| `unit_price` | Money |
| `price_includes_tax` | **false** |
| `shipment_id` | rempli |

Constat : les articles vendus en live sont des fiches génériques numérotées (« SAPE #979 »), sans SKU. Le lien vente → produit réel du stock n'existe pas dans les données.

### 3.5 Product — `list_products` (scope `read:inventory`)

| Champ | Observé |
|---|---|
| `id`, `title`, `description`, `url` | remplis |
| `external_id` | **null** |
| `category` `{id, name}` | `265` / `Deal Hunting` |
| `attributes`, `options` | listes **vides** |
| `media[]` `{id, url, alt}` | 2 images |
| `dimension_profile` | objet complet (voir 3.9) |
| `cost_per_item` | **null** (champ ajouté le 07/12/2026, jamais renseigné) |
| `hazardous_material` | `not_hazardous` |
| `created_at`, `updated_at` | remplis |

Webhooks : `products.created`, `products.updated`, `products.deleted`. **[doc]** non envoyés pour les produits créés pour un live (quick-add, giveaways), donc pas pour nos « SAPE #… ».

### 3.6 Variant — `list_product_variants`

| Champ | Observé |
|---|---|
| `id` (uuid), `product_id` | remplis |
| `sku`, `external_id`, `country_of_origin` | **null** |
| `selected_options`, `media` | **vides** |
| `price` | Money |
| `pricing.buy_it_now.price`, `pricing.auction.start_price` | encore renvoyés, alors que le changelog du 05/11 annonce leur remplacement par `price`. Lire `price`. |
| `inventory.available_quantity` | 40 |

Le stock est par variante : il faut un appel par produit pour le lire. Pas de quantité vendue, pas de date de dernière vente.

### 3.7 Shipment — `list_shipments`, `get_a_shipment` (scope `read:shipments`)

| Champ | Observé |
|---|---|
| `id`, `url` | remplis |
| `status` | `created`, `label_generated` (autres : `dropped_off`, `in_transit`, `delivered`, `failed`, `cancelled`, `cancelled_not_shipped`, …) |
| `fulfillment_method` | `shipping` (autre : `pickup`) |
| `recipient` | **null** (exige `read:customers`) |
| `weight`, `dimensions` | remplis |
| `signature_required` | false |
| `hazardous_material` | `not_hazardous` |
| `tracking` `{carrier, service, tracking_code, last_mile_tracking_code}` | `colissimo` / `colissimo_home_c2c` avec code, et `la_poste` / `la_poste_lettre_suivie` sans code |
| `documents` `{label_url, bundled_url, commercial_invoice_url}` | **null**, y compris sur un envoi `label_generated` (exige `read:customers`) |
| `insurance` | null |
| `seller_paid_shipping_cost` | 2,09 EUR sur un give, null ailleurs |
| `required_actions` | vide |
| `dropoff_due` | rempli sur l'envoi `created` |
| `ship_after`, `replacement_shipment_id` | null |
| `created_at`, `updated_at` | remplis |

Constats :
- Pas d'adresse dans l'objet Shipment (seul le webhook `shipments.created` porte `destination_address`, sous réserve d'approbation). C'est favorable au RGPD.
- `get_a_shipment` = mêmes champs que la liste.

Webhooks : `shipments.created`, `shipments.label_generated`, `shipments.tracking_code_added`, `shipments.parcel_updated`, `shipments.items.added`, `shipments.items.removed`, `shipments.cancelled`, `shipments.replaced`.

### 3.8 Shipment item — `list_shipment_items`

Champs : `id`, `shipment_id`, `order_id`, `order_item_id`, `dimension_profile`, `hazardous_material`, `country_of_origin` (null), `created_at`, `updated_at`.

**Regroupement des envois [réel]** : l'envoi 562507992 contient 5 articles issus de 5 commandes différentes du même live, passées entre 20:39 et 22:42 UTC. Whatnot regroupe donc lui-même les achats d'un acheteur dans un seul envoi, qui grossit pendant le live. Dans le rapport financier du 04/12 : 337 envois pour 310 acheteurs, et un seul envoi rattaché à plus d'un pseudo. `ship_after` signale les envois retenus pour un regroupement hebdomadaire **[doc]**.

Conséquence : `shipment_id` sert de substitut d'acheteur à l'intérieur d'un live, même sans `read:customers`.

### 3.9 Dimension profile — `list_dimension_profiles`

Champs : `id`, `name`, `weight {value, unit}`, `dimensions` (**null** sur les 5 profils), `ownership` (`seller`), `active`. Profils vus : « Colissimo dom » 751 g, « Carton colissimor » 250 g, « colissimo ok » 751 g, « give abo » 1 g, « Carton x2 » 100 g. Aucun champ « profil par défaut ».

### 3.10 Étiquette — `request_a_shipping_label` (non appelé)

- `POST /shipments/{shipment_id}/generate_label`, scope `write:shipments`. **Un seul paramètre : `shipment_id`.** On ne choisit ni profil de dimensions ni transporteur : la doc dit « using the shipment's saved settings ».
- Asynchrone : 200 = mis en file. Le résultat arrive par le webhook `shipments.label_generated`. Les échecs côté Whatnot « are not currently exposed ».
- Refus possibles : 403 `seller-verification-required`, 409 `label-generation-rejected`, 503.
- Le PDF est dans `documents.label_url` / `bundled_url` (lien valable 1 h), donc **illisible sans `read:customers`**.
- France : des envois de ce compte sont en `label_generated` chez Colissimo, donc les étiquettes Whatnot existent pour la France. Que l'appel API fonctionne pour un vendeur FR reste **[non vérifié]** (aucune restriction de pays dans la doc, aucun appel fait).

### 3.11 Rapports — `list_reports`, `get_a_report` (scope `read:reports`)

Objet : `id`, `report_type`, `status`, `report_parameters`, `report_url` (CSV sur S3, lien signé 7 jours), `created_at`, `updated_at`.

Trois types générables par `POST /reports` (scope `write:reports`, **c'est un appel d'écriture**) :

| Type | Paramètres | Contenu |
|---|---|---|
| `seller_financial_report` | `start_date`, `end_date` | une ligne par mouvement du grand livre. Retard possible de 24 h. |
| `analytics_livestreams_report` | filtre par date de début, par titre, ou jusqu'à 100 `show_ids` | une ligne par live, mêmes métriques que 3.2 |
| `analytics_overview_report` | `start_at`, `end_at` | une ligne par jour : ventes, commandes, acheteurs, abonnés gagnés, minutes de live, spectateurs/heure |

**Rapport financier lu en vrai** (live du 04/12, 1 092 lignes, rapport déjà présent sur le compte) :

| Colonne | Rempli | Remarque |
|---|---|---|
| `transaction_completed_at_utc`, `order_placed_at_utc` | 100 % | |
| `transaction_type` | 100 % | `ORDER_EARNINGS` (1 090), `TIP` (2) |
| `order_id`, `listing_title`, `product_category` | 1 090 | |
| `buy_format` | 1 090 | `AUCTION` 924, `BUY_IT_NOW` 88, `GIVEAWAY` 78 |
| `sale_type` | 88 | `FLASH` |
| `quantity_sold` | 100 % | |
| `sku` | **0 %** | |
| `cost_of_goods` | 100 % mais **toujours 0.0** | |
| `livestream_id`, `livestream_title` | 100 % | même uuid que `show_id` |
| `buyer_name` | 100 % | **pseudo** de l'acheteur (310 distincts), aucun nom civil |
| `buyer_state` | 46 % | |
| `buyer_country` | 1 090 | FR 1 059, BE 31 |
| `shipment_id` | 100 % | |
| `transaction_amount` | 100 % | net vendeur, négatif pour un give (−2,09) |
| `buyer_paid`, `original_item_price`, `coupon_cost`, `post_coupon_price` | 100 % | |
| `seller_shipping_charge` | 100 % | 2,09 sur 55 lignes |
| `commission_fee`, `processing_fee` | 100 % | |
| `commission_tax`, `processing_fee_tax` | 100 % mais **toujours 0.0** | |
| `ledger_transaction_id` | 100 % | unique, bonne clé d'idempotence |

**Date des écritures [réel]** : le rapport filtre sur la date d'écriture comptable (`transaction_completed_at_utc`), pas sur la date de commande. Les gives sont écrits à la seconde. Les ventes payantes d'un live sont écrites **en bloc, plus tard** : 2 minutes après la fin pour le live du 04/12, 10 à 26 heures après pour ceux du 29/11 et du 01/12, 2 jours pour celui du 27/11. Le live du 10/12 n'avait encore aucune vente écrite 37 heures après sa fin. Conséquences : le rapport ne sert pas au temps réel ; pour un live donné il faut demander une fenêtre large (au moins 3 jours après la fin) puis filtrer sur `livestream_id`.

Frais réels recalculés sur ce live : commission = **4,51 %** de `post_coupon_price` ; traitement = 782,88 €, cohérent avec **2,42 % de `buyer_paid` + 0,25 € par commande payante**. Les taux du brief sont confirmés sur ce live.

Autres types de mouvements possibles **[doc]** : `SHIPPING_CHARGE`, `CARRIER_ADJUSTMENT`, `ORDER_REFUND`, `ORDER_REFUND_SHIPPING_COSTS`, `APPEALED_ORDER_REFUND`, …

## 4. Webhooks **[doc]**

- 20 topics : `orders.created`, `orders.updated`, `shows.created|updated|started|ended|cancelled`, `merchandising.products.added_to_show|removed_from_show`, `shipments.created|label_generated|tracking_code_added|parcel_updated|items.added|items.removed|cancelled|replaced`, `products.created|updated|deleted`.
- Abonnement « per client app », depuis le tableau de bord développeur uniquement (URL + topics). Pas d'endpoint REST. Il faut une URL HTTPS publique.
- Enveloppe : `{type, timestamp, data, version: "v2", seller_id}`. `seller_id` distingue les deux comptes.
- Signature Standard Webhooks : en-têtes `webhook-id`, `webhook-timestamp`, `webhook-signature` (`v1,` + HMAC-SHA256 base64 de `{id}.{timestamp}.{corps brut}`). Secret `wn_wh_…` : retirer le préfixe avant décodage base64. Rejet au-delà de 5 min d'écart.
- Idempotence par `webhook-id` (identique entre les reprises). Livraison au moins une fois, **sans garantie d'ordre**.
- Réponse 2xx attendue en moins de 5 s. 11 tentatives sur environ 2,5 jours, puis abandon ; un endpoint qui échoue longtemps est désabonné.
- Whatnot recommande lui-même un rattrapage périodique par l'API.

## 5. Écarts avec le brief

| Brief | Constat |
|---|---|
| API en « Developer Preview » | GA depuis le 29/10/2026, mais évolue chaque semaine. |
| Deux connexions MCP `whatnot-shop` et `whatnot-fullbox` | Une seule connexion ici, sur `shoptonstock`. |
| `stream_minutes` = 0 tant que non consolidé | 260 sur un live terminé depuis 36 h. Le cas « 0 » n'a pas été observé ; garder le repli `ended_at − start_time`. |
| Analytics coupées à minuit | Infirmé sur le live du 28/11 : `sales` contient les ventes d'après minuit, à l'euro près. |
| `request_a_shipping_label` avec le profil de dimensions par défaut | L'appel ne prend que `shipment_id`. Pas de profil par défaut dans l'API. |
| Étiquette à chaque vente | Un envoi regroupe les achats d'un acheteur et grossit pendant le live. L'étiquette se demande par envoi, une fois le live terminé. |
| Rapports absents du brief | `reports` donne les pseudos, les frais réels par commande et l'historique par période : c'est la meilleure source pour l'import et le contrôle à ±1 %, avec un retard d'écriture de quelques minutes à plus de 2 jours. |
| 2 requêtes/seconde | Confirmé par les en-têtes (la doc dit 10). |
