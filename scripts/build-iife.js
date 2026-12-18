/**
 * Strip Tampermonkey header from viper-royale-bot.user.js → dist/bot-iife.js
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const src = path.join(root, 'viper-royale-bot.user.js');
const outDir = path.join(root, 'dist');
const out = path.join(outDir, 'bot-iife.js');

const raw = fs.readFileSync(src, 'utf8');
const start = raw.indexOf('(function ()');
if (start < 0) {
  console.error('build-iife: could not find IIFE start in', src);
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(out, raw.slice(start), 'utf8');
console.log('wrote', out, '(' + (raw.length - start) + ' bytes)');