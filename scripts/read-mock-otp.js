'use strict';

require('dotenv').config();
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { loadConfig } = require('../backend/config');

let db;
try {
  const [id, extra] = process.argv.slice(2);
  if (!/^[a-f0-9]{48}$/.test(id ?? '') || extra) throw new Error();
  const config = loadConfig(process.env);
  if (config.mobile.mode !== 'synthetic') throw new Error();
  db = new DatabaseSync(config.databasePath, { readOnly: true });
  const row = db.prepare(`SELECT 1 FROM mobile_verification_challenges WHERE id=? AND code_hash IS NOT NULL
    AND expires_at>? AND attempts<5`).get(id, Date.now());
  if (!row) throw new Error();
  const code = readFileSync(path.join(config.mobile.outbox, id), 'utf8');
  if (!/^\d{6}$/.test(code)) throw new Error();
  process.stdout.write(code + '\n');
} catch {
  process.stderr.write('No active mock code. Check the isolated synthetic settings and challenge ID, or request a new code.\n');
  process.exitCode = 1;
} finally {
  db?.close();
}
