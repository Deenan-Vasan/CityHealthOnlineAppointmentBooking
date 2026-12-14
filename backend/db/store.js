'use strict';

const { openDatabase } = require('./sqlite');
const { createAccountRepository } = require('./accounts');
const { createAppointmentRepository } = require('./appointments');

function createStore({ filename, clock = Date.now, developmentAccounts } = {}) {
  const db = openDatabase(filename);
  try {
    const accounts = createAccountRepository(db, clock);
    accounts.initializeSpecialties();
    if (developmentAccounts) accounts.importAccounts(developmentAccounts);
    return { db, accounts, appointments: createAppointmentRepository(db, accounts, clock), close: db.close };
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { createStore };
