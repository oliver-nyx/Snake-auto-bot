// Lossless wire capture of live demo sessions: one gzip JSONL file per run.
// Records:
//   {k:'meta', ...}                       first line: harness, bot version, start time
//   {t, c, d:'r'|'s', j:<text frame>}     JSON frame received/sent on game socket c
//   {t, c, d:'r'|'s', b:<base64>}         binary frame
//   {t, k:'ev', ev, ...}                  harness events (socket open/close, bot samples)
//   {k:'end', ...}                        last line on a clean finish
// t is the harness clock (ms since epoch) when Playwright reported the frame.

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function openCapture(file, meta) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = fs.createWriteStream(file);
  const gz = zlib.createGzip({ level: 6 });
  gz.pipe(out);
  let records = 0;
  let closed = false;
  const write = (obj) => {
    if (closed) return;
    gz.write(JSON.stringify(obj) + '\n');
    records++;
  };
  write({ k: 'meta', ...meta });
  return {
    file,
    get records() { return records; },
    frame(t, conn, dir, payload) {
      if (typeof payload === 'string') write({ t, c: conn, d: dir, j: payload });
      else write({ t, c: conn, d: dir, b: Buffer.from(payload).toString('base64') });
    },
    event(t, ev, data) { write({ t, k: 'ev', ev, ...data }); },
    // Makes everything written so far decodable even if the process dies later.
    flush() { if (!closed) gz.flush(zlib.constants.Z_SYNC_FLUSH); },
    close(endMeta) {
      if (closed) return Promise.resolve();
      if (endMeta) write({ k: 'end', ...endMeta });
      closed = true;
      return new Promise((resolve) => { out.on('finish', resolve); gz.end(); });
    },
  };
}

// Reads a capture, including one cut short by a crash (keeps every whole line).
function readCapture(file) {
  const text = zlib.gunzipSync(fs.readFileSync(file), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8');
  const records = [];
  let truncated = false;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { records.push(JSON.parse(line)); } catch (_) { truncated = true; }
  }
  return { records, truncated, clean: records.length > 0 && records[records.length - 1].k === 'end' };
}

// Binary payload of a frame record as a Uint8Array (null for text frames).
const frameBytes = (rec) => (rec.b ? new Uint8Array(Buffer.from(rec.b, 'base64')) : null);

// Socket URL without its query (the query carries a session token).
function socketLabel(url) {
  try { const u = new URL(url); return u.host + u.pathname; } catch (_) { return ''; }
}

module.exports = { openCapture, readCapture, frameBytes, socketLabel };
