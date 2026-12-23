/**
 * Batterie d'essais de l'interface. `npm run test:ui`
 *
 * Chaque scenario rejoue un geste d'un salarie sur la maquette et verifie ce
 * qui s'affiche, ce qui part chez le client, et ce qui est ecrit sur le disque.
 * Captures d'ecran : SAV_UI_SHOTS=dossier.
 */

import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT, loadPlaywright, launchBrowser, startRelay, startMock, startWhatnotApi, loadBackground, openInbox, openOptions } from './harness.js';

const playwright = await loadPlaywright();
if (!playwright) {
  console.log('Playwright introuvable : essais d\'interface non lances (npm install playwright).');
  process.exit(0);
}

const SHOTS = process.env.SAV_UI_SHOTS || '';
const ONLY = process.argv[2] || '';
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/consignes.json'), 'utf8'));

// Conversations inventees, placees en tete de la maquette.
const CONVS = [
  { name: 'alice_a', messages: [{ author: 'customer', text: 'Bonjour, il manque un article dans mon colis', minutesAgo: 3 }] },
  {
    name: 'bruno_b',
    messages: [
      { author: 'customer', text: 'Bonjour, vous refaites un live quand ?', minutesAgo: 40 },
      { author: 'shop', text: 'Bonjour Bruno, dimanche à 18h !', minutesAgo: 6 },
    ],
  },
  { name: 'chloe_c', unread: true, messages: [{ author: 'customer', text: 'Bonjour, je peux avoir une facture svp ?', minutesAgo: 9 }] },
  { name: 'david_d', messages: [{ author: 'shop', text: 'Bonjour David, il arrive.', minutesAgo: 50 }, { author: 'customer', text: '[photo] maboutique\nmar. 22 déc. • 20:30\nMode', minutesAgo: 12 }] },
  { name: 'emma_e', messages: [{ author: 'customer', text: 'C EST UNE HONTE !!!! Je vais porter plainte', minutesAgo: 15 }] },
  { name: 'farid_f', messages: [{ author: 'customer', text: 'Ma lampe solaire ne s\'allume pas', minutesAgo: 20 }] },
];

const results = [];
let shotIndex = 0;

function check(ok, label, detail = '') {
  results.at(-1).checks.push({ ok: Boolean(ok), label, detail });
  if (!ok) console.log(`    ✗ ${label}${detail ? ` — ${detail}` : ''}`);
}

async function shot(page, name) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  shotIndex += 1;
  await page.screenshot({ path: path.join(SHOTS, `${String(shotIndex).padStart(2, '0')}-${name}.png`) });
}

const paneText = async (page, pane) => (await page.textContent(`.sav-body[data-pane="${pane}"]`)).replace(/\s+/g, ' ').trim();
const visiblePane = (page) => page.$eval('.sav-body:not([hidden])', (el) => el.dataset.pane);
const sent = (page) => page.evaluate(() => window.__sent);
const title = (page) => page.textContent('[data-testid="conversation-title"]').catch(() => '');
const openConv = async (page, name) => {
  await page.evaluate((wanted) => {
    const side = document.getElementById('side');
    side.scrollTop = 0;
    side.dispatchEvent(new Event('scroll'));
    [...document.querySelectorAll('[data-testid="conversation-preview"]')].find((b) => b.querySelector('strong').textContent === wanted).click();
  }, name);
};
const openPanel = async (page) => {
  if (await page.$('.sav-panel.sav-collapsed')) await page.click('.sav-toggle');
};
const DOSSIERS = '.sav-body[data-pane="dossiers"]';
/** Onglets de la liste, sous la forme « Libellé nombre ». */
const tabList = (page) => page.$$eval('.sav-tab', (l) => l.map((b) => `${b.querySelector('.sav-tab-label').textContent} ${b.dataset.count}`));
/** Accueil du volet : le parcours de la journee. */
const waitHome = (page) => page.waitForSelector(`${DOSSIERS} .sav-day`, { timeout: 60000 });
/** Liste des dossiers d'un onglet, en passant par l'accueil s'il est affiche. */
const waitDossiers = async (page, step = 'todo') => {
  await page.waitForSelector(`${DOSSIERS} .sav-day, ${DOSSIERS} .sav-tabs`, { timeout: 60000 });
  if (await page.$(`${DOSSIERS} .sav-day`)) await page.click(`.sav-step[data-step="${step}"] button`);
  await page.waitForSelector(`${DOSSIERS} .sav-tabs`);
};
/** Conversation deja collectee : renvoie sa reference courte, celle des exports. */
async function seedHistory(relay, name, rows) {
  await relay.api('/v1/history', { threadId: `name:${name}`, customerName: name, listKey: `${name} 3 j`, rows: [{ kind: 'date', text: 'lun. 21 déc.' }, ...rows] });
  const looked = await relay.api('/v1/followup/lookup', { rows: [{ name, key: '', age: '' }] });
  return looked.rows[0].ref;
}
const dossier = (name) => `.sav-body[data-pane="dossiers"] .sav-follow li:has(.sav-follow-name:text-is("${name}"))`;

const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });

// ------------------------------------------------------------------ demarrage

scenario('relais arrete : le panneau dit quoi faire', async ({ browser, mock }) => {
  const background = loadBackground({ relayUrl: 'http://127.0.0.1:9', token: 'abc' });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openPanel(page);
  await page.waitForSelector('.sav-card-ko');
  const text = await paneText(page, 'dossiers');
  check(/relais ne répond pas/i.test(text) && /Demarrer-SAV/.test(text), 'explique de lancer le relais', text.slice(0, 120));
  check(await page.$('button:has-text("Réessayer")'), 'bouton Réessayer');
  check((await page.textContent('.sav-status-text')) === 'Relais arrêté', 'état en clair dans l\'en-tête');
  await shot(page, 'relais-arrete');
  await page.click('button:has-text("Ouvrir les options")');
  await page.waitForTimeout(200);
  check(background.opened.length === 1, 'le bouton ouvre les options');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('jeton manquant, puis saisi : le panneau repart sans recharger la page', async ({ browser, mock, relay }) => {
  const background = loadBackground({ relayUrl: relay.url, token: '' });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openPanel(page);
  await page.waitForSelector('.sav-card-ko');
  check(/jeton d'accès/i.test(await paneText(page, 'dossiers')), 'explique où trouver le jeton');
  background.stored.token = 'mauvais';
  await page.click('button:has-text("Réessayer")');
  await page.waitForFunction(() => /refuse le jeton/i.test(document.querySelector('.sav-body[data-pane="dossiers"]').textContent));
  check(true, 'jeton faux : message distinct');
  background.stored.token = relay.token;
  await page.click('button:has-text("Réessayer")');
  await waitDossiers(page);
  check(/^Prêt/.test(await page.textContent('.sav-status-text')), 'état « Prêt » après correction');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('hors messagerie : message clair, pas d\'erreur', async ({ browser, mock, relay }) => {
  const background = loadBackground({ relayUrl: relay.url, token: relay.token });
  const { page, errors } = await openInbox(browser, { mock, background, pathname: '/autre' });
  await openPanel(page);
  await page.waitForFunction(() => /introuvable/i.test(document.querySelector('.sav-body[data-pane="dossiers"]').textContent));
  await page.click('.sav-maintab:has-text("Réponse")');
  await page.click('button:has-text("Analyser la conversation ouverte")');
  await page.waitForFunction(() => /Aucune conversation lisible/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent));
  check(true, 'analyse sans conversation : explication');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

// ------------------------------------------------------------------- parcours

scenario('parcours complet : dossiers, ouvrir, envoyer, suivant', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  const openedBefore = await page.evaluate(() => window.__opened.length);
  await openPanel(page);
  await waitDossiers(page);
  check((await page.evaluate(() => window.__opened.length)) === openedBefore, 'la lecture de la liste n\'ouvre aucune conversation');
  check((await sent(page)).length === 0, 'rien n\'est envoyé');
  const tabs = await tabList(page);
  check(
    /^À traiter \d+$/.test(tabs[0]) && tabs[1] === 'À reprendre 0' && tabs[2] === 'Responsable 0' && tabs[3] === 'Traités 0',
    'quatre onglets avec leurs compteurs',
    tabs.join(' | '),
  );
  // Meme avec des centaines de dossiers, la rangee d'onglets tient dans le volet.
  const fits = await page.evaluate(() => {
    const row = document.querySelector('.sav-tabs');
    const before = [...row.querySelectorAll('.sav-tab-count')].map((c) => c.textContent);
    row.querySelectorAll('.sav-tab-count').forEach((c) => { c.textContent = '1888'; });
    const pane = row.closest('.sav-body');
    const ok = row.scrollWidth <= row.clientWidth && pane.scrollWidth <= pane.clientWidth
      && [...row.querySelectorAll('.sav-tab-label')].every((l) => l.scrollWidth <= l.clientWidth);
    row.querySelectorAll('.sav-tab-count').forEach((c, i) => { c.textContent = before[i]; });
    return ok;
  });
  check(fits, 'les onglets tiennent dans le volet, libellés entiers, quel que soit le nombre de dossiers');
  check(await page.$(dossier('chloe_c')), 'une conversation non lue est dans « À traiter »');
  check(/^\d+$/.test(await page.textContent('.sav-maintab .sav-count')), 'compteur sur l\'onglet Dossiers');
  await shot(page, 'dossiers');

  // Ouvrir un dossier d'un clic.
  const queueBefore = await page.$$eval('.sav-body[data-pane="dossiers"] .sav-follow-name', (l) => l.map((n) => n.textContent));
  await page.click(dossier('chloe_c'));
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea');
  check((await title(page)) === 'chloe_c', 'le clic ouvre la bonne conversation', await title(page));
  check((await page.textContent('.sav-client')) === 'chloe_c', 'le nom du client est affiché avec la réponse');
  check(await page.$('.sav-nav button:has-text("Suivant")'), 'bouton « Suivant »');
  const draft = await page.inputValue('.sav-textarea');
  check(draft.length === 0 || /Chloe|Bonjour|Bonsoir/.test(draft), 'brouillon cohérent', draft.slice(0, 60));
  await shot(page, 'reponse');

  // Texte a trous : envoi impossible.
  await page.fill('.sav-textarea', 'Bonjour, ta facture part le [date ?].');
  check(await page.$eval('.sav-actions .sav-btn-primary', (b) => b.disabled), 'un texte à trous désactive « Envoyer »');
  check(/À compléter/.test(await page.textContent('.sav-gap-note')), 'le trou est nommé');
  await page.fill('.sav-textarea', 'Bjr, vois avec Whatnot');
  check((await page.$$('.sav-lint li')).length >= 2, 'relecture : formules à éviter signalées');
  await page.fill('.sav-textarea', '   ');
  check(await page.$eval('.sav-actions .sav-btn-primary', (b) => b.disabled), 'un texte vide désactive « Envoyer »');

  // « Envoyer et suivant », triple clic compris : un seul envoi, puis le
  // dossier d'apres s'ouvre sans clic de plus.
  check((await page.textContent('.sav-actions .sav-btn-primary')) === 'Envoyer et suivant', 'dans une file, le bouton principal enchaîne');
  await page.fill('.sav-textarea', 'Bonjour Chloé ! Ta facture part demain par mail.');
  await page.evaluate(() => {
    const button = document.querySelector('.sav-actions .sav-btn-primary');
    button.click();
    button.click();
    button.click();
  });
  await page.waitForFunction(() => document.querySelector('[data-testid="conversation-title"]').textContent !== 'chloe_c');
  await page.waitForFunction(() => !/Ouverture de|Analyse en cours/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent));
  check((await sent(page)).length === 1, 'un triple clic n\'envoie qu\'une fois', JSON.stringify(await sent(page)));
  check(/Ta facture part demain/.test((await sent(page))[0] || ''), 'c\'est bien le texte relu qui est parti', JSON.stringify(await sent(page)));
  check((await visiblePane(page)) === 'reponse', '« Envoyer et suivant » ouvre le dossier suivant', await title(page));
  const second = await title(page);
  check(queueBefore.indexOf(second) === queueBefore.indexOf('chloe_c') + 1, 'c\'est le dossier qui suivait dans la liste', `${second} / ${queueBefore.join(',')}`);
  await shot(page, 'suivant');
  await page.waitForTimeout(2200);
  const outcomes = relay.journal().filter((l) => l.type === 'outcome' && /^sent/.test(l.status));
  check(outcomes.length === 1, 'un seul envoi au journal', String(outcomes.length));

  // « Envoyer » seul : on reste sur le dossier, avec la confirmation.
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea, .sav-body[data-pane="reponse"] .sav-mark-row');
  if (await page.$('.sav-body[data-pane="reponse"] .sav-textarea')) {
    await page.fill('.sav-textarea', 'Bonjour, je regarde ça tout de suite et je reviens vers toi.');
    await page.click('.sav-actions button:text-is("Envoyer")');
    await page.waitForSelector('.sav-card-ok');
    check((await sent(page)).length === 2, '« Envoyer » envoie sans changer de dossier', String((await sent(page)).length));
    check((await title(page)) === second, 'la conversation affichée reste la même');
    check(/envoyée/.test(await paneText(page, 'reponse')), 'confirmation d\'envoi');
    await shot(page, 'envoye');
    await page.click('.sav-actions button:has-text("Dossier suivant")');
    await page.waitForFunction((name) => document.querySelector('[data-testid="conversation-title"]').textContent !== name, second);
    check(queueBefore.indexOf(await title(page)) === queueBefore.indexOf(second) + 1, '« Dossier suivant » continue dans l\'ordre de la liste', await title(page));
  }

  // Retour a la liste : le dossier envoye est range dans « Traités ».
  await page.click('.sav-maintab:has-text("Dossiers")');
  await waitHome(page);
  check(true, 'l\'onglet Dossiers ramène à « Ma journée »');
  await page.click(`${DOSSIERS} .sav-foot .sav-link:has-text("Traités")`);
  check(await page.$(dossier('chloe_c')), 'le dossier répondu est dans « Traités »');
  check(!relay.dump().match(/chloe_c|alice_a|bruno_b/i), 'aucun pseudo sur le disque');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('une réponse ne part jamais dans la conversation d\'un autre client', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openConv(page, 'alice_a');
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea', { timeout: 15000 });
  check(/Alice/.test(await page.inputValue('.sav-textarea')), 'brouillon préparé pour Alice');
  // Le salarie change de conversation dans Whatnot, puis clique aussitot « Envoyer ».
  await openConv(page, 'bruno_b');
  await page.waitForFunction(() => document.querySelector('[data-testid="conversation-title"]').textContent === 'bruno_b');
  const button = await page.$('.sav-body[data-pane="reponse"] .sav-actions .sav-btn-primary');
  if (button) await button.click().catch(() => {});
  await page.waitForTimeout(1500);
  check((await sent(page)).length === 0, 'clic immédiat après changement : rien n\'est envoyé', JSON.stringify(await sent(page)));
  await page.waitForTimeout(2500);
  check(!(await page.$('.sav-body[data-pane="reponse"] .sav-textarea')), 'le brouillon d\'Alice a disparu du panneau');
  const wrong = relay.journal().filter((l) => l.type === 'outcome' && l.status === 'sent_by_human');
  check(wrong.length === 0, 'pas de faux « envoyé à la main » au journal', String(wrong.length));
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('relais lent : une analyse en retard ne s\'affiche pas chez un autre client', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openPanel(page);
  await waitDossiers(page);
  background.delays.triage = 2500;
  // L'analyse d'Alice est en cours quand le salarie passe a Bruno.
  await openConv(page, 'alice_a');
  await page.waitForFunction(() => /Analyse en cours/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent), null, { timeout: 15000 });
  await openConv(page, 'bruno_b');
  await page.waitForTimeout(4500);
  check(!(await page.$('.sav-body[data-pane="reponse"] .sav-textarea')), 'le brouillon d\'Alice n\'apparaît pas sur la conversation de Bruno', await paneText(page, 'reponse'));
  check(!/Analyse en cours/.test(await paneText(page, 'reponse')), 'le panneau ne reste pas bloqué sur « Analyse en cours »');
  // Meme chose en ouvrant un dossier pendant qu'une analyse tourne.
  await openConv(page, 'farid_f');
  await page.waitForFunction(() => /Analyse en cours/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent), null, { timeout: 15000 });
  await page.click('.sav-maintab:has-text("Dossiers")');
  await waitDossiers(page);
  await page.click(dossier('chloe_c'));
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea', { timeout: 30000 });
  check((await page.textContent('.sav-client')) === 'chloe_c', 'le dossier ouvert pendant une analyse affiche le bon client', await page.textContent('.sav-client'));
  check((await title(page)) === 'chloe_c', 'et la bonne conversation est ouverte');
  await page.waitForTimeout(3500);
  check((await page.textContent('.sav-client').catch(() => '')) === 'chloe_c', 'il n\'est pas remplacé par l\'analyse en retard');
  check((await sent(page)).length === 0, 'rien n\'a été envoyé');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('conversations sans réponse à proposer', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  // Dernier mot a la boutique.
  await openConv(page, 'bruno_b');
  await page.waitForTimeout(2600);
  await openPanel(page);
  await page.click('.sav-maintab:has-text("Réponse")');
  await page.click('button:has-text("Analyser la conversation ouverte")');
  await page.waitForFunction(() => /le vôtre/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent));
  check(await page.$('.sav-mark-row button:has-text("Traité")'), 'dernier mot à la boutique : on peut classer le dossier');
  // Partage de live.
  await openConv(page, 'david_d');
  await page.waitForFunction(() => /partage de live/i.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent), null, { timeout: 15000 });
  check(!(await page.$('.sav-body[data-pane="reponse"] .sav-textarea')), 'partage de live : aucun brouillon');
  // Client en colere : une personne decide, et la raison se lit sans cliquer.
  await openConv(page, 'emma_e');
  await page.waitForSelector('.sav-badge-escalate', { timeout: 15000 });
  check(await page.$eval('.sav-why', (d) => d.open), 'client en colère : la raison est dépliée');
  await shot(page, 'humain');
  // Classer sans repondre.
  await page.click('.sav-mark-row button:has-text("Responsable")');
  await page.waitForSelector('.sav-card-ok');
  check(/responsable/i.test(await paneText(page, 'reponse')), 'passage au responsable confirmé');
  await page.click('button:has-text("Retour aux dossiers")');
  await waitDossiers(page);
  await page.click('.sav-tab:has-text("Responsable")');
  check(await page.$(dossier('emma_e')), 'le dossier est dans l\'onglet du responsable (N+1)');
  await page.click(`${dossier('emma_e')} .sav-follow-actions button:has-text("À traiter")`);
  await page.waitForSelector('.sav-tab[data-tab="n1"][data-count="0"]');
  check(true, '« À traiter » le renvoie dans la file');
  check((await sent(page)).length === 0, 'rien n\'a été envoyé');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('marquer depuis la liste, onglets, actualisation', async ({ browser, mock, relay }) => {
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openPanel(page);
  await waitDossiers(page);
  const count = async () => Number(await page.getAttribute('.sav-tab[data-tab="todo"]', 'data-count'));
  const before = await count();
  const openedBefore = await page.evaluate(() => window.__opened.length);
  await page.click(`${dossier('chloe_c')} button:has-text("Traité")`);
  await page.waitForFunction((n) => Number(document.querySelector('.sav-tab[data-tab="todo"]').dataset.count) === n - 1, before);
  check((await page.evaluate(() => window.__opened.length)) === openedBefore, '« Traité » dans la liste n\'ouvre pas la conversation');
  await page.click(`${dossier('alice_a')} button:has-text("Responsable")`).catch(() => {});
  await page.click('button:has-text("Actualiser")');
  await page.waitForFunction(() => /Lecture de la liste/.test(document.querySelector('.sav-body[data-pane="dossiers"]').textContent)).catch(() => {});
  await waitDossiers(page);
  await page.click('.sav-tab:has-text("Traités")');
  check(await page.$(dossier('chloe_c')), 'la marque survit à une actualisation');
  check((await page.textContent('.sav-toggle-count')) !== null, 'pastille de compteur présente');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('ma journée : le parcours du jour, puis le rapport au responsable', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  const openedBefore = await page.evaluate(() => window.__opened.length);
  await openPanel(page);
  await waitHome(page);
  const steps = await page.$$eval('.sav-step', (l) => l.map((li) => li.dataset.step));
  check(steps.join(',') === 'historique,todo,resume,rapport', 'quatre étapes dans l\'ordre de la journée', steps.join(','));
  check((await page.$eval('.sav-step-next', (li) => li.dataset.step)) === 'historique', 'la première étape à faire est mise en avant');
  check(/Pas encore fait/.test(await page.textContent('.sav-step[data-step="historique"]')), 'historique jamais collecté : c\'est dit');
  check((await page.evaluate(() => window.__opened.length)) === openedBefore, 'l\'accueil n\'ouvre aucune conversation');
  await shot(page, 'ma-journee');

  // Une etape ouvre sa liste, et on revient a l'accueil d'un clic.
  await page.click('.sav-step[data-step="todo"] button');
  await page.waitForSelector(`${DOSSIERS} .sav-tabs`);
  check(await page.$(dossier('chloe_c')), 'l\'étape 2 ouvre la liste « À traiter »');
  // Un autre dossier de la liste part chez le responsable.
  const other = (await page.$$eval(`${DOSSIERS} .sav-follow-name`, (l) => l.map((n) => n.textContent))).find((name) => name !== 'chloe_c');
  await page.click(`${dossier(other)} button:has-text("Responsable")`);
  await page.waitForSelector('.sav-tab[data-tab="n1"][data-count="1"]');
  await page.click('.sav-home-link');
  await waitHome(page);
  check(/1 dossier attend sa décision/.test(await page.textContent('.sav-step[data-step="rapport"]')), 'le dossier passé au N+1 est compté dans l\'étape du rapport', await page.textContent('.sav-step[data-step="rapport"]'));

  // Une reponse part, puis le rapport.
  await page.click('.sav-step[data-step="todo"] button');
  await page.click(dossier('chloe_c'));
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea');
  await page.fill('.sav-textarea', 'Bonjour Chloé ! Ta facture part demain par mail.');
  await page.click('.sav-actions button:text-is("Envoyer")');
  await page.waitForSelector('.sav-card-ok');
  await page.waitForTimeout(2200);
  await page.click('.sav-maintab:has-text("Dossiers")');
  await waitHome(page);
  await page.waitForFunction(() => /1 réponse envoyée aujourd'hui/.test(document.querySelector('.sav-step[data-step="rapport"]')?.textContent || ''));
  check(true, 'la réponse envoyée est comptée dans la journée');
  await page.click('.sav-step[data-step="rapport"] button');
  await page.waitForSelector('.sav-report');
  const report = await page.inputValue('.sav-report');
  check(report.includes(`À DÉCIDER PAR LE RESPONSABLE (1)\n1. ${other}`), 'le rapport liste le dossier à décider, nommé', report.slice(0, 400));
  check(/RÉPONSES ENVOYÉES \(1\)\n\d\d:\d\d {2}chloe_c/.test(report), 'et la réponse envoyée, avec l\'heure');
  check(/Ta facture part demain/.test(report), 'avec le texte parti');
  check(/Reste à faire : \d+ à traiter/.test(report), 'et ce qui reste à faire');
  await shot(page, 'rapport');
  await page.uncheck('#sav-report-names');
  await page.waitForFunction(() => !/chloe_c/.test(document.querySelector('.sav-report')?.value || 'chloe_c'));
  const anonymous = await page.inputValue('.sav-report');
  check(!anonymous.includes(other) && !/chloe_c/.test(anonymous) && /conversation [0-9a-f]{8}/.test(anonymous), 'sans la case cochée, aucun pseudo dans le rapport');
  check(await page.$('.sav-actions button:has-text("Copier le rapport")'), 'bouton pour copier le rapport');
  check(await page.$('.sav-actions button:has-text("Ouvrir un e-mail")'), 'bouton pour ouvrir un e-mail');
  check(/Adresse du responsable non enregistrée/.test(await paneText(page, 'dossiers')), 'sans adresse du responsable : c\'est dit en clair, pas dans une bulle');
  await page.click('.sav-home-link');
  await waitHome(page);
  check(!(await page.$('.sav-step-done[data-step="rapport"]')), 'afficher le rapport ne coche pas l\'étape');
  check(/Liste des conversations lue à \d\d:\d\d/.test(await paneText(page, 'dossiers')), 'l\'accueil dit à quelle heure la liste a été lue');
  // Le rapport compte comme transmis une fois copié (ou l'e-mail ouvert).
  await page.click('.sav-step[data-step="rapport"] button');
  await page.waitForSelector('.sav-report');
  await page.fill('.sav-report', `${await page.inputValue('.sav-report')}\nNote : inventaire jeudi.`);
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.uncheck('#sav-report-names').catch(() => {});
  await page.waitForTimeout(300);
  check(/inventaire jeudi/.test(await page.inputValue('.sav-report')), 'un ajout à la main n\'est pas perdu sans confirmation');
  await page.click('.sav-actions button:has-text("Copier le rapport")');
  await page.waitForFunction(() => navigator.clipboard.readText().then((text) => /inventaire jeudi/.test(text)).catch(() => false));
  check(true, 'le rapport copié est bien celui qui est affiché');
  await page.click('.sav-home-link');
  await waitHome(page);
  await page.waitForSelector('.sav-step-done[data-step="rapport"]', { timeout: 10000 });
  check(/Rapport copié ou envoyé aujourd'hui/.test(await page.textContent('.sav-step[data-step="rapport"]')), 'une fois copié, l\'étape du rapport est cochée');
  check(relay.journal().some((l) => l.type === 'report' && l.via === 'copy' && l.sent === 1 && l.waiting === 1), 'le rapport est tracé au journal, en chiffres');
  check(!relay.dump().match(/chloe_c|emma_e|alice_a/i) && !relay.dump().includes(other), 'aucun pseudo sur le disque');
  check((await sent(page)).length === 1, 'une seule réponse envoyée');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('à reprendre : réponse prête, colis vérifié chez Whatnot, un clic par dossier', async ({ browser, mock }) => {
  const api = await startWhatnotApi();
  const relay = await startRelay({ env: api.env });
  try {
    const alice = await seedHistory(relay, 'alice_a', [{ kind: 'message', author: 'customer', text: 'Bonjour, il manque un article dans mon colis' }]);
    const farid = await seedHistory(relay, 'farid_f', [{ kind: 'message', author: 'customer', text: 'Ma lampe solaire ne s\'allume pas' }]);
    const content = {
      ...FIXTURE,
      clients_a_reprendre: [
        { priorite: 1, conversation: alice, dernier_message: '21/12', sujet: 'Article manquant', raison: 'Sans réponse depuis 3 jours', verification: 'Vérifier la préparation', reponse: 'Bonjour, désolé pour l\'attente. Ton colis est {etat_suivi}. Je vérifie la préparation et je reviens vers toi.' },
        { priorite: 2, conversation: farid, dernier_message: '20/12', sujet: 'Lampe en panne', raison: 'Sans réponse', reponse: 'Bonjour, désolé ! Peux-tu passer nous voir le [JOUR] ?' },
        { priorite: 3, conversation: 'deadbeef', dernier_message: '01/12', sujet: 'Dossier d\'un autre poste', raison: 'Sans réponse', reponse: 'Bonjour.' },
      ],
      colis_bloques_novembre: [],
    };
    check((await relay.api('/v1/consignes', { content })).loaded, 'fichier de consignes importé');
    check((await relay.api('/v1/link', { customerName: 'alice_a', reference: '1668280000' })).ok, 'commande rattachée à la cliente');

    const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
    const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
    await openPanel(page);
    await waitHome(page);
    check(/2 dossiers avec la réponse déjà écrite, dont 1 urgent/.test(await page.textContent('.sav-step[data-step="resume"]')), 'l\'accueil annonce les dossiers préparés', await page.textContent('.sav-step[data-step="resume"]'));
    await page.click('.sav-step[data-step="resume"] button');
    await page.waitForSelector(`${DOSSIERS} .sav-follow`);
    const tabs = await tabList(page);
    check(tabs[1] === 'À reprendre 2', 'onglet « À reprendre » avec son compteur', tabs.join(' | '));
    check(await page.$(dossier('alice_a')), 'le dossier préparé est dans l\'onglet');
    const aliceRow = await page.textContent(dossier('alice_a'));
    check(/Réponse prête/.test(aliceRow) && /désolé pour l'attente/.test(aliceRow), 'la réponse préparée se lit dans la liste', aliceRow.slice(0, 200));
    check(/Colis\s*En route · Mondial Relay/.test(aliceRow), 'l\'état du colis, lu chez Whatnot, est sur la ligne', aliceRow);
    check(/À compléter : jour/.test(await page.textContent(dossier('farid_f'))), 'une réponse à trous est signalée dès la liste');
    check(/Non retrouvés dans la liste Whatnot \(1\)/.test(await paneText(page, 'dossiers')), 'un dossier introuvable n\'est pas passé sous silence');
    await shot(page, 'a-reprendre');

    // Les dossiers prepares ne sont pas melanges aux nouveaux messages.
    await page.click('.sav-tab:has-text("À traiter")');
    check(!(await page.$(dossier('alice_a'))) && (await page.$(dossier('chloe_c'))), '« À traiter » ne garde que les nouveaux messages');
    await page.click('.sav-tab:has-text("À reprendre")');

    await page.click('.sav-resume-head button');
    await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea');
    check((await title(page)) === 'alice_a', '« Commencer » ouvre le dossier le plus urgent', await title(page));
    const draft = await page.inputValue('.sav-textarea');
    check(/Ton colis est pris en charge par Mondial Relay, en cours d'acheminement\./.test(draft), 'la réponse est complétée avec l\'état réel du colis', draft);
    check(!(await page.$eval('.sav-actions .sav-btn-primary', (b) => b.disabled)), 'elle est prête à partir');
    check(/Colis vérifié à l'instant auprès de Whatnot/.test(await paneText(page, 'reponse')), 'la vérification du colis est indiquée');
    await page.click('.sav-order-tools button');
    await page.waitForSelector('.sav-order-live');
    check(/Suivi relu chez Whatnot à \d\d:\d\d/.test(await page.textContent('.sav-order-live')), 'un clic relit le suivi chez Whatnot', await page.textContent('.sav-order-live'));
    check(/#1668280000/.test(await page.textContent('.sav-order-live')), 'la commande du client est listée');
    await shot(page, 'commandes');

    await page.click('.sav-actions .sav-btn-primary');
    await page.waitForFunction(() => document.querySelector('[data-testid="conversation-title"]').textContent === 'farid_f');
    await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea');
    check((await sent(page)).length === 1 && /Mondial Relay/.test(JSON.stringify(await sent(page))), 'un clic : la réponse part et le dossier suivant s\'ouvre', JSON.stringify(await sent(page)));
    check(/\[jour \?\]/.test(await page.inputValue('.sav-textarea')), 'le dossier suivant arrive avec sa réponse préparée');
    check(await page.$eval('.sav-actions .sav-btn-primary', (b) => b.disabled), 'une réponse à compléter ne peut pas partir');
    check(/non branché|Aucune commande rattachée/.test(await paneText(page, 'reponse')), 'sans commande rattachée, le panneau le dit');
    await page.waitForTimeout(2200);
    const lookups = relay.journal().filter((l) => l.type === 'orders_lookup');
    check(lookups.length === 1 && !JSON.stringify(lookups).includes('alice'), 'la consultation des commandes est tracée sans pseudo');
    check(!relay.dump().match(/alice_a|farid_f/i), 'aucun pseudo sur le disque');
    check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
  } finally {
    await relay.stop();
    await api.stop();
  }
});

scenario('conversation déjà lue où le client a écrit en dernier : à traiter sans attendre la collecte', async ({ browser, mock, relay }) => {
  const DAY = 1440;
  const convs = [
    { name: 'alice_a', messages: [{ author: 'customer', text: 'Bonjour, il manque un article dans mon colis', minutesAgo: 3 * DAY }] },
    { name: 'bruno_b', messages: [{ author: 'customer', text: 'Vous refaites un live quand ?', minutesAgo: 400 }, { author: 'shop', text: 'Bonjour Bruno, dimanche à 18h !', minutesAgo: 300 }] },
    { name: 'chloe_c', unread: true, messages: [{ author: 'customer', text: 'Bonjour, je peux avoir une facture svp ?', minutesAgo: 9 }] },
    { name: 'merci_m', messages: [{ author: 'shop', text: 'C\'est parti ce matin !', minutesAgo: 200 }, { author: 'customer', text: 'Merci beaucoup !', minutesAgo: 100 }] },
    { name: 'vieux_v', messages: [{ author: 'customer', text: 'Bonjour, vous livrez en Belgique ?', minutesAgo: 40 * DAY }] },
  ];
  const names = (page) => page.$$eval(`${DOSSIERS} > ul.sav-follow .sav-follow-name`, (l) => l.map((n) => n.textContent));
  const refresh = async (page) => {
    await page.click('.sav-maintab:has-text("Dossiers")');
    await waitHome(page);
    await page.click(`${DOSSIERS} .sav-foot button:has-text("Actualiser")`);
    await page.waitForFunction(() => !/Lecture de la liste/.test(document.querySelector('.sav-body[data-pane="dossiers"]').textContent));
    await waitHome(page);
    await page.click('.sav-step[data-step="todo"] button');
    await page.waitForSelector(`${DOSSIERS} .sav-tabs`);
  };

  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
  const { page, errors } = await openInbox(browser, { mock, background, convs, only: true });
  await openPanel(page);
  await waitDossiers(page);
  // Rien n'a jamais ete collecte : l'apercu de la liste suffit a savoir qui attend.
  let list = await names(page);
  check(list.includes('alice_a'), 'lue, le client a écrit en dernier : dans « À traiter » dès le premier jour', list.join(','));
  check(/Le client a écrit en dernier/.test(await page.textContent(dossier('alice_a'))), 'et la ligne dit pourquoi');
  check(list.includes('chloe_c'), 'la conversation non lue y est aussi');
  check(!list.includes('bruno_b'), 'dernier mot à la boutique (« Moi : ») : pas à traiter');
  check(!list.includes('merci_m'), 'simple « merci » du client : pas à traiter');
  check(!list.includes('vieux_v'), 'conversation de plus de deux semaines, jamais collectée : pas remontée d\'un coup');
  check((await page.evaluate(() => window.__opened.length)) === 0, 'aucune conversation ouverte pour le savoir');

  // Le client de Bruno reecrit ; quelqu'un lit le message dans Whatnot sans repondre.
  await page.evaluate(() => {
    window.__write('bruno_b', 'customer', 'Super ! Et vous aurez des jeans en taille 40 ?');
    window.__write('alice_a', 'shop', 'Bonjour Alice, on vérifie et on revient vers toi.');
  });
  await refresh(page);
  list = await names(page);
  check(list.includes('bruno_b'), 'le client réécrit, message déjà lu : le dossier revient dans « À traiter »', list.join(','));
  check(!list.includes('alice_a'), 'on a répondu à la main dans Whatnot : le dossier sort de « À traiter »');
  check((await sent(page)).length === 0, 'rien n\'a été envoyé');
  check(!relay.dump().match(/alice_a|bruno_b|merci_m/), 'aucun pseudo sur le disque');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('liste sans « Moi : » : l\'outil ne devine pas, il le dit', async ({ browser, mock, relay }) => {
  const convs = [
    { name: 'alice_a', messages: [{ author: 'customer', text: 'Bonjour, il manque un article dans mon colis', minutesAgo: 200 }] },
    { name: 'bruno_b', messages: [{ author: 'customer', text: 'Un live bientôt ?', minutesAgo: 400 }, { author: 'shop', text: 'Bonjour Bruno, dimanche à 18h !', minutesAgo: 300 }] },
    { name: 'chloe_c', unread: true, messages: [{ author: 'customer', text: 'Bonjour, je peux avoir une facture svp ?', minutesAgo: 9 }] },
  ];
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
  // Une liste qui ne distingue pas vos messages de ceux du client.
  const { page, errors } = await openInbox(browser, { mock, background, convs, only: true, noPrefix: true });
  await openPanel(page);
  await waitDossiers(page);
  const list = await page.$$eval(`${DOSSIERS} > ul.sav-follow .sav-follow-name`, (l) => l.map((n) => n.textContent));
  check(list.join(',') === 'chloe_c', 'sans repère fiable, seules les non lues sont « à traiter »', list.join(','));
  check(/2 autres conversations ne sont pas à jour dans l'historique/.test(await paneText(page, 'dossiers')), 'les autres sont comptées, avec le moyen de les mettre à jour', (await paneText(page, 'dossiers')).slice(-200));
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('changement de conversation au moment de l\'envoi : rien ne part, rien n\'est annoncé envoyé', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openConv(page, 'alice_a');
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea', { timeout: 15000 });
  await page.fill('.sav-textarea', 'Bonjour Alice, nous vérifions ta commande et revenons vers toi.');
  // Clic sur « Envoyer », puis une autre conversation est ouverte avant que
  // le bouton de Whatnot ait eu le temps de partir.
  await page.evaluate(() => {
    document.querySelector('.sav-body[data-pane="reponse"] .sav-actions .sav-btn-primary').click();
    setTimeout(() => {
      [...document.querySelectorAll('[data-testid="conversation-preview"]')].find((b) => b.querySelector('strong').textContent === 'bruno_b').click();
    }, 40);
  });
  await page.waitForFunction(() => /Rien n'a été envoyé/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent), null, { timeout: 15000 });
  check(true, 'le panneau dit que rien n\'est parti');
  await page.waitForTimeout(1500);
  check((await sent(page)).length === 0, 'aucun message envoyé, ni à Alice ni à Bruno', JSON.stringify(await sent(page)));
  check((await page.inputValue('[data-testid="input-message"]').catch(() => '')) === '', 'le texte d\'Alice ne reste pas dans le champ de Bruno');
  check(!relay.journal().some((l) => l.type === 'outcome' && /^sent/.test(l.status)), 'aucun « envoyé » au journal');
  await page.click('button:has-text("Retour aux dossiers")');
  await waitDossiers(page);
  check(await page.$(dossier('alice_a')), 'le dossier d\'Alice est toujours à traiter');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('envoi refusé par la page Whatnot : le panneau le dit, le texte n\'est pas perdu', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openConv(page, 'alice_a');
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea', { timeout: 15000 });
  const text = 'Bonjour Alice, nous vérifions ta commande et revenons vers toi.';
  await page.fill('.sav-textarea', text);
  // La page ne laisse pas partir le message : son champ reste plein.
  await page.evaluate(() => { window.__SAV_TEST_SEND_STUCK = true; });
  await page.click('.sav-actions button:text-is("Envoyer")');
  await page.waitForFunction(() => /L'envoi n'a pas abouti/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent), null, { timeout: 15000 });
  check(!(await page.$('.sav-card-ok')), 'aucune confirmation d\'envoi');
  check((await sent(page)).length === 0, 'rien n\'est parti');
  check((await page.inputValue('[data-testid="input-message"]')) === text, 'le texte est resté dans le champ de Whatnot, prêt à être envoyé à la main');
  check(!relay.journal().some((l) => l.type === 'outcome' && /^sent/.test(l.status)), 'aucun « envoyé » au journal');
  check(relay.journal().some((l) => l.type === 'outcome' && l.status === 'failed'), 'l\'échec est tracé');
  // L'employé envoie lui-même depuis Whatnot, puis le dit au panneau.
  await page.evaluate(() => { window.__SAV_TEST_SEND_STUCK = false; });
  await page.evaluate(() => document.querySelector('[data-testid="input-message"]').closest('section').querySelector('button').click());
  check((await sent(page)).join('|') === text, 'envoyé à la main depuis Whatnot : le message part une seule fois', JSON.stringify(await sent(page)));
  await page.click('button:has-text("Je l\'ai envoyé moi-même")');
  await page.waitForFunction(() => /Dossier classé comme traité/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent));
  await page.click('button:has-text("Retour aux dossiers")');
  await waitDossiers(page);
  check(!(await page.$(dossier('alice_a'))), 'le dossier quitte « À traiter »');
  await page.click('.sav-tab[data-tab="done"]');
  check(await page.$(dossier('alice_a')), 'et se retrouve dans « Traités »');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('extension mise à jour pendant que la page est ouverte : le panneau dit de recharger', async ({ browser, mock, relay }) => {
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openPanel(page);
  await waitHome(page);
  // Chrome coupe l'ancien panneau de l'extension : tout appel leve une exception.
  await page.evaluate(() => {
    window.chrome.runtime.sendMessage = () => {
      throw new Error('Extension context invalidated.');
    };
  });
  await page.click(`${DOSSIERS} .sav-foot button:has-text("Actualiser")`);
  await page.waitForFunction(() => /rechargez cette page/.test(document.querySelector('.sav-body:not([hidden])').textContent), null, { timeout: 15000 });
  check(true, 'message clair au lieu d\'un panneau figé');
  check((await page.textContent('.sav-status-text')) === 'Page à recharger', 'état en clair dans l\'en-tête');
  check(await page.$('button:has-text("Recharger la page")'), 'bouton pour recharger');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('outils : collecte, diagnostic, coupe-circuit', async ({ browser, mock, relay }) => {
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openConv(page, 'bruno_b');
  await openPanel(page);
  await waitDossiers(page);
  await page.click('.sav-icon-btn[aria-label="Outils"]');
  await page.waitForSelector('.sav-tools');
  await shot(page, 'outils');
  await page.click('.sav-tool:has-text("Vérifier la lecture")');
  check(/Messagerie Whatnot reconnue/.test(await paneText(page, 'outils')), 'diagnostic lisible');
  await page.click('.sav-nav button:has-text("Outils")');
  await page.check('.sav-switch input');
  await page.waitForFunction(() => /coupe-circuit actif/.test(document.querySelector('.sav-status-text').textContent));
  check(true, 'coupe-circuit : état visible dans l\'en-tête');
  await page.uncheck('.sav-switch input');
  await page.click('.sav-tool:has-text("Mettre à jour l\'historique")');
  await page.waitForSelector('.sav-body[data-pane="outils"] select');
  await page.click('.sav-body[data-pane="outils"] .sav-btn-primary');
  await page.waitForFunction(() => /Collecte en cours/.test(document.querySelector('.sav-body[data-pane="outils"]').textContent));
  // Pendant la collecte : ni analyse, ni lecture de liste concurrente.
  await page.click('.sav-maintab:has-text("Dossiers")');
  await page.waitForTimeout(400);
  await page.click('.sav-icon-btn[aria-label="Outils"]');
  await page.waitForFunction(() => {
    const li = document.querySelector('.sav-body[data-pane="outils"] .sav-health li');
    return li && parseInt(li.textContent, 10) >= 6;
  }, null, { timeout: 120000 }).catch(() => {});
  const stop = await page.$('.sav-body[data-pane="outils"] button:has-text("Arrêter")');
  check(stop, 'la collecte reste pilotable après un passage par les autres onglets');
  if (stop) await stop.click();
  await page.waitForSelector('.sav-body[data-pane="outils"] button:has-text("Voir les dossiers")', { timeout: 30000 });
  check((await page.evaluate(() => window.__openedUnread.length)) === 0, 'la collecte n\'ouvre aucune conversation non lue');
  await page.click('button:has-text("Voir les dossiers")');
  await waitDossiers(page);
  check((await sent(page)).length === 0, 'rien n\'a été envoyé');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('petit écran et thème sombre : tout reste atteignable', async ({ browser, mock, relay }) => {
  await relay.api('/v1/consignes', { content: FIXTURE });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS, viewport: { width: 1024, height: 560 }, colorScheme: 'dark' });
  await openConv(page, 'farid_f');
  await page.waitForSelector('.sav-body[data-pane="reponse"] .sav-textarea', { timeout: 15000 });
  const box = await page.$eval('.sav-panel', (p) => p.getBoundingClientRect().toJSON());
  check(box.bottom <= 560 && box.top >= 0, 'le panneau tient dans la fenêtre', `${Math.round(box.top)}–${Math.round(box.bottom)}`);
  await page.$eval('.sav-body[data-pane="reponse"]', (pane) => { pane.scrollTop = 0; });
  const button = await page.$eval('.sav-actions .sav-btn-primary', (b) => b.getBoundingClientRect().toJSON());
  check(button.bottom <= box.bottom && button.top >= box.top, '« Envoyer » reste visible sans faire défiler le panneau', `${Math.round(button.top)}–${Math.round(button.bottom)}`);
  const hidden = await page.$eval('.sav-actions .sav-btn-primary', (b) => {
    const r = b.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== b;
  });
  check(!hidden, 'et rien ne le recouvre');
  await shot(page, 'sombre-petit');
  // Deplacement du panneau, puis retour.
  const header = await page.$eval('.sav-header', (el) => el.getBoundingClientRect().toJSON());
  await page.mouse.move(header.x + 80, header.y + 12);
  await page.mouse.down();
  await page.mouse.move(header.x - 300, header.y + 60, { steps: 5 });
  await page.mouse.up();
  const moved = await page.$eval('.sav-panel', (p) => p.getBoundingClientRect().left);
  check(Math.abs(moved - (box.left - 380)) < 30, 'le panneau se déplace par son en-tête', String(Math.round(moved)));
  await page.dblclick('.sav-status-text');
  check(Math.abs((await page.$eval('.sav-panel', (p) => p.getBoundingClientRect().left)) - box.left) < 2, 'double-clic : retour à sa place');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

// ------------------------------------------------------------------- options

scenario('options : état d\'ensemble, import des consignes, exports', async ({ browser, relay }) => {
  // Une conversation deja collectee, pour qu'il y ait de quoi exporter.
  await relay.api('/v1/history', {
    threadId: 'name:gaelle_g',
    customerName: 'gaelle_g',
    listKey: 'gaelle_g 3 j',
    rows: [
      { kind: 'date', text: 'lun. 21 déc.' },
      { kind: 'message', author: 'customer', text: 'Bonjour, mon colis est arrivé abîmé' },
      { kind: 'message', author: 'shop', text: 'Bonjour, pouvez-vous nous envoyer une photo ?' },
    ],
  });
  const background = loadBackground({ relayUrl: relay.url, token: relay.token });
  // Demande venue du panneau (« Exporter ») : la page s'ouvre sur le bon onglet.
  await background.call({ action: 'openOptions', payload: { tab: 'suivi' } });
  const { page, errors } = await openOptions(browser, { background });
  await page.waitForFunction(() => document.querySelector('nav button.on')?.dataset.tab === 'suivi');
  check(true, 'ouverte depuis le panneau, la page arrive sur l\'onglet demandé');
  await page.click('nav button:has-text("Démarrage")');
  await page.waitForSelector('#checklist li');
  const items = await page.$$eval('#checklist li', (l) => l.map((li) => li.textContent.replace(/\s+/g, ' ')));
  check(items.length >= 4 && /Relais/.test(items[0]), 'liste d\'état en tête de page', items.join(' / ').slice(0, 200));
  await shot(page, 'options-accueil');
  await page.click('nav button:has-text("Consignes")');
  await page.setInputFiles('#consignesFile', path.join(ROOT, 'test/fixtures/consignes.json'));
  await page.waitForFunction(() => /importées/.test(document.getElementById('consignesState').textContent));
  check(/14 messages/.test(await page.textContent('#consignesSummary')), 'l\'import part dès le choix du fichier');
  await shot(page, 'options-consignes');
  await page.click('nav button:has-text("Démarrage")');
  await page.waitForFunction(() => /14 messages/.test(document.getElementById('checklist').textContent));
  check(true, 'la liste d\'état reflète l\'import');
  await page.click('nav button:has-text("Suivi")');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#exportConversations')]);
  check(/^sav-conversations-.*\.csv$/.test(download.suggestedFilename()), 'export CSV téléchargé', download.suggestedFilename());
  for (const label of ['Réponses', 'Historique', 'Réglages']) {
    await page.click(`nav button:has-text("${label}")`);
    check((await page.$$eval('main section:not([hidden])', (l) => l.length)) === 1, `onglet « ${label} » : une seule rubrique affichée`);
  }
  await page.waitForFunction(() => /brouillon/.test(document.getElementById('configTable').textContent));
  const settings = (await page.textContent('#configTable')).replace(/\s+/g, ' ');
  check(!/\b(true|false)\b|order_status|\(ms\)/.test(settings) && /Suivi de commande/.test(settings), 'réglages dits en clair, sans code ni « true/false »', settings.slice(0, 200));
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('options : relais arrêté', async ({ browser }) => {
  const background = loadBackground({ relayUrl: 'http://127.0.0.1:9', token: 'abc' });
  const { page, errors } = await openOptions(browser, { background });
  await page.waitForSelector('#checklist li.ko');
  check(/Demarrer-SAV/.test(await page.textContent('#checklist')), 'dit de lancer le relais');
  await shot(page, 'options-relais-arrete');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

// --------------------------------------------------------------------- lancer

const browser = await launchBrowser(playwright);
const mock = await startMock();
let failed = 0;
for (const { name, fn } of scenarios) {
  if (ONLY && !name.includes(ONLY)) continue;
  results.push({ name, checks: [] });
  console.log(`\n• ${name}`);
  const relay = await startRelay();
  const contexts = browser.contexts().length;
  try {
    await fn({ browser, mock, relay });
  } catch (err) {
    check(false, 'le scénario va au bout', err.message.split('\n')[0]);
  }
  for (const context of browser.contexts().slice(contexts)) await context.close();
  await relay.stop();
  const run = results.at(-1).checks;
  const ko = run.filter((c) => !c.ok).length;
  failed += ko;
  console.log(`  ${run.length - ko}/${run.length} vérifications`);
}
await browser.close();
await mock.stop();

const total = results.reduce((sum, r) => sum + r.checks.length, 0);
console.log(`\n${total - failed}/${total} vérifications réussies sur ${results.length} scénario(s).`);
process.exit(failed ? 1 : 0);
