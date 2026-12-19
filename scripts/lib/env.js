// Load KEY=value env files (gitignored). Does not override existing process.env.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) continue;
    const k = t.slice(0, i).trim();
    if (process.env[k] != null && process.env[k] !== '') continue;
    process.env[k] = t.slice(i + 1).trim();
  }
}

function loadProjectEnv() {
  parseEnvFile(path.join(ROOT, '.env'));
  parseEnvFile(path.join(ROOT, 'live-out', 'login.env'));
}

module.exports = { loadProjectEnv, ROOT };