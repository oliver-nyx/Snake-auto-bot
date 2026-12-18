// Offline checks for the legacy wire decoders and the capture format.
const fs = require('fs');
const os = require('os');
const path = require('path');
const W = require('../scripts/lib/legacy-wire');
const { openCapture, readCapture, frameBytes, socketLabel } = require('../scripts/lib/capture');

let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (cond || extra === undefined ? '' : '   got: ' + JSON.stringify(extra))); if (!cond) fail++; };
const near = (a, b, eps = 1e-4) => Math.abs(a - b) < eps;

class Wr {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 255); return this; }
  u16(v) { const d = Buffer.alloc(2); d.writeUInt16LE(v); this.b.push(...d); return this; }
  i16(v) { const d = Buffer.alloc(2); d.writeInt16LE(v); this.b.push(...d); return this; }
  f32(v) { const d = Buffer.alloc(4); d.writeFloatLE(v); this.b.push(...d); return this; }
  varint(v) { do { let b = v % 128; v = Math.floor(v / 128); if (v > 0) b |= 128; this.b.push(b); } while (v > 0); return this; }
  str(s, enc = 'latin1') { const d = Buffer.from(s, enc); this.u8(d.length); this.b.push(...d); return this; }
  bytes() { return new Uint8Array(this.b); }
}
const ang = (a) => Math.round((a / (2 * Math.PI)) * 65536) % 65536;

// ---- 'T' tails: all four entry kinds in one frame ---------------------------
{
  const w = new Wr().u8(84).u8(4).varint(77).varint(123456789).varint(987654).varint(5);
  // spawn with countdown + cashout window, 2-point path, name (not last entry)
  w.u8(1).str('abc123').u16(ang(1.0)).f32(100.5).f32(-200.25).varint(300).u8(7).u8(6).u8(9).u8(3).f32(15.5)
    .varint(2).f32(90).f32(-190).f32(100.5).f32(-200.25).str('Ünï', 'utf8');
  w.u8(2).str('abc123').u16(ang(1.5)).u8(3).f32(101).f32(-199);   // boost + pos
  w.u8(2).str('zz').u16(ang(3.0)).u8(0);                           // angle only
  w.u8(4).str('zz').u16(ang(0.5)).f32(5).f32(6).varint(12).u8(0).f32(13.2);
  w.u8(3).str('gone');
  const f = W.decodeTails(w.bytes());
  ok('T1 header', f.seq === 77 && f.serverTime === 123456789 && f.tick === 987654 && f.count === 5, f);
  ok('T2 all entries, exact', f.entries.length === 5 && f.exact, { n: f.entries.length, exact: f.exact });
  const s = f.entries[0];
  ok('T3 spawn fields', s.kind === 1 && s.id === 'abc123' && near(s.angle, 1.0, 1e-4) && s.x === 100.5 && s.y === -200.25
    && s.food === 300 && s.skin === 7 && s.countdown === 9 && s.cashoutWindow === 3 && s.baseRadius === 15.5, s);
  ok('T4 spawn path + utf8 name', s.path.length === 2 && s.path[0].x === 90 && s.name === 'Ünï', { path: s.path, name: s.name });
  const u = f.entries[1], u2 = f.entries[2];
  ok('T5 update with boost and position', u.kind === 2 && u.boost && u.hasPos && u.x === 101 && u.y === -199, u);
  ok('T6 angle-only update', u2.kind === 2 && !u2.boost && !u2.hasPos && u2.x === undefined && near(u2.angle, 3.0, 1e-4), u2);
  ok('T7 sync', f.entries[3].kind === 4 && f.entries[3].food === 12 && near(f.entries[3].baseRadius, 13.2, 1e-5), f.entries[3]);
  ok('T8 clear', f.entries[4].kind === 3 && f.entries[4].id === 'gone');
  const cut = W.decodeTails(w.bytes().slice(0, 40));
  ok('T9 truncated frame is not exact', cut && !cut.exact, cut && { exact: cut.exact, n: cut.entries.length });
  const extra = new Uint8Array([...w.bytes(), 0]);
  ok('T10 trailing byte is not exact', !W.decodeTails(extra).exact);
  ok('T11 other opcode → null', W.decodeTails(new Uint8Array([70, 6])) === null);
}

// ---- 'F' foods ----------------------------------------------------------------
{
  const w = new Wr().u8(70).u8(6).varint(10).varint(9).varint(5000).varint(42).varint(3)
    .varint(2).varint(1001).i16(12345).i16(-30000).u8(3).varint(200000).i16(-5).i16(7).u8(1)
    .varint(3).varint(5).varint(6).varint(300000);
  const f = W.decodeFoods(w.bytes());
  ok('F1 header + exact', f.seq === 10 && f.prevSeq === 9 && f.tick === 42 && f.version === 3 && f.exact, f);
  ok('F2 adds scaled /10', f.adds.length === 2 && f.adds[0].x === 1234.5 && f.adds[0].y === -3000 && f.adds[0].value === 3
    && f.adds[1].id === 200000 && f.adds[1].x === -0.5, f.adds);
  ok('F3 removes', f.removes.join(',') === '5,6,300000', f.removes);
}

// ---- 'K' kill, 'M' minimap, input ---------------------------------------------
{
  const k = W.decodeKill(new Wr().u8(75).u8(1).varint(3).str('vic').str('Víctor', 'utf8').str('kil').str('Kíller', 'utf8')
    .f32(10.5).f32(-20.25).varint(777).bytes());
  ok('K1 kill fields', k.victimId === 'vic' && k.victimName === 'Víctor' && k.killerId === 'kil' && k.killerName === 'Kíller'
    && k.x === 10.5 && k.y === -20.25 && k.tick === 777 && k.exact, k);
  const kb = W.decodeKill(new Wr().u8(75).u8(1).varint(4).str('vic').str('V').u8(0).u8(0).f32(1).f32(2).varint(5).bytes());
  ok('K2 kill without killer (border)', kb.killerId === '' && kb.exact, kb);
  const m = W.decodeMinimap(new Wr().u8(77).u8(1).varint(9).u16(2).i16(800).i16(-1600).u8(1 | 4).i16(-8).i16(8).u8(2 | 8).bytes());
  ok('M1 minimap', m.snakes.length === 2 && m.snakes[0].x === 100 && m.snakes[0].y === -200 && m.snakes[0].sizeClass === 1
    && m.snakes[0].cashingOut && m.snakes[1].golden && m.snakes[1].sizeClass === 2 && m.exact, m);
  const i = W.decodeInput(new Wr().u8(73).varint(300).i16(0).i16(32767).u8(1).bytes());
  ok('I1 input', i.seq === 300 && near(i.dir, Math.PI / 2) && near(i.mag, 1) && i.boost && i.exact, i);
}

// ---- capture round trip, crash-truncated read, token stripping ----------------
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcap-'));
  const file = path.join(dir, 'c.jsonl.gz');
  const cap = openCapture(file, { v: 1, harness: 'test' });
  cap.event(1, 'WS_OPEN', { c: 0, socket: socketLabel('wss://h.example/ws?token=SECRET&input_bin=1') });
  cap.frame(2, 0, 'r', '{"type":"welcome","id":"me"}');
  cap.frame(3, 0, 'r', Buffer.from([84, 4, 1, 2, 3, 0]));
  cap.frame(4, 0, 's', Buffer.from([73, 1, 0, 0, 255, 127, 0]));
  await cap.close({ endedAt: 5 });
  const rc = readCapture(file);
  ok('C1 clean round trip', rc.clean && !rc.truncated && rc.records.length === 6, { n: rc.records.length, clean: rc.clean });
  ok('C2 socket label drops the token', rc.records[1].socket === 'h.example/ws', rc.records[1]);
  ok('C3 text and binary frames preserved', rc.records[2].j.includes('welcome') && frameBytes(rc.records[3])[0] === 84
    && W.decodeInput(frameBytes(rc.records[4])).dir > 1.5);
  // A crash leaves the gzip stream without its trailer: read the file while the
  // stream is still open; flushed records must survive.
  const file2 = path.join(dir, 'crash.jsonl.gz');
  const cap2 = openCapture(file2, { v: 1 });
  cap2.frame(1, 0, 'r', 'a'); cap2.frame(2, 0, 'r', 'b'); cap2.flush();
  await new Promise((r) => setTimeout(r, 100));
  const rc2 = readCapture(file2);
  ok('C4 crash-truncated capture keeps flushed records', !rc2.clean && rc2.records.length === 3, { n: rc2.records.length, clean: rc2.clean });
  await cap2.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(fail ? `${fail} FAILED` : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})();
