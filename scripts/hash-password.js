'use strict';

const fs = require('node:fs');
const { hashPassword } = require('../backend/services/auth');

async function main() {
  const password = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  if (process.stdin.isTTY || password.length < 16 || password.length > 256 || /[\r\n]/.test(password)) {
    throw new Error('Provide a 16–256 character password via standard input.');
  }
  process.stdout.write(await hashPassword(password) + '\n');
}

if (process.stdin.isTTY) {
  console.error('Pipe a password from a non-echoing input to this command.');
  process.exitCode = 1;
} else {
  main().catch(() => {
    console.error('Could not hash the password. Supply 16–256 characters via standard input.');
    process.exitCode = 1;
  });
}
