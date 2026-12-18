// Offline analysis of live captures: decoder health, track reconstruction,
// motion-model check, other players' behaviour, and predictor accuracy at the
// bot's reaction horizons.
// usage: node scripts/tracks.js [capture.jsonl.gz ...]   (default: live-out/captures/*)
// writes live-out/tracks-summary.json
'use strict';

const fs = require('fs');
const path = require('path');
const { readCapture } = require('./lib/capture');
const { analyzeCaptures } = require('./lib/tracks');

const OUT = path.join(__dirname, '..', 'live-out');
const CAP_DIR = path.join(OUT, 'captures');

let files = process.argv.slice(2);
if (!files.length) {
  files = fs.existsSync(CAP_DIR)
    ? fs.readdirSync(CAP_DIR).filter((f) => f.endsWith('.jsonl.gz')).sort().map((f) => path.join(CAP_DIR, f))
    : [];
}
if (!files.length) { console.error('no captures: run `npm run live` first'); process.exit(1); }

const lists = [];
const inputs = [];
for (const f of files) {
  const { records, clean, truncated } = readCapture(f);
  lists.push(records);
  const meta = records[0] && records[0].k === 'meta' ? records[0] : {};
  inputs.push({ file: path.basename(f), records: records.length, clean, truncated, botVersion: meta.botVersion || null });
}

const { summary } = analyzeCaptures(lists);
summary.captures = inputs;
fs.writeFileSync(path.join(OUT, 'tracks-summary.json'), JSON.stringify(summary, null, 2));

const s = summary;
const pair = (p) => `${p[0]}/${p[0] + p[1]}`;
console.log(`captures ${inputs.length} (${inputs.filter((i) => i.clean).length} clean), sessions ${s.sessions}`);
console.log(`decode exact: tails ${pair(s.decode.tails)}  foods ${pair(s.decode.foods)}  kill ${pair(s.decode.kill)}  input ${pair(s.decode.input)}  minimap ${pair(s.decode.minimap)} (trailing ${s.minimapTrailingBytes} B, client ignores)`);
const tk = s.tracks;
console.log(`ticks: frames ${tk.frames}; duplicate labels ${tk.duplicateLabels} (relabelled ${tk.relabelledFrames}, resent ${tk.resentFrames}, suspect pairs ${tk.suspectPairs}); after that: forward jumps ${tk.tickJumps}, late frames ${tk.lateFrames}, unsent snake-ticks ${tk.missingTicks}; updates for unknown ids ${tk.updatesForUnknown}, duplicate entries ${tk.duplicateEntries}`);
console.log(`food: snapshots ${s.food.snapshots}, adds ${s.food.adds}, removes ${s.food.removes} (unknown ids ${s.food.removeUnknown}), duplicate adds ${s.food.addDuplicate}, max in view ${s.food.maxFoods}`);
console.log(`dataset: ${s.dataset.otherPlayers} other players, ${s.dataset.segments} track segments, ${s.dataset.snakeSeconds} snake-seconds`);
const m = s.motionModel;
console.log(`motion model (dead reckoning between syncs, ${JSON.stringify(m.variant)}): miss at sync p50 ${m.syncMissMedian} u;`
  + ` cruise p50/p90 ${m.syncMissCruise.p50}/${m.syncMissCruise.p90} (n ${m.syncMissCruise.n}), boost ${m.syncMissBoost.p50}/${m.syncMissBoost.p90} (n ${m.syncMissBoost.n});`
  + ` speed error cruise ${m.speedErrorCruise} u/s, boost ${m.speedErrorBoost} u/s; cross-track p50 ${m.crossTrack.p50}`);
console.log(`own snake speed: cruise p50 ${s.ownPhysics.cruiseSpeed.p50} (n ${s.ownPhysics.cruiseSpeed.n}), boost p50 ${s.ownPhysics.boostSpeed.p50} (n ${s.ownPhysics.boostSpeed.n})`);
const tr = s.turnRate;
const line = (f) => (f ? `${f.a} ${f.b < 0 ? '-' : '+'} ${Math.abs(f.b)}·r rad/s over r ${f.rMin}–${f.rMax} (${f.bins} bins, max residual ${f.maxResidualPct}%)` : 'not enough data');
console.log(`max turn rate: cruise ${line(tr.cruise)}; boost ${line(tr.boost)}; boost/cruise ${tr.boostRatio} (${tr.boostRatioBins} bins)`);

const b = s.behaviour;
console.log('\nother players:');
console.log(`  turn rate deg/s p50 ${b.turnRateDegPerSec.p50}, p90 ${b.turnRateDegPerSec.p90}, p99 ${b.turnRateDegPerSec.p99}; at ≥90% of max ${b.turnRateDegPerSec.atMaxPct}% of ticks`);
const hc = b.headingChangeOverHorizon;
console.log(`  heading change over ${hc.horizonSec}s: p50 ${hc.p50}°, p90 ${hc.p90}°; >45° ${hc.over45Pct}%, >90° ${hc.over90Pct}%, >135° ${hc.over135Pct}%`);
const tu = b.towardUs;
console.log(`  turning toward/away/straight relative to our head: near (<350u) ${tu.near.towardPct}/${tu.near.awayPct}/${tu.near.straightPct}% (n ${tu.near.n}), far ${tu.far.towardPct}/${tu.far.awayPct}/${tu.far.straightPct}% (n ${tu.far.n})`);
console.log(`  pointed at us within 350u: kept course ${tu.headOnNear.keptCoursePct}% (n ${tu.headOnNear.n}); closing speed near us p50 ${b.closingSpeedNearUs.p50} u/s`);
const tf = b.towardFood;
console.log(`  turning toward/away/straight relative to best food: ${tf.withFood.towardPct}/${tf.withFood.awayPct}/${tf.withFood.straightPct}% (n ${tf.withFood.n}); value-3 remains ${tf.richRemains.towardPct}/${tf.richRemains.awayPct}/${tf.richRemains.straightPct}% (n ${tf.richRemains.n})`);
console.log(`  boosting: near us ${b.boostPct.nearUs}%, far ${b.boostPct.farFromUs}%`);

console.log('\nposition error of predictors (p50 / p90 u):');
for (const [h, ctxs] of Object.entries(s.predictors)) {
  console.log(`  horizon ${h}`);
  for (const [ctx, preds] of Object.entries(ctxs)) {
    const n = Object.values(preds)[0].n;
    if (!n) continue;
    console.log(`    ${ctx.padEnd(10)} n ${String(n).padStart(6)}  ` + Object.entries(preds).map(([k, v]) => `${k} ${v.p50}/${v.p90}`).join('  '));
  }
}
console.log(`\nwrote ${path.relative(process.cwd(), path.join(OUT, 'tracks-summary.json'))}`);
