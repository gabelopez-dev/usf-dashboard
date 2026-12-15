'use strict';
// Local test for stage_history.js. Run: node test/stage_history.test.js
// Part 1: hand-built scenario with known answers. Part 2: two simulated runs on the real data_clean.csv.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const sh = require('../stage_history.js');

const ET = (s) => new Date(s); // inputs below carry explicit ET offsets (-05:00, EST all December)
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hist-'));
const P = (pageId, stage, o) => Object.assign({ pageId, reqId: 'R-' + pageId, reqType: 'Active', owner: 'Test Owner', stage, paused: false, lastActivity: '' }, o || {});

// ---------- Part 1: scenario ----------
{
  const dir = tmp();
  const run = (iso, snap) => sh.run(snap, { dir, now: ET(iso), runId: 'run-' + iso });
  const log = () => fs.readFileSync(path.join(dir, 'stage_changes.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);

  // Run 1 = baseline: snapshot only, no durations.
  let agg = run('2026-12-14T12:00:00-05:00', [P('A', 'Recruiter Review'), P('C', 'Passive Hiring', { reqType: 'Passive' }), P('D', 'Interview Stage')]);
  assert.strictEqual(log().length, 3);
  assert(log().every(r => r.flags.includes('baseline')));
  assert.deepStrictEqual(agg.stages, []);
  assert.strictEqual(agg.goLiveDate, '2026-12-14');

  // Run 2: unchanged -> no rows. (idempotent)
  run('2026-12-14T12:30:00-05:00', [P('A', 'Recruiter Review'), P('C', 'Passive Hiring', { reqType: 'Passive' }), P('D', 'Interview Stage')]);
  assert.strictEqual(log().length, 3);

  // Run 3: A -> HM Review (Last Activity in window), B is new, D -> Offer Stage (baseline stay must not count)
  run('2026-12-15T10:00:00-05:00', [P('A', 'HM Review', { lastActivity: '2026-12-15' }), P('B', 'Sourcing'), P('C', 'Passive Hiring', { reqType: 'Passive' }), P('D', 'Offer Stage', { lastActivity: '2026-12-15' })]);
  const l3 = log().slice(3);
  assert.strictEqual(l3.length, 3);
  const a = l3.find(r => r.pageId === 'A');
  assert.strictEqual(a.estimatedEnteredAt, '2026-12-15T00:00:00-05:00'); // Last Activity used
  assert.deepStrictEqual(a.flags, []);
  assert(l3.find(r => r.pageId === 'B').flags.includes('new'));

  // Run 4: A paused; B -> Recruiter Review with a STALE Last Activity (falls back to Detected At)
  run('2026-12-20T10:00:00-05:00', [P('A', 'HM Review', { paused: true }), P('B', 'Recruiter Review', { lastActivity: '2026-11-01' }), P('C', 'Passive Hiring', { reqType: 'Passive' }), P('D', 'Offer Stage')]);
  const l4 = log().slice(6);
  assert.deepStrictEqual(l4.find(r => r.pageId === 'A').flags, ['pause']);
  assert.strictEqual(l4.find(r => r.pageId === 'B').estimatedEnteredAt, '2026-12-20T10:00:00-05:00');

  // Run 5: A resumed; B moves BACKWARD to Sourcing
  run('2026-12-23T10:00:00-05:00', [P('A', 'HM Review'), P('B', 'Sourcing'), P('C', 'Passive Hiring', { reqType: 'Passive' }), P('D', 'Offer Stage')]);
  const l5 = log().slice(8);
  assert.deepStrictEqual(l5.find(r => r.pageId === 'A').flags, ['resume']);
  assert.deepStrictEqual(l5.find(r => r.pageId === 'B').flags, ['backward']);

  // Run 6: A -> Interview Stage (Last Activity in window). Also an incomplete snapshot run must be skipped.
  const skipped = run('2026-12-24T10:00:00-05:00', [P('A', 'Interview Stage')]);
  assert.strictEqual(skipped, null);
  const before = log().length;
  agg = run('2026-12-26T10:00:00-05:00', [P('A', 'Interview Stage', { lastActivity: '2026-12-26' }), P('B', 'Sourcing'), P('C', 'Passive Hiring', { reqType: 'Passive' }), P('D', 'Offer Stage')]);
  assert.strictEqual(log().length, before + 1);

  // Expected completed stays (Active only, started after go-live):
  //   A HM Review: 12-15 00:00 -> 12-26 00:00 = 11d, paused 12-20 10:00 -> 12-23 10:00 = 3d => 8.0 active
  //   B Sourcing:  12-15 10:00 -> 12-20 10:00 = 5.0d
  //   B Recruiter Review: 12-20 10:00 -> 12-23 10:00 = 3.0d
  // Not counted: A and D baseline stays, D Offer Stage (still open), C (Passive).
  const by = Object.fromEntries(agg.stages.map(s => [s.label, s]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['HM Review', 'Recruiter Review', 'Sourcing']);
  assert.strictEqual(by['HM Review'].medianDays, 8);
  assert.strictEqual(by['HM Review'].count, 1);
  assert.strictEqual(by['Sourcing'].avgDays, 5);
  assert.strictEqual(by['Recruiter Review'].medianDays, 3);

  // Public block must hold aggregates only.
  const pub = JSON.stringify(agg);
  assert(!/R-A|R-B|Test Owner|"A"|pageId/.test(pub), 'public aggregate leaked row-level data');

  // 90-day window: far in the future these stays have aged out.
  const later = sh.aggregate(sh.computeStays(log()), ET('2027-06-01T10:00:00-04:00'));
  assert.deepStrictEqual(later, []);
  console.log('Part 1 scenario OK: baseline-only first run, idempotent re-run, Last Activity vs Detected At, pause excluded (8.0 of 11d), backward flag, new req, partial-snapshot guard, 90d window, no row-level leak');
}

// ---------- Part 2: two simulated runs on the real data_clean.csv ----------
{
  const csvPath = path.join(__dirname, '..', 'data_clean.csv');
  const text = fs.readFileSync(csvPath, 'utf8');
  const parse = (s) => { // minimal quoted-CSV parser
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows;
  };
  const [head, ...data] = parse(text).filter(r => r.length > 1);
  const ix = n => head.indexOf(n);
  // data_clean.csv has no Notion page IDs, so the row number stands in for the page ID here.
  const snap = () => data.map((r, i) => ({ pageId: 'csv-' + i, reqId: r[ix('Req ID')], reqType: r[ix('Req Type')], owner: r[ix('Owner')], stage: r[ix('Stage')], paused: false, lastActivity: r[ix('Last Activity')] }));
  const dir = tmp();
  const s1 = snap();
  const agg1 = sh.run(s1, { dir, now: ET('2026-12-14T17:30:00-05:00'), runId: 'sim-1' });
  const n1 = fs.readFileSync(path.join(dir, 'stage_changes.jsonl'), 'utf8').split('\n').filter(Boolean).length;
  assert.strictEqual(n1, s1.length);
  assert.deepStrictEqual(agg1.stages, []);

  // Run 2: change 3 real rows (one forward, one pause, one backward), leave the rest alone.
  const s2 = snap();
  const openIdx = s2.map((r, i) => i).filter(i => s2[i].stage === 'Recruiter Review' && s2[i].reqType === 'Active');
  assert(openIdx.length >= 3, 'need Active Recruiter Review rows');
  s2[openIdx[0]].stage = 'HM Review'; s2[openIdx[0]].lastActivity = '2026-12-15';
  s2[openIdx[1]].paused = true;
  s2[openIdx[2]].stage = 'Backlog';
  sh.run(s2, { dir, now: ET('2026-12-15T09:00:00-05:00'), runId: 'sim-2' });
  const rows = fs.readFileSync(path.join(dir, 'stage_changes.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse).slice(n1);
  assert.strictEqual(rows.length, 3);
  assert(rows.some(r => r.flags.includes('pause')));
  assert(rows.some(r => r.flags.includes('backward')));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'))).goLiveDate, '2026-12-14');
  console.log('Part 2 real CSV OK: ' + s1.length + ' baseline rows, run 2 logged exactly ' + rows.length + ' change rows (forward, pause, backward), no completed stays yet (baseline stays are excluded)');
}

// ---------- Part 3: Notion page mapping ----------
{
  const pg = { id: 'abc', properties: {
    'Stage': { select: { name: 'HM Review' } },
    'Detailed Req Status': { select: { name: 'Paused' } },
    'Req Type': { select: { name: 'Premier' } },
    'Requisition ID': { rich_text: [{ plain_text: '44444' }] },
    'Owner': { people: [{ name: 'Gabriel' }] },
    'Last Activity': { date: { start: '2026-12-14' } } } };
  const [row] = sh.snapshotFromNotionPages([pg], l => (l && l.toLowerCase() === 'premier' ? 'Active' : l));
  assert.deepStrictEqual(row, { pageId: 'abc', reqId: '44444', reqType: 'Active', owner: 'Gabriel', stage: 'HM Review', paused: true, lastActivity: '2026-12-14' });
  console.log('Part 3 Notion mapping OK: Paused read from Detailed Req Status');
}
console.log('ALL TESTS PASSED');
