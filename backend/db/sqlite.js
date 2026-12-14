'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function openDatabase(filename = ':memory:') {
  if (filename !== ':memory:') {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    // Create new database files with owner-only permissions.
    fs.closeSync(fs.openSync(filename, 'a', 0o600));
  }
  const db = new DatabaseSync(filename);
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    if (filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
    const directory = path.join(__dirname, 'migrations');
    const migrations = fs.readdirSync(directory).filter(name => /^\d{3}-.+\.sql$/.test(name)).sort();
    transaction(() => {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (version > migrations.length) throw new Error('Database schema is newer than this application');
      for (const [index, name] of migrations.entries()) {
        if (Number(name.slice(0, 3)) !== index + 1) throw new Error('Invalid migration sequence');
        if (index < version) continue;
        db.exec(fs.readFileSync(path.join(directory, name), 'utf8'));
        db.exec('PRAGMA user_version = ' + (index + 1));
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    close: () => db.close(),
    transaction,
    get: (sql, ...params) => db.prepare(sql).get(...params),
    all: (sql, ...params) => db.prepare(sql).all(...params),
    run: (sql, ...params) => db.prepare(sql).run(...params),
  };
}

module.exports = { openDatabase };
