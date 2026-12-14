'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, workerData, parentPort } = require('node:worker_threads');
const { test } = require('node:test');
const { createStore } = require('../backend/db/store');
const { createConsultations } = require('../backend/services/consultations');

function consultations(store, clock) {
  return createConsultations({ ...store, clock, avatarUid: 123123 });
}

if (!isMainThread) {
  const { filename, time, patientId, slotId } = workerData;
  const clock = () => time;
  const store = createStore({ filename, clock });
  parentPort.postMessage('ready');
  parentPort.once('message', () => {
    try {
      const booking = store.appointments.reserve({ id: patientId, role: 'patient' }, slotId,
        consultations(store, clock).prepare);
      parentPort.postMessage({ status: 201, id: booking.id });
    } catch (error) {
      parentPort.postMessage({ status: error.status || 500 });
    } finally {
      store.close();
    }
  });
} else {
  test('independent SQLite writers reserve a shared slot only once and persist its consultation', { timeout: 15000 }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-writers-'));
    const filename = path.join(directory, 'concurrency.sqlite');
    const time = Date.UTC(2030, 0, 1, 10, 10);
    const starts = time + 20 * 60000;
    const clock = () => time;
    const initial = createStore({ filename, clock });
    const password = '0'.repeat(32) + ':' + '0'.repeat(64);
    for (const [id, role] of [['p1', 'patient'], ['p2', 'patient'], ['d1', 'doctor']]) {
      initial.accounts.create({ id, role, username: id, displayName: 'Synthetic ' + id, password });
    }
    initial.appointments.addSlots(null, 'd1', [starts]);
    const [slot] = initial.appointments.available('d1', starts, starts + 1800000);
    initial.close();
    const workers = ['p1', 'p2'].map(patientId => new Worker(__filename, {
      workerData: { filename, patientId, time, slotId: slot.id },
    }));
    try {
      await Promise.all(workers.map(async worker => assert.deepEqual(await once(worker, 'message'), ['ready'])));
      const results = workers.map(worker => once(worker, 'message').then(([result]) => result));
      for (const worker of workers) worker.postMessage('reserve');
      const responses = await Promise.all(results);
      assert.deepEqual(responses.map(result => result.status).sort(), [201, 409]);
      const reopened = createStore({ filename, clock });
      try {
        const [{ id, ...result }] = reopened.db.all('SELECT id,status FROM appointments WHERE slot_id=?', slot.id);
        assert.equal(result.status, 'scheduled');
        assert.equal(id, responses.find(item => item.status === 201).id);
        assert.equal(reopened.db.get('SELECT status FROM consultations WHERE appointment_id=?', id).status, 'scheduled');
        assert.equal(reopened.db.get('SELECT count(*) AS total FROM consultation_participants').total, 2);
      } finally { reopened.close(); }
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
      fs.rmSync(directory, { force: true, recursive: true });
    }
  });
}
