#!/usr/bin/env node
/**
 * Runner autonome (option non surveillee).
 *
 * Il pilote un vrai Chromium via Playwright, parcourt les conversations non lues
 * du dashboard et applique la MEME politique que l'extension : il appelle le
 * relais local, qui classe, decide, journalise. Aucune logique de decision n'est
 * dupliquee ici — ce fichier ne fait que lire et cliquer.
 *
 * Trois precautions importantes :
 *
 *  1. Aucun mot de passe Whatnot n'est stocke. Le navigateur utilise un profil
 *     persistant (`agent/profile/`) : au premier lancement vous vous connectez a
 *     la main, la session est ensuite reutilisee.
 *  2. `--dry-run` est le mode par defaut. Rien n'est envoye tant que vous
 *     n'ajoutez pas `--send`.
 *  3. Les selecteurs ne sont pas devines : `agent/selectors.json` doit etre
 *     rempli (copiez `selectors.example.json`). Sans lui, le runner s'arrete au
 *     lieu de cliquer au hasard dans une page qu'il ne comprend pas.
 *
 * A savoir avant de l'activer : un robot qui poste seul sur le dashboard vendeur
 * est en tension avec les CGU Whatnot, et il casse a chaque refonte de
 * l'interface. L'extension fait le meme travail dans la session du salarie, sans
 * ces deux inconvenients. N'utilisez ce runner que si le traitement de nuit sans
 * personne devant l'ecran a une valeur reelle pour vous.
 *
 * Usage :
 *   node agent/run.js                 # lecture seule, affiche les decisions
 *   node agent/run.js --send          # envoie effectivement les cas AUTO
 *   node agent/run.js --limit 5       # ne traite que 5 conversations
 *   node agent/run.js --headed        # navigateur visible (recommande au debut)
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROFILE_DIR = path.join(HERE, 'profile');
const SELECTORS_PATH = path.join(HERE, 'selectors.json');

try {
  process.loadEnvFile?.('.env');
} catch {
  /* pas de .env */
}

function parseArgs(argv) {
  return {
    send: argv.includes('--send'),
    headed: argv.includes('--headed'),
    limit: Number(argv[argv.indexOf('--limit') + 1]) || 20,
    relayUrl: process.env.SAV_RELAY_URL || 'http://127.0.0.1:8787',
    token: process.env.SAV_TOKEN || '',
    inboxUrl: process.env.SAV_INBOX_URL || 'https://www.whatnot.com/seller/messages',
  };
}

async function loadSelectors() {
  try {
    return JSON.parse(await readFile(SELECTORS_PATH, 'utf8'));
  } catch {
    console.error(
      `Fichier de selecteurs absent : ${SELECTORS_PATH}\n` +
        'Copiez agent/selectors.example.json en agent/selectors.json et renseignez les\n' +
        'selecteurs de votre dashboard (inspecteur du navigateur, clic droit > Inspecter).\n' +
        'Le runner ne devine pas les selecteurs : il refuse de cliquer a l\'aveugle.',
    );
    process.exit(1);
  }
}

async function relay(args, pathname, { method = 'GET', body } = {}) {
  const response = await fetch(`${args.relayUrl.replace(/\/+$/, '')}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-sav-token': args.token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) throw new Error(data.message || `HTTP ${response.status}`);
  return data;
}

/** Lit la conversation ouverte dans la page. */
async function readThread(page, selectors) {
  return page.evaluate((sel) => {
    const rows = [...document.querySelectorAll(sel.messageRow)];
    if (!rows.length) return null;

    const messages = rows
      .slice(-12)
      .map((row) => ({
        author: row.matches(sel.outgoingMessage) || row.querySelector(sel.outgoingMessage)
          ? 'shop'
          : 'customer',
        text: (row.innerText || '')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !/^\d{1,2}:\d{2}/.test(l) && !/^(vu|lu|seen|delivered)$/i.test(l))
          .join('\n')
          .slice(0, 2000),
      }))
      .filter((m) => m.text);

    const nameEl = document.querySelector(sel.customerName);
    return {
      customerName: nameEl ? nameEl.textContent.trim().slice(0, 60) : '',
      messages,
      url: location.href,
    };
  }, selectors);
}

/** Identifiant de fil derive de l'URL, avec repli sur le pseudo. */
function threadIdFrom(url, customerName) {
  const match = url.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
    || url.match(/\/(?:messages|conversations|chat|inbox)\/([\w-]{6,})/i);
  if (match) return match[1];
  return customerName ? `name:${customerName.toLowerCase()}` : '';
}

async function sendReply(page, selectors, text) {
  const composer = page.locator(selectors.composer).first();
  await composer.click();
  await composer.fill('');
  // On tape avec un delai : un `fill()` instantane est parfois ignore par les
  // champs controles, et une frappe humaine passe mieux les validations.
  await composer.type(text, { delay: 12 });
  await page.waitForTimeout(200);

  const button = page.locator(selectors.sendButton).first();
  if (await button.count()) await button.click();
  else await composer.press('Enter');

  await page.waitForTimeout(900);
  const remaining = await composer.inputValue().catch(async () => (await composer.textContent()) || '');
  return remaining.trim() === '';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.token) {
    console.error('SAV_TOKEN absent. Exportez le jeton affiche au demarrage du relais.');
    process.exit(1);
  }

  const selectors = await loadSelectors();

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.error('Playwright absent. Installez-le : npm install playwright && npx playwright install chromium');
    process.exit(1);
  }

  await relay(args, '/health'); // echoue vite si le relais ne tourne pas
  console.log(`[agent] relais joignable — mode ${args.send ? 'ENVOI REEL' : 'lecture seule (--dry-run)'}`);

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: !args.headed,
    viewport: { width: 1400, height: 900 },
    locale: 'fr-FR',
  });
  const page = context.pages()[0] || (await context.newPage());

  await page.goto(args.inboxUrl, { waitUntil: 'domcontentloaded' });

  // Detection de session : si la liste de conversations n'apparait pas, c'est
  // presque toujours qu'il faut se connecter une premiere fois a la main.
  try {
    await page.waitForSelector(selectors.threadListItem, { timeout: 20000 });
  } catch {
    console.error(
      '[agent] Liste de conversations introuvable.\n' +
        'Si c\'est le premier lancement : relancez avec --headed, connectez-vous a Whatnot,\n' +
        'puis relancez. La session est conservee dans agent/profile/.\n' +
        'Sinon, verifiez selectors.threadListItem.',
    );
    await context.close();
    process.exit(1);
  }

  const tally = { auto_send: 0, draft: 0, escalate: 0, sent: 0, skipped: 0 };
  const count = Math.min(await page.locator(selectors.threadListItem).count(), args.limit);
  console.log(`[agent] ${count} conversation(s) a examiner`);

  for (let i = 0; i < count; i += 1) {
    try {
      const item = page.locator(selectors.threadListItem).nth(i);
      await item.click();
      await page.waitForTimeout(900);

      const thread = await readThread(page, selectors);
      if (!thread?.messages?.length) {
        tally.skipped += 1;
        continue;
      }
      const last = thread.messages[thread.messages.length - 1];
      if (last.author !== 'customer') {
        tally.skipped += 1;
        continue;
      }

      const threadId = threadIdFrom(thread.url, thread.customerName);
      if (!threadId) {
        tally.skipped += 1;
        continue;
      }

      const decision = await relay(args, '/v1/triage', {
        method: 'POST',
        body: {
          threadId,
          thread: { customerName: thread.customerName, messages: thread.messages },
        },
      });

      tally[decision.action] += 1;
      console.log(
        `\n[${i + 1}/${count}] ${thread.customerName || '(sans nom)'} — ${decision.action.toUpperCase()} — ${decision.intentLabel}`,
      );
      if (decision.reasons.length) {
        decision.reasons.forEach((r) => console.log(`      · ${r}`));
      }

      if (decision.action !== 'auto_send') continue;

      if (!args.send) {
        console.log('      (dry-run : reponse non envoyee)');
        console.log(
          decision.reply.text
            .split('\n')
            .map((l) => `      | ${l}`)
            .join('\n'),
        );
        await relay(args, '/v1/outcome', {
          method: 'POST',
          body: { decisionId: decision.decisionId, threadId, status: 'cancelled' },
        });
        continue;
      }

      const ok = await sendReply(page, selectors, decision.reply.text);
      await relay(args, '/v1/outcome', {
        method: 'POST',
        body: {
          decisionId: decision.decisionId,
          threadId,
          status: ok ? 'sent' : 'failed',
          sentText: ok ? decision.reply.text : undefined,
          error: ok ? undefined : "le champ de saisie ne s'est pas vide",
        },
      });
      if (ok) {
        tally.sent += 1;
        console.log('      envoye');
      } else {
        console.log('      ECHEC : verifiez selectors.sendButton');
      }
      // Rythme volontairement lent : on ne veut ni saturer le dashboard ni
      // ressembler a un script.
      await page.waitForTimeout(2500 + Math.floor(Math.random() * 2000));
    } catch (err) {
      console.error(`[${i + 1}/${count}] erreur : ${err.message}`);
    }
  }

  console.log(
    `\n[agent] termine — auto ${tally.auto_send}, a valider ${tally.draft}, ` +
      `escalade ${tally.escalate}, envoyes ${tally.sent}, ignores ${tally.skipped}`,
  );
  await context.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
