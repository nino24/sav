/**
 * Fabrique le mode d'emploi illustre : docs/MODE-EMPLOI.pdf  (`npm run manuel`)
 *
 * Les captures viennent de la maquette de messagerie des essais d'interface,
 * avec le vrai relais et les vrais scripts de l'extension : elles montrent donc
 * l'outil tel qu'il est. Tous les pseudos et messages sont inventes.
 */

import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, loadPlaywright, launchBrowser, startRelay, startMock, startWhatnotApi, loadBackground, openInbox, openOptions } from './harness.js';

const playwright = await loadPlaywright();
if (!playwright) {
  console.log('Playwright introuvable : le mode d\'emploi ne peut pas etre refait (npm install playwright).');
  process.exit(0);
}

const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const OUT = path.join(ROOT, 'docs', 'MODE-EMPLOI.pdf');
const WORK = mkdtempSync(path.join(tmpdir(), 'sav-manuel-'));
const SCALE = 2;
const DAY = 1440;

// ------------------------------------------------------- donnees inventees

const CONVS = [
  {
    name: 'marc_dupre',
    messages: [
      { author: 'customer', text: 'Bonjour, il manque la bouilloire #312 dans mon colis', minutesAgo: 3 * DAY },
      { author: 'shop', text: 'Bonjour Marc, peux-tu m\'envoyer une photo de la feuille qui était dans le carton ?', minutesAgo: 3 * DAY - 60 },
      { author: 'customer', text: 'Voilà la photo de la feuille. Je fais comment maintenant ?', minutesAgo: 2 * DAY },
    ],
  },
  {
    name: 'lea_martin',
    messages: [
      { author: 'customer', text: 'Bonjour, vous avez retrouvé ma parure ? Je peux passer la chercher cette semaine ?', minutesAgo: 4 * DAY },
    ],
  },
  {
    name: 'julie_r',
    messages: [
      { author: 'customer', text: 'Bonjour, ma commande du 27/11 n\'est toujours pas arrivée', minutesAgo: 9 * DAY },
      { author: 'shop', text: 'Bonjour Julie, ta commande est partie, le suivi va bouger.', minutesAgo: 9 * DAY - 90 },
      { author: 'customer', text: 'Toujours rien, ça fait presque un mois…', minutesAgo: 1 * DAY },
    ],
  },
  { name: 'sofia_b', unread: true, messages: [{ author: 'customer', text: 'Bonjour, je peux avoir une facture svp ?', minutesAgo: 35 }] },
  { name: 'karim_h', messages: [{ author: 'customer', text: 'Bonjour, ma lampe solaire ne s\'allume pas', minutesAgo: 5 * 60 }] },
  { name: 'nadia_t', messages: [{ author: 'customer', text: 'Bonsoir, vous vendez des palettes pour la revente ?', minutesAgo: 6 * DAY }] },
  {
    name: 'thomas_g',
    messages: [
      { author: 'customer', text: 'Bonjour, les puzzles vont repasser en live ?', minutesAgo: 2 * DAY },
      { author: 'shop', text: 'Bonjour Thomas, je n\'ai pas encore la date. Active la cloche pour être prévenu !', minutesAgo: 2 * DAY - 30 },
    ],
  },
  {
    name: 'paul_v',
    messages: [
      { author: 'shop', text: 'Bonjour Paul, ton colis t\'attend au point de retrait.', minutesAgo: 3 * DAY },
      { author: 'customer', text: 'Merci beaucoup !', minutesAgo: 3 * DAY - 20 },
    ],
  },
];

const CASES = {
  marc_dupre: {
    priorite: 1,
    dernier_message: '21/12',
    sujet: 'Bouilloire #312 manquante',
    raison: 'A envoyé la feuille du colis, demande la marche à suivre',
    verification: 'Vérifier la préparation du #312',
    reponse:
      'Bonjour, désolé pour l\'attente, et merci pour la photo de la feuille. La bouilloire #312 est bien notée et tu ne l\'as pas reçue : demande le remboursement à Whatnot avec le motif « article manquant ». Dans l\'appli : Activité > ta commande > « Obtenir de l\'aide pour cet achat ». Toutes nos excuses.',
  },
  lea_martin: {
    priorite: 1,
    dernier_message: '19/12',
    sujet: 'Parure retrouvée, retrait sur place',
    raison: 'Demande à passer cette semaine',
    verification: 'Confirmer un créneau avec l\'équipe',
    reponse: 'Bonjour, oui, ta parure est retrouvée et mise de côté. Tu peux passer le [JOUR] à [HEURE] ?',
  },
  julie_r: {
    priorite: 2,
    dernier_message: '22/12',
    sujet: 'Commande du 27/11 jamais reçue',
    raison: 'Relancée, pas de solution proposée',
    verification: 'Chercher le colis',
    reponse:
      'Bonjour, tu as raison, ça fait trop longtemps et je suis désolé. J\'ai vérifié : ton colis est {etat_suivi}. S\'il n\'a pas bougé d\'ici le 27 décembre, demande le remboursement à Whatnot, c\'est leur date limite pour ta commande.',
  },
  nadia_t: {
    priorite: 3,
    dernier_message: '17/12',
    sujet: 'Veut acheter des palettes',
    raison: 'Demande sans réponse',
    verification: 'Transmettre à l\'équipe B2B',
    reponse: 'Bonsoir, désolé pour la réponse tardive ! Oui, on a des lots pour les revendeurs. Quel type de produits cherches-tu, quelle quantité et quel budget ?',
  },
};

// ---------------------------------------------------------------- captures

const shots = {};

/** Pastilles numerotees posees sur la page : [selecteur, numero, texte contenu ?, dx, dy]. */
async function mark(page, list) {
  await page.evaluate((items) => {
    document.querySelectorAll('.doc-mark').forEach((n) => n.remove());
    for (const [selector, number, text, dx = 0, dy = 0] of items) {
      const el = [...document.querySelectorAll(selector)].find((n) => !text || n.textContent.includes(text));
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const m = document.createElement('div');
      m.className = 'doc-mark';
      m.textContent = number;
      m.style.cssText = `position:fixed;left:${r.left - 12 + dx}px;top:${r.top - 12 + dy}px;width:24px;height:24px;border-radius:50%;background:#e11d48;color:#fff;font:700 14px/24px Inter,sans-serif;text-align:center;z-index:2147483647;box-shadow:0 0 0 2px #fff,0 2px 6px rgba(0,0,0,.35);pointer-events:none`;
      document.body.appendChild(m);
    }
  }, list);
}

async function shoot(page, name, { selector, marks = [], clip } = {}) {
  await mark(page, marks);
  const file = path.join(WORK, `${name}.png`);
  if (selector) {
    // Fond uni derriere le panneau : la capture ne montre que lui.
    await page.evaluate((sel) => {
      const veil = document.createElement('div');
      veil.className = 'doc-veil';
      const z = Number(getComputedStyle(document.querySelector(sel)).zIndex) || 1000;
      veil.style.cssText = `position:fixed;inset:0;background:#eef0f4;z-index:${z - 1}`;
      document.body.appendChild(veil);
    }, selector);
    const box = await page.locator(selector).boundingBox();
    // Un peu de marge autour, pour l'ombre et les pastilles du bord.
    const pad = 14;
    const view = page.viewportSize();
    const x = Math.max(0, box.x - pad);
    const y = Math.max(0, box.y - pad);
    await page.screenshot({ path: file, clip: { x, y, width: Math.min(view.width - x, box.width + 2 * pad), height: Math.min(view.height - y, box.height + 2 * pad) } });
  } else {
    await page.screenshot({ path: file, clip });
  }
  await mark(page, []);
  await page.evaluate(() => document.querySelectorAll('.doc-veil').forEach((n) => n.remove()));
  shots[name] = pathToFileURL(file).href;
}

const pane = (name) => `.sav-body[data-pane="${name}"]`;
const dossier = (name) => `${pane('dossiers')} .sav-follow li:has(.sav-follow-name:text-is("${name}"))`;
const waitTitle = (page, name) => page.waitForFunction((wanted) => document.querySelector('[data-testid="conversation-title"]')?.textContent === wanted, name);
const waitHome = (page) => page.waitForSelector(`${pane('dossiers')} .sav-day`, { timeout: 60000 });
const openStep = async (page, step) => {
  await waitHome(page);
  await page.click(`.sav-step[data-step="${step}"] button`);
  await page.waitForSelector(`${pane('dossiers')} .sav-tabs`);
};

const browser = await launchBrowser(playwright);
const mock = await startMock();
// Un faux API Whatnot (commandes inventees), pour montrer le suivi des colis.
const api = await startWhatnotApi();
const relay = await startRelay({ env: api.env });
const VIEW = { width: 1240, height: 920 };
// Les heures affichees dans le volet et celles du rapport (fuseau du relais) doivent concorder.
const ZONE = 'Europe/Paris';

try {
  // ---- 1er passage : collecte de l'historique, pour obtenir les references
  {
    const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
    const { page, context } = await openInbox(browser, { mock, background, convs: CONVS, only: true, viewport: VIEW, scale: SCALE, timezoneId: ZONE });
    await page.click('.sav-toggle');
    await waitHome(page);
    await page.click('.sav-icon-btn[aria-label="Outils"]');
    await page.click('.sav-tool:has-text("Mettre à jour l\'historique")');
    await page.waitForSelector(`${pane('outils')} select`);
    await shoot(page, 'collecte', { selector: '.sav-panel' });
    await page.click(`${pane('outils')} .sav-btn-primary`);
    await page.waitForSelector(`${pane('outils')} button:has-text("Voir les dossiers")`, { timeout: 120000 });
    const rows = await page.evaluate(() => {
      const side = document.getElementById('side');
      side.scrollTop = 0;
      side.dispatchEvent(new Event('scroll'));
      return window.SAV_ADAPTER.listThreads().map(({ name, key, age }) => ({ name, key, age }));
    });
    const looked = await relay.api('/v1/followup/lookup', { rows });
    const refs = Object.fromEntries(rows.map((row, i) => [row.name, looked.rows[i].ref]));
    for (const name of Object.keys(CASES)) if (!refs[name]) throw new Error(`conversation non collectee : ${name}`);
    const consignes = JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/consignes.json'), 'utf8'));
    consignes.version = new Date().toISOString().slice(0, 10);
    for (const message of consignes.messages) message.texte = message.texte.replace(/\{jour_rappel\}/g, '{date_retour}');
    consignes.clients_a_reprendre = Object.entries(CASES).map(([name, entry]) => ({ ...entry, conversation: refs[name] }));
    consignes.colis_bloques_novembre = [{ conversation: refs.julie_r, commande: '27/11', date_limite_whatnot: '27/12', situation: 'Jamais reçue' }];
    const imported = await relay.api('/v1/consignes', { content: consignes });
    if (!imported.loaded) throw new Error(`consignes refusees : ${JSON.stringify(imported).slice(0, 200)}`);
    // Commandes rattachees une fois pour toutes, comme le ferait un clic dans le panneau.
    for (const [customerName, reference] of [['marc_dupre', '1700000004'], ['julie_r', '1668280000']]) {
      const linked = await relay.api('/v1/link', { customerName, reference });
      if (!linked.ok) throw new Error(`rattachement refuse : ${JSON.stringify(linked).slice(0, 200)}`);
    }
    await context.close();
  }

  // ---- 2e passage : la journee d'un salarie
  {
    const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true, managerEmail: 'responsable@exemple.fr' });
    const { page, context, errors } = await openInbox(browser, { mock, background, convs: CONVS, only: true, viewport: VIEW, scale: SCALE, timezoneId: ZONE });
    await page.click('.sav-toggle');
    await waitHome(page);
    await page.click('.sav-icon-btn[aria-label="Réduire"]');
    await shoot(page, 'pastille', { marks: [['.sav-toggle', '1', '', -8, 4]], clip: { x: 0, y: 0, width: VIEW.width, height: 420 } });
    await page.click('.sav-toggle');
    await waitHome(page);
    await shoot(page, 'ma-journee', {
      selector: '.sav-panel',
      marks: [
        ['.sav-step[data-step="historique"]', '1', '', -6, 8],
        ['.sav-step[data-step="todo"]', '2', '', -6, 8],
        ['.sav-step[data-step="resume"]', '3', '', -6, 8],
        ['.sav-step[data-step="rapport"]', '4', '', -6, 8],
        ['.sav-day-week', '5', '', -6, 8],
      ],
    });

    // Etape 2 : les nouveaux messages.
    await openStep(page, 'todo');
    await shoot(page, 'dossiers', {
      selector: '.sav-panel',
      marks: [
        ['.sav-tab', '1', 'À traiter', 3, 3],
        [`${pane('dossiers')} .sav-follow li`, '2', '', -9, 10],
        [`${pane('dossiers')} .sav-follow li .sav-follow-actions`, '3', '', -14, 2],
        ['.sav-home-link', '4', '', 100, 8],
        [`${pane('dossiers')} .sav-foot .sav-btn`, '5', 'Actualiser', -4, 2],
      ],
    });

    // Une reponse simple, avec « Envoyer » seul : la confirmation.
    await page.click(dossier('karim_h'));
    await waitTitle(page, 'karim_h');
    await page.waitForSelector(`${pane('reponse')} .sav-textarea`);
    await page.fill('.sav-textarea', 'Bonjour Karim, désolé pour ce souci ! Peux-tu m\'envoyer une photo de la lampe et de son numéro ? Je regarde ça tout de suite.');
    await page.click('.sav-actions button:text-is("Envoyer")');
    await page.waitForSelector('.sav-card-ok');
    await page.waitForTimeout(2800);
    await shoot(page, 'envoye', { selector: '.sav-panel' });

    // Etape 3 : les dossiers prepares par Claude.
    await page.click('.sav-maintab:has-text("Dossiers")');
    await openStep(page, 'resume');
    await page.waitForSelector(dossier('marc_dupre'));
    await shoot(page, 'a-reprendre', {
      selector: '.sav-panel',
      marks: [
        ['.sav-tab', '1', 'À reprendre', 6, -8],
        ['.sav-resume-head', '2', '', -9, 8],
        [`${pane('dossiers')} .sav-follow-parcel`, '3', '', -9, 2],
        [`${pane('dossiers')} .sav-follow-reply`, '4', 'Réponse prête', -9, 2],
        [`${pane('dossiers')} .sav-follow-reply`, '5', 'À compléter', -9, 2],
      ],
    });

    // Julie : la reponse completee avec l'etat reel du colis.
    await page.click(dossier('julie_r'));
    await waitTitle(page, 'julie_r');
    await page.waitForSelector(`${pane('reponse')} .sav-textarea`);
    await page.waitForTimeout(400);
    await shoot(page, 'reponse-page', { clip: { x: 0, y: 0, width: VIEW.width, height: VIEW.height } });
    await shoot(page, 'reponse', {
      selector: '.sav-panel',
      marks: [
        ['.sav-nav', '1', '', -9, 4],
        ['.sav-order-block', '2', '', -9, 6],
        ['.sav-check', '3', '', -9, 6],
        ['.sav-textarea', '4', '', -9, 8],
        [`${pane('reponse')} .sav-actions .sav-btn-primary`, '5', '', -9, 4],
        ['.sav-mark-row', '6', '', -9, 14],
      ],
    });
    await page.click('.sav-order-tools button');
    await page.waitForSelector('.sav-order-live');
    await page.locator('.sav-order-block').scrollIntoViewIfNeeded();
    await shoot(page, 'commandes', {
      selector: '.sav-panel',
      marks: [
        ['.sav-order-live', '1', '', -9, 6],
        ['.sav-order-live .sav-link', '2', '', -14, 2],
        ['.sav-order-tools button', '3', '', -9, 4],
      ],
    });
    // Ce dossier-la attend la decision du responsable.
    await page.click('.sav-mark-row button:has-text("Responsable")');
    await page.waitForSelector('.sav-card-ok');

    // Marc : « Envoyer et suivant » enchaine sur le dossier d'apres.
    await page.click('.sav-maintab:has-text("Dossiers")');
    await openStep(page, 'resume');
    await page.click(dossier('marc_dupre'));
    await waitTitle(page, 'marc_dupre');
    await page.waitForSelector(`${pane('reponse')} .sav-textarea`);
    await page.waitForTimeout(400);
    await shoot(page, 'alerte', { selector: '.sav-panel', marks: [['.sav-order-block', '1', '', -9, 6], ['.sav-check', '2', '', -9, 6]] });
    await page.click(`${pane('reponse')} .sav-actions .sav-btn-primary`);
    await waitTitle(page, 'nadia_t');
    await page.waitForSelector(`${pane('reponse')} .sav-textarea`);
    await page.waitForTimeout(2800);

    // Lea : une reponse a completer.
    await page.click('.sav-maintab:has-text("Dossiers")');
    await openStep(page, 'resume');
    await page.click(dossier('lea_martin'));
    await waitTitle(page, 'lea_martin');
    await page.waitForSelector(`${pane('reponse')} .sav-textarea`);
    await page.waitForTimeout(400);
    await shoot(page, 'a-completer', {
      selector: '.sav-panel',
      marks: [
        ['.sav-textarea', '1', '', -9, 8],
        ['.sav-gap-note', '2', '', -9, 4],
        [`${pane('reponse')} .sav-actions .sav-btn-primary`, '3', '', -9, 4],
      ],
    });

    // Etape 4 : le rapport au responsable.
    await page.click('.sav-maintab:has-text("Dossiers")');
    await waitHome(page);
    await page.waitForFunction(() => /2 réponses envoyées aujourd'hui/.test(document.querySelector('.sav-step[data-step="rapport"]')?.textContent || ''));
    await shoot(page, 'ma-journee-fin', { selector: '.sav-panel' });
    await page.click('.sav-step[data-step="rapport"] button');
    await page.waitForSelector('.sav-report');
    await shoot(page, 'rapport', {
      selector: '.sav-panel',
      marks: [
        ['.sav-report', '1', '', -9, 8],
        ['#sav-report-names', '2', '', -14, -2],
        [`${pane('dossiers')} .sav-actions button`, '3', 'Copier', -9, 4],
        [`${pane('dossiers')} .sav-actions button`, '4', 'Ouvrir un e-mail', -9, 4],
      ],
    });
    shots.rapportTexte = await page.inputValue('.sav-report');

    await page.click('.sav-icon-btn[aria-label="Outils"]');
    await page.waitForSelector('.sav-tools');
    await shoot(page, 'outils', {
      selector: '.sav-panel',
      marks: [
        ['.sav-tool', '1', 'Mettre à jour', -9, 8],
        ['.sav-tool', '2', 'Options', -9, 8],
        ['.sav-tool', '3', 'Vérifier', -9, 8],
        ['.sav-switch', '4', '', -9, 8],
      ],
    });
    if (errors.length) throw new Error(`erreurs JavaScript : ${errors.join(' | ')}`);
    await context.close();
  }

  // ---- relais arrete
  {
    const background = loadBackground({ relayUrl: 'http://127.0.0.1:9', token: 'abc' });
    const { page, context } = await openInbox(browser, { mock, background, convs: CONVS, only: true, viewport: VIEW, scale: SCALE, timezoneId: ZONE });
    await page.click('.sav-toggle');
    await page.waitForSelector('.sav-card-ko');
    await shoot(page, 'relais-arrete', { selector: '.sav-panel' });
    await context.close();
  }

  // ---- page d'options
  {
    const background = loadBackground({ relayUrl: relay.url, token: relay.token });
    const { page, context } = await openOptions(browser, { background, viewport: { width: 1040, height: 760 }, scale: SCALE });
    await page.waitForSelector('#checklist li.ok');
    await page.waitForTimeout(500);
    await shoot(page, 'options-demarrage', { marks: [['#checklist li', '1', 'Commandes Whatnot', -4, 6]], clip: { x: 0, y: 0, width: 1040, height: 640 } });
    await page.click('nav button:has-text("Consignes")');
    await page.waitForFunction(() => /messages/.test(document.getElementById('consignesSummary').textContent));
    await shoot(page, 'options-consignes', { marks: [['.filepick .btn', '1', '', 0, 2]], clip: { x: 0, y: 0, width: 1040, height: 405 } });
    await page.click('nav button:has-text("Suivi")');
    await page.waitForFunction(() => /conversation/.test(document.getElementById('followSummary').textContent));
    await page.locator('#exportConversations').scrollIntoViewIfNeeded();
    const box = await page.locator('#exportConversations').boundingBox();
    await shoot(page, 'options-export', { marks: [['#exportConversations', '1', '', 0, 2]], clip: { x: 0, y: Math.max(0, box.y - 60), width: 1040, height: 190 } });
    await context.close();
  }

  // ------------------------------------------------------------------- PDF

  const img = (name, cls = '') => `<img class="${cls}" src="${shots[name]}" alt="">`;
  const escapeHtml = (text) => String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const legend = (items) => `<ol class="legend">${items.map((t) => `<li>${t}</li>`).join('')}</ol>`;

  const html = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Assistant SAV Whatnot — mode d'emploi</title>
<style>
  @page { size: A4; margin: 15mm 15mm 16mm; }
  * { box-sizing: border-box; }
  body { font: 10.5pt/1.5 Inter, 'Segoe UI', Arial, sans-serif; color: #16181d; margin: 0; }
  h1 { font-size: 24pt; line-height: 1.15; margin: 0 0 2mm; letter-spacing: -0.01em; }
  .sub { color: #5b6172; margin: 0 0 6mm; }
  h2 { font-size: 15pt; margin: 0 0 3mm; padding-top: 1mm; display: flex; align-items: center; gap: 3mm; }
  h2 .n { flex: none; width: 8mm; height: 8mm; border-radius: 50%; background: #16181d; color: #fff; font-size: 11pt; display: grid; place-items: center; }
  h3 { font-size: 11pt; margin: 4mm 0 1mm; }
  p { margin: 0 0 2.5mm; }
  section { break-inside: avoid; margin-bottom: 5.5mm; }
  section.page { break-before: page; }
  .brief { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; margin: 0 0 5mm; }
  .brief div { background: #f3f4f7; border-radius: 3mm; padding: 3.5mm; }
  .brief b { display: block; font-size: 11pt; margin-bottom: 1mm; }
  .brief span { color: #3d4250; font-size: 9.5pt; line-height: 1.4; display: block; }
  .rule { border-left: 1.2mm solid #15803d; background: #ecfdf3; padding: 3mm 4mm; border-radius: 0 2mm 2mm 0; margin: 0 0 6mm; }
  .warn { border-left: 1.2mm solid #d97706; background: #fff7e6; padding: 3mm 4mm; border-radius: 0 2mm 2mm 0; margin: 3mm 0; }
  .cols { display: grid; grid-template-columns: 78mm 1fr; gap: 7mm; align-items: start; }
  .cols.narrow { grid-template-columns: 66mm 1fr; }
  img { display: block; max-width: 100%; border-radius: 3mm; }
  img.frame { border: 0.3mm solid #d8dbe2; }
  img.wide { width: 100%; border: 0.3mm solid #d8dbe2; margin: 2mm 0 3mm; }
  img.mid { width: 84%; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 4mm; align-items: start; }
  .cols.tight { grid-template-columns: 54mm 1fr; }
  .after { margin-top: 3mm; }
  .after .rule { margin-bottom: 0; }
  ol.legend { list-style: none; margin: 0; padding: 0; counter-reset: l; }
  ol.legend li { counter-increment: l; position: relative; padding-left: 9mm; margin-bottom: 2.4mm; }
  ol.legend li::before { content: counter(l); position: absolute; left: 0; top: 0.2mm; width: 6mm; height: 6mm; border-radius: 50%; background: #e11d48; color: #fff; font-weight: 700; font-size: 9pt; display: grid; place-items: center; }
  ol.steps { margin: 0 0 3mm; padding-left: 5.5mm; }
  ol.steps li { margin-bottom: 1.5mm; }
  ul { margin: 0 0 3mm; padding-left: 5mm; }
  ul li { margin-bottom: 1mm; }
  table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
  th, td { text-align: left; vertical-align: top; padding: 2mm 2.5mm; border-bottom: 0.25mm solid #dfe2e8; }
  th { background: #f3f4f7; font-size: 8.5pt; text-transform: uppercase; letter-spacing: 0.04em; color: #5b6172; }
  .pill { display: inline-block; padding: 0 2mm; border-radius: 5mm; font-size: 8.5pt; font-weight: 700; }
  .p1 { background: #fee2e2; color: #991b1b; } .p2 { background: #fef3c7; color: #92400e; } .p3 { background: #e0e7ff; color: #3730a3; }
  .foot { color: #5b6172; font-size: 8.5pt; margin-top: 6mm; border-top: 0.25mm solid #dfe2e8; padding-top: 2mm; }
  pre.report { font: 7.3pt/1.38 'DejaVu Sans Mono', Consolas, monospace; background: #f7f8fa; border: 0.25mm solid #dfe2e8; border-radius: 2mm; padding: 3mm 4mm; margin: 0 0 3mm; white-space: pre-wrap; }
  b.k { background: #f3f4f7; border: 0.25mm solid #d8dbe2; border-radius: 1.2mm; padding: 0 1.4mm; font-weight: 600; white-space: nowrap; }
</style></head><body>

<section>
  <h1>Assistant SAV Whatnot</h1>
  <p class="sub">Mode d'emploi · version ${VERSION}</p>

  <div class="brief">
    <div><b>1. Historique</b><span>Mettre l'historique à jour : le suivi part de la réalité du jour.</span></div>
    <div><b>2. Nouveaux messages</b><span>Répondre à ce qui est arrivé, dossier après dossier.</span></div>
    <div><b>3. Dossiers à reprendre</b><span>Réponse déjà écrite, colis vérifié : relire, « Envoyer et suivant ».</span></div>
    <div><b>4. Rapport</b><span>Envoyer au responsable ce qui a été fait et ce qu'il doit décider.</span></div>
  </div>

  <div class="rule"><b>Rien ne part sans votre clic.</b> L'outil prépare, vérifie le colis et range les dossiers ; c'est toujours vous qui relisez et qui cliquez « Envoyer ». Il n'envoie aucun e-mail et ne modifie rien chez Whatnot.</div>

  <h2><span class="n">1</span>Démarrer</h2>
  <ol class="steps">
    <li>Sur le poste, double-cliquez <b class="k">Demarrer-SAV</b>. Une fenêtre noire s'ouvre : <b>laissez-la ouverte</b> toute la journée (vous pouvez la réduire).</li>
    <li>Dans Chrome, ouvrez la <b>messagerie Whatnot</b> du tableau de bord vendeur.</li>
    <li>Cliquez la pastille <b class="k">SAV</b> en haut à droite de la page (repère 1). Le chiffre rouge indique le nombre de dossiers à traiter.</li>
  </ol>
  ${img('pastille', 'wide')}
  <p>Le panneau s'ouvre sur <b>« Ma journée »</b>. Il se referme avec le bouton <b class="k">–</b> et se déplace en le glissant par sa barre du haut, s'il cache un message.</p>
  <h3>Les règles à garder en tête</h3>
  <ul>
    <li><b>Toujours relire</b> le message et l'encadré « Avant d'envoyer ». L'outil propose, vous décidez.</li>
    <li><b>Ne jamais promettre</b> une date qui n'est pas dans le suivi du colis.</li>
    <li><b>Dans le doute, « Responsable (N+1) »</b> plutôt qu'une réponse approximative.</li>
    <li><b>Ne jamais coller une clé ou un mot de passe</b> dans un message, un e-mail ou une conversation.</li>
    <li>L'outil <b>n'ouvre aucune conversation tout seul</b> : vos messages non lus restent non lus tant que vous ne cliquez pas.</li>
  </ul>
</section>

<section class="page">
  <h2><span class="n">2</span>« Ma journée » : le parcours, dans l'ordre</h2>
  <p>Suivez les étapes de haut en bas. La prochaine à faire est en couleur, avec son bouton ; celles qui sont faites sont cochées. Tant que les quatre ne sont pas cochées, il reste quelque chose à faire.</p>
  <div class="cols tight">
    ${img('ma-journee')}
    <div>
      ${legend([
        '<b>Mettre l\'historique à jour.</b> L\'outil relit les conversations déjà lues (jamais les non lues) : c\'est ce qui lui permet de savoir qui attend, et depuis quand. Une fois par jour, en arrivant. Ne touchez pas à la messagerie pendant la collecte.',
        '<b>Répondre aux nouveaux messages.</b> Ouvre la liste « À traiter » (partie 3).',
        '<b>Reprendre les dossiers préparés.</b> Les cas relevés par Claude dans votre historique, avec la réponse déjà écrite (partie 5).',
        '<b>Envoyer le rapport au responsable.</b> Ce qui a été fait aujourd\'hui et ce qu\'il doit décider (partie 8).',
        '<b>Une fois par semaine</b> : faire analyser l\'historique par Claude, pour renouveler les dossiers à reprendre (partie 9).',
      ])}
    </div>
  </div>
  <p class="after">En bas du volet : « Chez le responsable » et « Traités » ouvrent ces deux listes ; <b class="k">Actualiser</b> relit la liste des conversations, qui se relit aussi d'elle-même au bout d'un quart d'heure.</p>
</section>

<section>
  <h2><span class="n">3</span>Les nouveaux messages (« À traiter »)</h2>
  <div class="cols tight">
    ${img('dossiers')}
    <div>
      ${legend([
        '<b>Quatre onglets.</b> « À traiter » : les messages qui attendent une réponse. « À reprendre » : les dossiers préparés par Claude. « Responsable » : ce qui attend la décision du responsable (N+1). « Traités » : ce qui est fait.',
        '<b>Un dossier.</b> Le nom du client, depuis combien de temps il attend, son dernier message. <b>Cliquez dessus pour l\'ouvrir.</b>',
        '<b>Classer sans ouvrir.</b> « Traité » range le dossier, « Responsable » le passe au responsable (N+1).',
        '<b>← Ma journée</b> revient au parcours du jour.',
        '<b>Actualiser</b> relit la liste des conversations (nouveaux messages).',
      ])}
    </div>
  </div>
  <div class="after">
    <p><b>Les couleurs.</b> <span class="pill p1">P1</span> urgent · <span class="pill p2">P2</span> important · <span class="pill p3">P3</span> peut attendre. Un délai <b style="color:#b91c1c">en rouge</b> : le client attend depuis plus d'une semaine. « Non lue » : conversation que personne n'a encore ouverte.</p>
    <div class="rule"><b>Pour ne rien louper.</b> « À traiter » contient les conversations non lues, <b>et aussi celles déjà lues où le client a écrit en dernier</b> : un message ouvert dans Whatnot puis laissé sans réponse y reste, avec la mention « Le client a écrit en dernier ». Un simple « merci » n'y figure pas.</div>
  </div>
</section>

<section class="page">
  <h2><span class="n">4</span>Répondre à un client</h2>
  <p>Un clic sur un dossier ouvre la conversation dans Whatnot et affiche la réponse dans le panneau, onglet « Réponse ».</p>
  ${img('reponse-page', 'wide mid')}
  <div class="cols tight">
    ${img('reponse')}
    ${legend([
      '<b>Navigation.</b> « ← Liste » revient à la liste, « Suivant → » passe au dossier d\'après sans répondre.',
      '<b>La commande et son colis</b>, relus chez Whatnot à l\'ouverture du dossier.',
      '<b>Avant d\'envoyer.</b> Ce que vous devez vérifier pour ce client, et les alertes sur le colis. À lire à chaque fois.',
      '<b>Le message.</b> Relisez-le et corrigez-le librement : c\'est ce texte, tel qu\'il est affiché, qui partira. Ici, l\'état du colis a été reporté tout seul dans la phrase.',
      '<b>Envoyer et suivant</b> envoie le message puis ouvre le dossier d\'après. « Envoyer » envoie et reste sur ce dossier : le panneau confirme l\'envoi et propose « Dossier suivant ». « Copier » si vous préférez coller vous-même. Ces boutons restent visibles en bas du panneau, même sur un petit écran.',
      '<b>Rien à envoyer ?</b> Classez le dossier : « Traité », ou « Responsable (N+1) » si la décision ne vous revient pas.',
    ])}
  </div>
  <p>Un dossier répondu est rangé dans « Traités ». Si le client réécrit plus tard, il revient tout seul dans « À traiter » à la prochaine actualisation.</p>
</section>

<section class="page">
  <h2><span class="n">5</span>Les dossiers à reprendre</h2>
  <p>Ce sont les clients que l'analyse de votre historique a repérés : restés sans réponse, relancés, mal renseignés. Pour chacun, la réponse est déjà écrite. Il reste à relire et à cliquer.</p>
  <div class="cols">
    ${img('a-reprendre')}
    <div>
      ${legend([
        '<b>L\'onglet « À reprendre »</b>, avec le nombre de dossiers. Les plus urgents sont en haut.',
        '<b>Commencer</b> ouvre le premier dossier. Ensuite, « Envoyer et suivant » enchaîne : un clic par dossier.',
        '<b>Le colis</b>, lu chez Whatnot : en route, livré, pas encore parti… Affiché quand la commande du client est connue (partie 6).',
        '<b>Réponse prête</b> : rien à compléter, il suffit de relire.',
        '<b>À compléter</b> : il manque une information (un jour, une heure…) que vous seul connaissez (partie 7).',
      ])}
      <div class="warn">Un dossier a pu bouger depuis l'analyse : si le client a déjà reçu une réponse, ou si le colis est arrivé entre-temps, le panneau le signale à l'ouverture. Rien n'est envoyé en masse.</div>
    </div>
  </div>
</section>

<section class="page">
  <h2><span class="n">6</span>La commande et le suivi, en un clic</h2>
  <div class="cols tight">
    ${img('commandes')}
    <div>
      ${legend([
        '<b>Les commandes du client</b>, avec l\'état de chaque colis relu à l\'instant chez Whatnot (l\'heure de lecture est indiquée).',
        '<b>Copier le suivi</b> copie le numéro, pour le coller dans la réponse.',
        '<b>Actualiser le suivi</b> relit Whatnot une nouvelle fois.',
      ])}
      <h3>Quand le colis contredit la réponse préparée</h3>
      <p>Si Whatnot indique le colis <b>livré</b>, la commande <b>annulée</b>, un colis <b>en attente au point de retrait</b> ou une <b>date de dépôt dépassée</b>, une alerte s'affiche dans « Avant d'envoyer ». Adaptez alors la réponse avant de l'envoyer.</p>
      <h3>« Aucune commande rattachée »</h3>
      <p>Whatnot ne dit pas toujours à l'outil quel client a passé quelle commande. Quand le panneau ne trouve pas la commande, saisissez son numéro dans la case prévue et validez : <b>c'est à faire une seule fois par client</b>, l'outil s'en souvient.</p>
      <div class="warn">« Colis non vérifié : le suivi Whatnot n'est pas branché sur ce poste » : la clé Whatnot n'est pas installée. Voir la partie 11.</div>
    </div>
  </div>
</section>

<section>
  <h2><span class="n">7</span>Quand il manque une information</h2>
  <div class="cols tight">
    ${img('a-completer')}
    <div>
      ${legend([
        '<b>Un élément entre crochets</b>, comme <b>[jour ?]</b>, est une information que l\'outil ne connaît pas. Remplacez tout l\'élément, crochets inclus, par la vraie valeur : <b>[jour ?]</b> devient par exemple <b>mardi</b>.',
        '<b>La liste de ce qui reste à compléter</b> s\'affiche sous le message.',
        '<b>L\'envoi reste grisé</b> tant qu\'il reste un crochet ou que le message est vide. Impossible d\'envoyer un texte à trous par erreur.',
      ])}
      <div class="warn">Si vous changez de conversation dans Whatnot avant d'envoyer, ou au moment même de l'envoi, <b>rien ne part</b> et le panneau le dit : une réponse ne peut pas partir chez un autre client. Rouvrez le dossier pour répondre.</div>
    </div>
  </div>
</section>

<section class="page">
  <h2><span class="n">8</span>Le rapport au responsable (N+1)</h2>
  <p>En fin de journée, dernière étape de « Ma journée ». Le rapport est rédigé tout seul à partir de ce qui a été fait : il reste à l'envoyer.</p>
  <div class="cols tight">
    ${img('rapport')}
    <div>
      ${legend([
        '<b>Le rapport.</b> En bref, puis les dossiers à décider, puis les réponses envoyées. Vous pouvez le corriger ou ajouter un mot avant de l\'envoyer.',
        '<b>Nommer les clients par leur pseudo.</b> Décochez pour un rapport sans aucun pseudo : dossiers désignés par leur référence, sans l\'état des colis.',
        '<b>Copier le rapport</b>, pour le coller dans un e-mail ou une messagerie.',
        '<b>Ouvrir un e-mail</b> prépare le message, adressé au responsable. <b>C\'est vous qui l\'envoyez</b> : l\'outil n\'envoie aucun e-mail.',
      ])}
      <p>L'étape 4 de « Ma journée » se coche quand le rapport est <b>copié</b> ou l'e-mail <b>ouvert</b>. L'adresse du responsable s'enregistre une fois pour toutes, dans les options (onglet « Démarrage »).</p>
    </div>
  </div>
  <h3>Ce que le responsable reçoit</h3>
  <pre class="report">${escapeHtml(shots.rapportTexte.replace(/\nAUTRES MOUVEMENTS\n(- .*\n)+/, '').trim())}</pre>
  <p>Pour chaque dossier à décider, <b>la réponse proposée</b> est jointe : le responsable répond « d'accord » ou corrige, et vous envoyez la réponse validée depuis l'onglet « Responsable ».</p>
</section>

<section class="page">
  <h2><span class="n">9</span>Chaque semaine : faire analyser l'historique par Claude</h2>
  <p>C'est ce qui alimente l'onglet « À reprendre ». Quatre gestes, dix minutes :</p>
  <ol class="steps">
    <li><b>Mettre à jour l'historique</b> dans le panneau (étape 1 de « Ma journée »).</li>
    <li><b>Exporter</b> : options de l'extension, onglet « Suivi et export », bouton « Exporter les conversations (CSV) ». Le fichier ne contient ni pseudo, ni nom, ni e-mail, ni adresse.</li>
    <li><b>Donner ce fichier à Claude</b>, dans la discussion prévue pour cela. Claude relève les clients sans réponse, les relances, les cas mal traités, et écrit une réponse pour chacun. Il rend un fichier <b>sav-messages.json</b>.</li>
    <li><b>Importer</b> ce fichier : options, onglet « Consignes ». Les nouveaux dossiers apparaissent dans « À reprendre ».</li>
  </ol>
  <div class="pair">${img('options-export', 'wide')}${img('options-consignes', 'wide')}</div>
  <p>L'import remplace l'ancien fichier. Les dossiers déjà classés « Traité » ou passés au responsable le restent.</p>
  <div class="warn"><b>Pourquoi le colis n'est pas vérifié par Claude lui-même ?</b> Le fichier exporté ne contient volontairement ni pseudo ni numéro de commande : Claude ne peut donc pas savoir de quel colis il s'agit. C'est le panneau, sur votre poste, qui fait le lien et relit le suivi chez Whatnot au moment où vous ouvrez le dossier (partie 6).</div>
</section>

<section>
  <h2><span class="n">10</span>Les outils (bouton ⋯)</h2>
  <div class="cols tight">
    ${img('outils')}
    ${legend([
      '<b>Mettre à jour l\'historique.</b> Relit les conversations déjà lues, sans rien envoyer et sans toucher aux non lues. C\'est l\'étape 1 de « Ma journée ».',
      '<b>Options et consignes.</b> Ouvre la page de réglages : état de l\'installation, import des consignes, exports, e-mail du responsable.',
      '<b>Vérifier la lecture de la page.</b> À utiliser si le panneau ne lit plus les conversations.',
      '<b>Coupe-circuit.</b> Bloque tout envoi automatique. Avec vos consignes, tout est déjà proposé en brouillon.',
    ])}
  </div>
</section>

<section class="page">
  <h2><span class="n">11</span>Brancher le suivi des colis (clé Whatnot)</h2>
  <p>À faire <b>une seule fois par poste</b>, par le titulaire du compte Whatnot. Sans cette clé, l'outil fonctionne, mais sans état de colis ni numéro de suivi.</p>
  <ol class="steps">
    <li>Sur le site développeur de Whatnot, onglet <b>« Personal access tokens »</b>, cliquez <b class="k">Generate new token</b>.</li>
    <li>Donnez-lui un nom (par exemple « SAV extension ») et ne cochez <b>que des droits de lecture</b> (« read ») : commandes et expéditions. Aucun droit d'écriture (« write »).</li>
    <li>Copiez la clé : Whatnot ne l'affiche qu'une fois.</li>
    <li>Dans le dossier de l'outil, double-cliquez <b class="k">Configurer-cle-Whatnot</b>, collez la clé (clic droit) et validez. Elle ne s'affiche pas : c'est normal. Le programme l'essaie et dit si tout est bon.</li>
    <li>Fermez la fenêtre noire du relais et relancez <b class="k">Demarrer-SAV</b>.</li>
  </ol>
  <div class="warn"><b>Un autre logiciel utilise déjà l'API Whatnot ?</b> Créez bien une <b>nouvelle</b> clé : les clés fonctionnent côte à côte. Ne cliquez jamais <b>« Regenerate »</b> ni « Delete » sur la clé existante : elle serait remplacée et l'autre logiciel s'arrêterait aussitôt.</div>
  <p>Vérification : dans les options, onglet « Démarrage », la ligne « Commandes Whatnot » (repère 1) doit être verte.</p>
  ${img('options-demarrage', 'wide')}
  <p>✓ vert : en place. <b>!</b> orange : à faire, la ligne dit comment. ✕ rouge : bloquant (relais arrêté ou jeton manquant). La clé est rangée dans les réglages de votre session Windows, pas dans le dossier de l'outil : elle n'est jamais envoyée ailleurs que chez Whatnot, et ne sert qu'à lire.</p>
</section>

<section class="page">
  <h2><span class="n">12</span>Si ça ne marche pas</h2>
  <div class="cols tight">
    ${img('relais-arrete')}
    <div>
      <p>Quand quelque chose bloque, <b>le panneau dit quoi faire</b>, comme sur cet exemple. Suivez les étapes indiquées, puis cliquez <b class="k">Réessayer</b>.</p>
      <p>Les messages que vous pouvez rencontrer, et la marche à suivre :</p>
    </div>
  </div>
  <div class="after">
      <table>
        <tr><th style="width:38%">Ce que vous voyez</th><th>Ce qu'il faut faire</th></tr>
        <tr><td>« Le relais ne répond pas »</td><td>Relancez <b>Demarrer-SAV</b> et laissez la fenêtre noire ouverte.</td></tr>
        <tr><td>« Il manque le jeton » ou « Le relais refuse le jeton »</td><td>Copiez le jeton affiché dans la fenêtre noire, collez-le dans les options (onglet Démarrage), « Enregistrer ».</td></tr>
        <tr><td>« Liste des conversations introuvable »</td><td>Vous n'êtes pas sur la messagerie Whatnot : ouvrez-la.</td></tr>
        <tr><td>« Rien n'a été envoyé : la conversation affichée… »</td><td>Vous avez changé de conversation. Rouvrez le dossier depuis l'onglet « Dossiers ».</td></tr>
        <tr><td>« L'envoi n'a pas abouti »</td><td>Regardez la conversation dans Whatnot. Si le message y est, cliquez « Je l'ai envoyé moi-même » ; sinon envoyez-le depuis le champ de Whatnot, où le texte a été laissé.</td></tr>
        <tr><td>« L'extension a été mise à jour : rechargez cette page »</td><td>Cliquez « Recharger la page » (ou touche F5). C'est normal après une mise à jour.</td></tr>
        <tr><td>« Colis non vérifié »</td><td>La clé Whatnot n'est pas installée ou a expiré : refaites la partie 11.</td></tr>
        <tr><td>La pastille « SAV » n'apparaît pas</td><td>Rechargez la page (F5). Sinon, vérifiez que l'extension est activée dans chrome://extensions.</td></tr>
      </table>
  </div>
</section>

<section>
  <h2><span class="n">13</span>Mettre à jour l'outil</h2>
  <ol class="steps">
    <li>Fermez la fenêtre noire du relais.</li>
    <li>Décompressez le nouveau fichier ZIP <b>par-dessus le dossier actuel</b>, en acceptant de remplacer les fichiers. Vos réglages, votre historique et vos dossiers classés ne sont pas dans le ZIP : ils restent en place.</li>
    <li>Relancez <b class="k">Demarrer-SAV</b>.</li>
    <li>Dans Chrome, ouvrez <b>chrome://extensions</b> et cliquez la flèche <b class="k">⟳</b> de l'extension. Le numéro de version affiché doit avoir changé.</li>
    <li>Rechargez l'onglet Whatnot (touche F5).</li>
  </ol>
</section>

<p class="foot">Captures réalisées sur une maquette de la messagerie : les pseudos, messages et dossiers montrés sont inventés. L'aspect de la page Whatnot réelle peut différer ; le panneau, lui, est identique.</p>

</body></html>`;

  const htmlFile = path.join(WORK, 'manuel.html');
  writeFileSync(htmlFile, html);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(pathToFileURL(htmlFile).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  mkdirSync(path.dirname(OUT), { recursive: true });
  await page.pdf({ path: OUT, format: 'A4', printBackground: true, preferCSSPageSize: true });
  await context.close();
  console.log(`Mode d'emploi ecrit : ${path.relative(ROOT, OUT)} (captures de travail : ${WORK})`);
} finally {
  await browser.close();
  await mock.stop();
  await relay.stop();
  await api.stop();
}
