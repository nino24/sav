/**
 * Batterie d'essais de l'interface. `npm run test:ui`
 *
 * Chaque scenario rejoue un geste d'un salarie sur la maquette et verifie ce
 * qui s'affiche, ce qui part chez le client, et ce qui est ecrit sur le disque.
 * Captures d'ecran : SAV_UI_SHOTS=dossier.
 */

import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { ROOT, loadPlaywright, launchBrowser, startRelay, startMock, loadBackground, openInbox, openOptions } from './harness.js';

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
const waitDossiers = (page) => page.waitForSelector('.sav-body[data-pane="dossiers"] .sav-tabs', { timeout: 60000 });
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
  const tabs = await page.$$eval('.sav-tab', (l) => l.map((b) => b.textContent));
  check(/À traiter \(\d+\)/.test(tabs[0]) && /Responsable \(0\)/.test(tabs[1]) && /Traités \(0\)/.test(tabs[2]), 'trois onglets avec leurs compteurs', tabs.join(' | '));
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

  // Envoi, triple clic compris.
  await page.fill('.sav-textarea', 'Bonjour Chloé ! Ta facture part demain par mail.');
  await page.evaluate(() => {
    const button = document.querySelector('.sav-actions .sav-btn-primary');
    button.click();
    button.click();
    button.click();
  });
  await page.waitForSelector('.sav-card-ok');
  check((await sent(page)).length === 1, 'un triple clic n\'envoie qu\'une fois', JSON.stringify(await sent(page)));
  check(/envoyée/.test(await paneText(page, 'reponse')), 'confirmation d\'envoi');
  await shot(page, 'envoye');
  await page.waitForTimeout(2200);
  const outcomes = relay.journal().filter((l) => l.type === 'outcome' && /^sent/.test(l.status));
  check(outcomes.length === 1, 'un seul envoi au journal', String(outcomes.length));

  // Suivant : le dossier d'apres dans la liste, pas un retour au debut.
  const expected = await page.evaluate(() => {
    const names = [...document.querySelectorAll('.sav-body[data-pane="dossiers"] .sav-follow-name')].map((n) => n.textContent);
    return names;
  });
  await page.click('.sav-actions button:has-text("Dossier suivant")');
  await page.waitForFunction(() => document.querySelector('[data-testid="conversation-title"]').textContent !== 'chloe_c');
  await page.waitForFunction(() => !/Ouverture de|Analyse en cours/.test(document.querySelector('.sav-body[data-pane="reponse"]').textContent));
  check((await visiblePane(page)) === 'reponse', '« Dossier suivant » enchaîne sur la conversation suivante', await title(page));
  check(queueBefore.indexOf(await title(page)) === queueBefore.indexOf('chloe_c') + 1, 'c\'est le dossier qui suivait dans la liste', `${await title(page)} / ${expected.length}`);

  // Retour a la liste : le dossier envoye est range dans « Traités ».
  await page.click('.sav-maintab:has-text("Dossiers")');
  await page.click('.sav-tab:has-text("Traités")');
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
  check(await page.$(dossier('emma_e')), 'le dossier est dans l\'onglet Responsable');
  await page.click(`${dossier('emma_e')} .sav-follow-actions button:has-text("À traiter")`);
  await page.waitForFunction(() => /Responsable \(0\)/.test(document.querySelector('.sav-tabs').textContent));
  check(true, '« À traiter » le renvoie dans la file');
  check((await sent(page)).length === 0, 'rien n\'a été envoyé');
  check(errors.length === 0, 'aucune erreur JavaScript', errors.join(' | '));
});

scenario('marquer depuis la liste, onglets, actualisation', async ({ browser, mock, relay }) => {
  const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
  const { page, errors } = await openInbox(browser, { mock, background, convs: CONVS });
  await openPanel(page);
  await waitDossiers(page);
  const count = async () => Number((await page.textContent('.sav-tab')).match(/\((\d+)\)/)[1]);
  const before = await count();
  const openedBefore = await page.evaluate(() => window.__opened.length);
  await page.click(`${dossier('chloe_c')} button:has-text("Traité")`);
  await page.waitForFunction((n) => Number(document.querySelector('.sav-tab').textContent.match(/\((\d+)\)/)[1]) === n - 1, before);
  check((await page.evaluate(() => window.__opened.length)) === openedBefore, '« Traité » dans la liste n\'ouvre pas la conversation');
  await page.click(`${dossier('alice_a')} button:has-text("N+1")`).catch(() => {});
  await page.click('button:has-text("Actualiser")');
  await page.waitForFunction(() => /Lecture de la liste/.test(document.querySelector('.sav-body[data-pane="dossiers"]').textContent)).catch(() => {});
  await waitDossiers(page);
  await page.click('.sav-tab:has-text("Traités")');
  check(await page.$(dossier('chloe_c')), 'la marque survit à une actualisation');
  check((await page.textContent('.sav-toggle-count')) !== null, 'pastille de compteur présente');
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
  await page.click('.sav-tool:has-text("Collecter l\'historique")');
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
  await page.$eval('.sav-actions .sav-btn-primary', (b) => b.scrollIntoView());
  const button = await page.$eval('.sav-actions .sav-btn-primary', (b) => b.getBoundingClientRect().toJSON());
  check(button.bottom <= 560, '« Envoyer » est atteignable en faisant défiler le panneau');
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
  const { page, errors } = await openOptions(browser, { background });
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
