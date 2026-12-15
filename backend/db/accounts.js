'use strict';

const { randomBytes, randomUUID } = require('node:crypto');
const { HttpError } = require('../middleware/security');

const specialtyRows = [
  ['general', 'General Physician'], ['ent', 'ENT Specialist'], ['dermatology', 'Dermatologist'],
  ['orthopaedics', 'Orthopaedic'], ['gynaecology', 'Gynaecologist'], ['cardiology', 'Cardiologist'],
];

function createAccountRepository(db, clock = Date.now) {
  const readUser = 'SELECT id, username, display_name AS displayName, role, active, auth_version AS version, password_hash AS password FROM users';
  const byId = id => db.get(readUser + ' WHERE id = ?', id);
  const byUsername = username => db.get(readUser + ' WHERE username = ?', username);
  function audit(actor, event, subject, now = clock()) {
    db.run('INSERT INTO audit_events(actor_id,event,subject_id,occurred_at) VALUES(?,?,?,?)', actor, event, subject, now);
  }

  function insert(account, actor) {
    const { id = randomUUID(), username, displayName, role, password, specialty = 'general' } = account;
    if (/^MRN-/i.test(username) || /^MRN-/i.test(id)) throw new HttpError(400, 'Invalid account identifier.');
    if (byUsername(username) || byId(id)) throw new HttpError(409, 'Account already exists.');
    if (role === 'doctor' && !db.get('SELECT id FROM specialties WHERE id=?', specialty)) {
      throw new HttpError(400, 'Unknown specialty.');
    }
    db.run('INSERT INTO users(id,username,display_name,role,password_hash,created_at) VALUES(?,?,?,?,?,?)',
      id, username, displayName, role, password, clock());
    if (role === 'patient') {
      let mrn;
      do { mrn = 'MRN-' + randomBytes(10).toString('hex').toUpperCase(); }
      while (db.get('SELECT 1 FROM patients WHERE mrn=?', mrn));
      db.run('INSERT INTO patients(user_id,mrn) VALUES(?,?)', id, mrn);
    }
    if (role === 'doctor') db.run('INSERT INTO doctors(user_id,specialty_id) VALUES(?,?)', id, specialty);
    audit(actor, 'account_created', id);
    return { id, username, displayName, role };
  }

  function create(account, actor = null, initialize = () => {}) {
    return db.transaction(() => {
      const user = insert(account, actor);
      initialize(user);
      return user;
    });
  }

  function bootstrapAdministrator(account) {
    return db.transaction(() => {
      if (db.get("SELECT id FROM users WHERE role='administrator' AND active=1 LIMIT 1")) {
        throw new HttpError(409, 'An active administrator is already configured.');
      }
      return insert({ ...account, role: 'administrator' }, null);
    });
  }

  function initializeSpecialties() {
    db.transaction(() => {
      for (const [id, name] of specialtyRows) {
        db.run('INSERT INTO specialties(id,name) VALUES(?,?) ON CONFLICT(id) DO NOTHING', id, name);
      }
    });
  }

  function importAccounts(accounts) {
    db.transaction(() => {
      for (const [username, source] of accounts) {
        const existing = byUsername(username) || byId(source.id);
        if (existing) {
          if (existing.username.toLowerCase() !== username || existing.id !== source.id || existing.role !== source.role) {
            throw new HttpError(409, 'Conflicting account identity during import.');
          }
          continue;
        }
        insert({ ...source, username }, null);
      }
    });
  }

  function seedSynthetic(entries, saveCredentials) {
    return db.transaction(() => {
      const missing = entries.filter(entry => {
        const existing = byId(entry.id) || byUsername(entry.username);
        if (!existing) return true;
        const specialty = entry.role === 'doctor' && db.get('SELECT specialty_id FROM doctors WHERE user_id=?', entry.id);
        if (existing.id !== entry.id || existing.username !== entry.username || existing.role !== entry.role ||
            (entry.role === 'doctor' && specialty?.specialty_id !== entry.specialty)) {
          throw new HttpError(409, 'Conflicting synthetic account.');
        }
        return false;
      });
      for (const entry of missing) {
        if (!entry.password) throw new Error('New seed accounts require a password.');
        insert(entry, null);
      }
      saveCredentials(missing);
    });
  }

  function changePassword(user, password, beforeChange = () => {}) {
    db.transaction(() => {
      beforeChange();
      const result = db.run('UPDATE users SET password_hash=?, auth_version=auth_version+1 WHERE id=? AND active=1 AND auth_version=?',
        password, user.id, user.version);
      if (!result.changes) throw new HttpError(409, 'Account changed. Sign in again.');
      audit(user.id, 'password_changed', user.id);
    });
  }

  function setActive(actor, id, active) {
    if (actor === id) throw new HttpError(400, 'You cannot change your own account status.');
    db.transaction(() => {
      const result = db.run('UPDATE users SET active=?, auth_version=auth_version+1 WHERE id=?', Number(active), id);
      if (!result.changes) throw new HttpError(404, 'Account not found.');
      audit(actor, active ? 'account_enabled' : 'account_disabled', id);
    });
  }

  function patient(id) {
    return db.get('SELECT users.display_name AS name, patients.mrn FROM patients JOIN users ON users.id=patients.user_id WHERE users.id=?', id);
  }

  function updatePatient(id, name) {
    return db.transaction(() => {
      db.run('UPDATE users SET display_name=? WHERE id=? AND role=?', name, id, 'patient');
      audit(id, 'patient_profile_updated', id);
      return patient(id);
    });
  }

  return { byId, byUsername, create, bootstrapAdministrator, initializeSpecialties, importAccounts, seedSynthetic, audit, patient, updatePatient, changePassword, setActive };
}

module.exports = { createAccountRepository, specialtyRows };
