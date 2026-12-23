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
import { ROOT, loadPlaywright, launchBrowser, startRelay, startMock, loadBackground, openInbox, openOptions } from './harness.js';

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
      'Bonjour, tu as raison, ça fait trop longtemps et je suis désolé. Demande le remboursement à Whatnot avant le 27 décembre, c\'est leur date limite pour ta commande. De mon côté je fais chercher ton colis.',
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
const waitDossiers = (page) => page.waitForSelector(`${pane('dossiers')} .sav-tabs`, { timeout: 60000 });

const browser = await launchBrowser(playwright);
const mock = await startMock();
const relay = await startRelay();
const VIEW = { width: 1240, height: 800 };

try {
  // ---- 1er passage : collecte de l'historique, pour obtenir les references
  {
    const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: false });
    const { page, context } = await openInbox(browser, { mock, background, convs: CONVS, only: true, viewport: VIEW, scale: SCALE });
    await page.click('.sav-toggle');
    await waitDossiers(page);
    await page.click('.sav-icon-btn[aria-label="Outils"]');
    await page.click('.sav-tool:has-text("Collecter l\'historique")');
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
    await context.close();
  }

  // ---- 2e passage : le parcours d'un salarie
  {
    const background = loadBackground({ relayUrl: relay.url, token: relay.token, autoTriage: true });
    const { page, context, errors } = await openInbox(browser, { mock, background, convs: CONVS, only: true, viewport: VIEW, scale: SCALE });
    await page.click('.sav-toggle');
    await waitDossiers(page);
    await page.click('.sav-icon-btn[aria-label="Réduire"]');
    await shoot(page, 'pastille', { marks: [['.sav-toggle', '1', '', -8, 4]], clip: { x: 0, y: 0, width: VIEW.width, height: 420 } });
    await page.click('.sav-toggle');
    await waitDossiers(page);
    await shoot(page, 'dossiers', {
      selector: '.sav-panel',
      marks: [
        ['.sav-tab', '1', 'À traiter', 4, 4],
        [`${pane('dossiers')} .sav-follow li`, '2', 'marc_dupre', -9, 10],
        [`${pane('dossiers')} .sav-follow li .sav-follow-actions`, '3', '', -14, 2],
        [`${pane('dossiers')} .sav-foot .sav-btn`, '4', 'Actualiser', -4, 2],
        ['.sav-icon-btn', '5', '⋯', -4, 6],
      ],
    });

    // Ouvrir un dossier : la conversation et la reponse proposee.
    await page.click(dossier('marc_dupre'));
    await page.waitForSelector(`${pane('reponse')} .sav-textarea`);
    await page.waitForTimeout(400);
    await shoot(page, 'reponse-page', { clip: { x: 0, y: 0, width: VIEW.width, height: VIEW.height } });
    await shoot(page, 'reponse', {
      selector: '.sav-panel',
      marks: [
        ['.sav-nav', '1', '', -9, 4],
        ['.sav-check', '2', '', -9, 6],
        ['.sav-textarea', '3', '', -9, 8],
        [`${pane('reponse')} .sav-actions .sav-btn-primary`, '4', '', -9, 4],
        ['.sav-mark-row', '5', '', -9, 14],
      ],
    });
    await page.click(`${pane('reponse')} .sav-actions .sav-btn-primary`);
    await page.waitForSelector('.sav-card-ok');
    await page.waitForTimeout(2800);
    await shoot(page, 'envoye', { selector: '.sav-panel' });

    // Un autre dossier : une reponse a completer.
    await page.click('.sav-actions button:has-text("Retour aux dossiers")');
    await page.click(dossier('lea_martin'));
    await page.waitForFunction(() => document.querySelector('[data-testid="conversation-title"]').textContent === 'lea_martin');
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

    await page.click('.sav-icon-btn[aria-label="Outils"]');
    await page.waitForSelector('.sav-tools');
    await shoot(page, 'outils', {
      selector: '.sav-panel',
      marks: [
        ['.sav-tool', '1', 'Collecter', -9, 8],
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
    const { page, context } = await openInbox(browser, { mock, background, convs: CONVS, only: true, viewport: VIEW, scale: SCALE });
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
    await shoot(page, 'options-demarrage', { clip: { x: 0, y: 0, width: 1040, height: 640 } });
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
  section { break-inside: avoid; margin-bottom: 6.5mm; }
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
  ol.legend { list-style: none; margin: 0; padding: 0; counter-reset: l; }
  ol.legend li { counter-increment: l; position: relative; padding-left: 9mm; margin-bottom: 3mm; }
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
  b.k { background: #f3f4f7; border: 0.25mm solid #d8dbe2; border-radius: 1.2mm; padding: 0 1.4mm; font-weight: 600; white-space: nowrap; }
</style></head><body>

<section>
  <h1>Assistant SAV Whatnot</h1>
  <p class="sub">Mode d'emploi · version ${VERSION}</p>

  <div class="brief">
    <div><b>1. Démarrer</b><span>Lancer « Demarrer-SAV », ouvrir la messagerie Whatnot, cliquer « SAV ».</span></div>
    <div><b>2. Choisir</b><span>Onglet « Dossiers » : cliquer le dossier à traiter.</span></div>
    <div><b>3. Répondre</b><span>Relire le message proposé, le corriger si besoin, cliquer « Envoyer ».</span></div>
    <div><b>4. Suivant</b><span>Cliquer « Dossier suivant ». Recommencer.</span></div>
  </div>

  <div class="rule"><b>Rien ne part sans votre clic.</b> L'outil prépare un brouillon ; c'est toujours vous qui relisez et qui cliquez « Envoyer ».</div>

  <h2><span class="n">1</span>Démarrer la journée</h2>
  <ol class="steps">
    <li>Sur le poste, double-cliquez <b class="k">Demarrer-SAV</b>. Une fenêtre noire s'ouvre : <b>laissez-la ouverte</b> toute la journée (vous pouvez la réduire).</li>
    <li>Dans Chrome, ouvrez la <b>messagerie Whatnot</b> du tableau de bord vendeur.</li>
    <li>Cliquez la pastille <b class="k">SAV</b> en haut à droite de la page (repère 1). Le chiffre rouge indique le nombre de dossiers à traiter (il apparaît après la première ouverture du panneau).</li>
  </ol>
  ${img('pastille', 'wide')}
  <p>Le panneau s'ouvre. Il se referme avec le bouton <b class="k">–</b> et se déplace en le glissant par sa barre du haut, s'il cache un message.</p>
  <h3>Les règles à garder en tête</h3>
  <ul>
    <li><b>Toujours relire</b> le message et l'encadré « Avant d'envoyer ». L'outil propose, vous décidez.</li>
    <li><b>Ne jamais promettre</b> une date qui n'est pas dans le suivi du colis.</li>
    <li><b>Dans le doute, « Responsable (N+1) »</b> plutôt qu'une réponse approximative.</li>
    <li><b>Ne jamais coller une clé ou un mot de passe</b> dans un message, un e-mail ou une conversation.</li>
  </ul>
</section>

<section class="page">
  <h2><span class="n">2</span>Voir les dossiers</h2>
  <div class="cols">
    ${img('dossiers')}
    <div>
      ${legend([
        '<b>Trois onglets.</b> « À traiter » : ce qui attend une réponse. « Responsable » : ce qui attend la décision du responsable (N+1). « Traités » : ce qui est fait.',
        '<b>Un dossier.</b> Le nom du client, depuis combien de jours il attend, le sujet et ce qu\'il faut vérifier. <b>Cliquez dessus pour l\'ouvrir.</b>',
        '<b>Classer sans ouvrir.</b> « Traité » range le dossier dans les traités, « N+1 » le passe au responsable.',
        '<b>Actualiser</b> relit la liste des conversations (nouveaux messages).',
        '<b>Outils</b> : collecte de l\'historique, options, vérifications (voir la partie 6).',
      ])}
      <h3>Les couleurs</h3>
      <ul>
        <li><span class="pill p1">P1</span> urgent, à traiter en premier · <span class="pill p2">P2</span> important · <span class="pill p3">P3</span> peut attendre.</li>
        <li>Un nombre de jours <b style="color:#b91c1c">en rouge</b> : le client attend depuis plus d'une semaine.</li>
        <li>« Non lue » : conversation que personne n'a encore ouverte.</li>
      </ul>
      <div class="warn">L'outil <b>n'ouvre aucune conversation tout seul</b> pour dresser cette liste : vos messages non lus restent non lus tant que vous ne cliquez pas.</div>
    </div>
  </div>
</section>

<section class="page">
  <h2><span class="n">3</span>Répondre à un client</h2>
  <p>Un clic sur un dossier ouvre la conversation dans Whatnot et affiche la réponse proposée dans le panneau, onglet « Réponse ».</p>
  ${img('reponse-page', 'wide')}
  <div class="cols narrow">
    ${img('reponse')}
    ${legend([
      '<b>Navigation.</b> « ← Dossiers » revient à la liste, « Suivant → » passe au dossier d\'après sans répondre.',
      '<b>Avant d\'envoyer.</b> Ce que vous devez vérifier pour ce client. À lire à chaque fois.',
      '<b>Le message.</b> Relisez-le et corrigez-le librement : c\'est ce texte, tel qu\'il est affiché, qui partira. Le menu « Message » au-dessus permet d\'en choisir un autre.',
      '<b>Envoyer</b> envoie le message dans la conversation. « Copier » le copie si vous préférez le coller vous-même.',
      '<b>Rien à envoyer ?</b> Classez le dossier : « Traité », ou « Responsable (N+1) » si la décision ne vous revient pas.',
    ])}
  </div>
</section>

<section class="page">
  <h2><span class="n">4</span>Quand il manque une information</h2>
  <div class="cols narrow">
    ${img('a-completer')}
    <div>
      ${legend([
        '<b>Un élément entre crochets</b>, comme <b>[jour ?]</b>, est une information que l\'outil ne connaît pas. Remplacez tout l\'élément, crochets inclus, par la vraie valeur : <b>[jour ?]</b> devient par exemple <b>mardi</b>.',
        '<b>La liste de ce qui reste à compléter</b> s\'affiche sous le message.',
        '<b>« Envoyer » reste grisé</b> tant qu\'il reste un crochet ou que le message est vide. Impossible d\'envoyer un texte à trous par erreur.',
      ])}
      <div class="warn">Si vous changez de conversation dans Whatnot avant d'envoyer, le brouillon disparaît du panneau : une réponse ne peut pas partir chez un autre client. Rouvrez le dossier pour répondre.</div>
    </div>
  </div>
</section>

<section>
  <h2><span class="n">5</span>Après l'envoi</h2>
  <div class="cols narrow">
    ${img('envoye')}
    <div>
      <p>Le panneau confirme l'envoi et range le dossier dans « Traités ».</p>
      <ul>
        <li><b class="k">Dossier suivant</b> ouvre le dossier d'après dans la liste.</li>
        <li><b class="k">Retour aux dossiers</b> revient à la liste.</li>
      </ul>
      <p>Si le client réécrit plus tard, son dossier revient tout seul dans « À traiter » à la prochaine actualisation.</p>
    </div>
  </div>
</section>

<section class="page">
  <h2><span class="n">6</span>Les outils (bouton ⋯)</h2>
  <div class="cols narrow">
    ${img('outils')}
    ${legend([
      '<b>Collecter l\'historique.</b> Relit les conversations déjà lues, sans rien envoyer et sans toucher aux non lues. À lancer de temps en temps (une fois par semaine) pour que le suivi reste juste. Ne touchez pas à la messagerie pendant la collecte.',
      '<b>Options et consignes.</b> Ouvre la page de réglages (voir la partie 8).',
      '<b>Vérifier la lecture de la page.</b> À utiliser si le panneau ne lit plus les conversations.',
      '<b>Coupe-circuit.</b> Bloque tout envoi automatique. Avec vos consignes, tout est déjà proposé en brouillon.',
    ])}
  </div>
</section>

<section>
  <h2><span class="n">7</span>Si ça ne marche pas</h2>
  <div class="cols narrow">
    ${img('relais-arrete')}
    <div>
      <p>Quand quelque chose bloque, le panneau dit quoi faire. Suivez les étapes, puis cliquez <b class="k">Réessayer</b>.</p>
      <table>
        <tr><th>Ce que vous voyez</th><th>Ce qu'il faut faire</th></tr>
        <tr><td>« Le relais ne répond pas »</td><td>Relancez <b>Demarrer-SAV</b> et laissez la fenêtre noire ouverte.</td></tr>
        <tr><td>« Il manque le jeton » ou « Le relais refuse le jeton »</td><td>Copiez le jeton affiché dans la fenêtre noire, collez-le dans les options (onglet Démarrage), « Enregistrer ».</td></tr>
        <tr><td>« Liste des conversations introuvable »</td><td>Vous n'êtes pas sur la messagerie Whatnot : ouvrez-la.</td></tr>
        <tr><td>« Rien n'a été envoyé : la conversation affichée n'est plus celle de… »</td><td>Vous avez changé de conversation. Rouvrez le dossier depuis l'onglet « Dossiers ».</td></tr>
        <tr><td>La pastille « SAV » n'apparaît pas</td><td>Rechargez la page (F5). Sinon, vérifiez que l'extension est activée dans chrome://extensions.</td></tr>
      </table>
    </div>
  </div>
</section>

<section class="page">
  <h2><span class="n">8</span>La page d'options</h2>
  <p>Pour l'ouvrir : cliquez l'icône de l'extension dans Chrome, ou « Options et consignes » dans les outils du panneau.</p>
  <h3>Onglet « Démarrage » : ce qui est en place</h3>
  ${img('options-demarrage', 'wide')}
  <p>✓ vert : en place. <b>!</b> orange : à faire, la ligne dit comment. ✕ rouge : bloquant (relais arrêté ou jeton manquant).</p>
</section>

<section>
  <h3 style="margin-top:0">Onglet « Consignes » : charger vos messages</h3>
  ${img('options-consignes', 'wide mid')}
  <p>Cliquez le bouton (repère 1) et choisissez le fichier <b>sav-messages.json</b> : l'import part tout seul et remplace l'ancien fichier. Les dossiers déjà classés « Traité » ou « N+1 » sont conservés.</p>

</section>

<section>
  <h3 style="margin-top:0">Onglet « Suivi et export » : envoyer les conversations pour analyse</h3>
  ${img('options-export', 'wide mid')}
  <p>« Exporter les conversations (CSV) » (repère 1) crée un fichier dans vos téléchargements, sans pseudo, nom, e-mail ni adresse. C'est ce fichier que l'on transmet pour mettre à jour les consignes.</p>
</section>

<section>
  <h2><span class="n">9</span>Mettre à jour l'outil</h2>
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
}
