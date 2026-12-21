/**
 * Transporteurs Whatnot : codes canoniques, libelles FR et liens de suivi.
 *
 * Les codes viennent de l'enumeration `carrier` de l'API Whatnot (celle que
 * `add_a_tracking_code_to_order_items` accepte). C'est la source d'autorite :
 * l'API renvoie `tracking.carrier: "colissimo"`, pas « Colissimo » ni « La
 * Poste », donc on indexe sur le code et on ne devine plus rien a partir d'un
 * libelle en texte libre.
 *
 * `url` absent = pas de lien construit. La conversation part alors en relecture
 * humaine via le garde-fou `missing_context`, plutot que de recevoir un lien
 * inventé. C'est voulu.
 */

export const CARRIERS = {
  colissimo: {
    label: 'Colissimo',
    url: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${n}`,
  },
  la_poste: {
    label: 'La Poste',
    url: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${n}`,
  },
  mondial_relay: {
    label: 'Mondial Relay',
    url: (n) => `https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=${n}`,
  },
  chronopost: {
    label: 'Chronopost',
    url: (n) => `https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosAvis=${n}`,
  },
  dhl: { label: 'DHL', url: (n) => `https://www.dhl.com/fr-fr/home/tracking.html?tracking-id=${n}` },
  dhl_fr: { label: 'DHL', url: (n) => `https://www.dhl.com/fr-fr/home/tracking.html?tracking-id=${n}` },
  dhl_de: { label: 'DHL', url: (n) => `https://www.dhl.com/de-de/home/tracking.html?tracking-id=${n}` },
  dhl_be_nl: { label: 'DHL', url: (n) => `https://www.dhl.com/be-en/home/tracking.html?tracking-id=${n}` },
  dhl_gb: { label: 'DHL', url: (n) => `https://www.dhl.com/gb-en/home/tracking.html?tracking-id=${n}` },
  dhl_au: { label: 'DHL', url: (n) => `https://www.dhl.com/au-en/home/tracking.html?tracking-id=${n}` },
  dpd_de: { label: 'DPD', url: (n) => `https://tracking.dpd.de/status/fr_FR/parcel/${n}` },
  dpd_uk: { label: 'DPD', url: (n) => `https://track.dpd.co.uk/search?reference=${n}` },
  gls: { label: 'GLS', url: (n) => `https://gls-group.com/FR/fr/suivi-colis?match=${n}` },
  ups: { label: 'UPS', url: (n) => `https://www.ups.com/track?loc=fr_FR&tracknum=${n}` },
  usps: { label: 'USPS', url: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}` },
  fedex: { label: 'FedEx', url: (n) => `https://www.fedex.com/fedextrack/?trknbr=${n}` },
  royal_mail: { label: 'Royal Mail', url: (n) => `https://www.royalmail.com/track-your-item#/tracking-results/${n}` },
  hermes_uk: { label: 'Evri', url: (n) => `https://www.evri.com/track/parcel/${n}` },
  post_nl: { label: 'PostNL', url: (n) => `https://postnl.nl/tracktrace/?B=${n}` },
  deutsche_post: { label: 'Deutsche Post', url: (n) => `https://www.deutschepost.de/sendung/simpleQuery.html?form.sendungsnummer=${n}` },
  austrian_post_byol: { label: 'Österreichische Post' },
  canada_post: { label: 'Postes Canada', url: (n) => `https://www.canadapost-postescanada.ca/track-reperage/fr#/resultList?searchFor=${n}` },
  australia_post: { label: 'Australia Post', url: (n) => `https://auspost.com.au/mypost/track/#/details/${n}` },
  chitchats: { label: 'Chit Chats', url: (n) => `https://chitchats.com/tracking/${n}` },
  uniuni: { label: 'UniUni', url: (n) => `https://www.uniuni.com/track?tracking_number=${n}` },
  gofo: { label: 'GOFO' },
  // Transporteurs de fret « bring your own label » : pas de suivi grand public.
  abf_byol: { label: 'ABF' },
  bluegrace_byol: { label: 'BlueGrace' },
  estes_byol: { label: 'Estes' },
  freight_quote_byol: { label: 'FreightQuote' },
  kuehne_nagel_byol: { label: 'Kuehne+Nagel' },
  xpo_byol: { label: 'XPO' },
};

/**
 * Modes de livraison renvoyes par l'API dans `tracking.service`.
 * Utile au SAV : « point relais » et « a domicile » n'appellent pas la meme
 * reponse quand le client dit qu'il n'a rien recu.
 */
export const SERVICE_KINDS = {
  pickup_point: /pick_?up_?point|relay|relais|point_retrait|locker/i,
  home: /home|domicile|c2c_home/i,
};

/** @param {string} code code transporteur de l'API */
export function carrierLabel(code) {
  if (!code) return '';
  return CARRIERS[code]?.label || humanize(code);
}

/**
 * Lien de suivi public. Chaine vide si le transporteur n'en expose pas.
 * @param {string} code
 * @param {string} trackingCode
 */
export function carrierTrackingUrl(code, trackingCode) {
  if (!code || !trackingCode) return '';
  const entry = CARRIERS[code];
  if (!entry?.url) return '';
  return entry.url(encodeURIComponent(trackingCode));
}

/**
 * Nature du service de livraison : 'pickup_point', 'home' ou ''.
 * @param {string} service valeur de `tracking.service`
 */
export function serviceKind(service) {
  if (!service) return '';
  for (const [kind, re] of Object.entries(SERVICE_KINDS)) {
    if (re.test(service)) return kind;
  }
  return '';
}

/** Libelle FR du mode de livraison, pour les reponses au client. */
export function serviceLabel(service) {
  switch (serviceKind(service)) {
    case 'pickup_point':
      return 'en point relais';
    case 'home':
      return 'a domicile';
    default:
      return '';
  }
}

function humanize(code) {
  return String(code)
    .replace(/_byol$/, '')
    .split('_')
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(' ');
}
