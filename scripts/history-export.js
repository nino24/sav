#!/usr/bin/env node
/**
 * Exporte en CSV l'historique collecte et le journal des reponses.
 *
 *   npm run history:export
 *
 * Ecrit dans data/exports/ :
 *   sav-conversations-AAAA-MM-JJ.csv  une ligne par message collecte
 *   sav-reponses-AAAA-MM-JJ.csv       une ligne par demande traitee avec l'outil
 *
 * Ni pseudo, ni prenom, ni e-mail, ni telephone, ni adresse dans ces fichiers.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as configStore from '../server/config.js';
import { AUDIT_PATH } from '../server/store.js';
import { HistoryStore } from '../server/history.js';
import { conversationsCsv, repliesCsv, readJournal } from '../server/export.js';

const history = new HistoryStore({ dataDir: configStore.DATA_DIR });
await history.load();
const threads = history.all();
const day = new Date().toISOString().slice(0, 10);
const dir = path.join(configStore.DATA_DIR, 'exports');
await mkdir(dir, { recursive: true });

const conversations = path.join(dir, `sav-conversations-${day}.csv`);
await writeFile(conversations, conversationsCsv(threads, Date.now()), 'utf8');
console.log(`${conversations} : ${threads.length} conversation(s), ${threads.reduce((n, t) => n + t.messages.length, 0)} message(s)`);

const journal = await readJournal(AUDIT_PATH);
const replies = path.join(dir, `sav-reponses-${day}.csv`);
await writeFile(replies, repliesCsv(journal), 'utf8');
console.log(`${replies} : ${journal.filter((e) => e.type === 'decision').length} demande(s) traitée(s)`);
