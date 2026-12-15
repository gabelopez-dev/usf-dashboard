'use strict';
// Stage history logger for the CHR dashboard.
//
// Compares each Master DB row's current state (Stage + Paused) with the last state
// it logged and appends one change row per difference to a PRIVATE repo checkout.
// Completed stage durations are computed from that log. Only per-stage aggregates
// (median / average / count over the last 90 days) are returned for the public data.json.
// Row-level data (page IDs, Req IDs, owners) never leaves HISTORY_DIR, and nothing
// row-level is written to the console, because Actions logs on a public repo are public.
//
// Paused is NOT a Stage value. It is the "Paused" option of the Detailed Req Status select.
// Last Activity (stamped by a Notion automation on Stage change) is used as the stage-entry date.
// Paused time is subtracted from a stay (the stage clock stops while paused).

const fs = require('fs');
const path = require('path');

const TZ = 'America/New_York';
const WINDOW_DAYS = 90;
const DAY_MS = 86400000;

// Stages that get a duration bar. Terminal stages (Hired, Canceled, ...) have no completed stay.
const CHART_STAGES = ['Backlog', 'Sourcing', 'Sourced', 'Recruiter Review', 'Screening', 'HM Review', 'Interview Stage', 'Offer Stage', 'Pre-boarding'];
// Order used only to flag backward moves.
const STAGE_ORDER = [...CHART_STAGES, 'Hired'];

// ---- time helpers (ET) ----------------------------------------------------
function etParts(d) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const p = {};
  f.formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return p;
}
function etOffsetMinutes(d) {
  const p = etParts(d);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60000);
}
// ISO string with the ET offset, e.g. 2026-12-14T17:02:11-05:00
function etIso(d) {
  const p = etParts(d);
  const off = etOffsetMinutes(d);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second +
    sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
}
function etDate(d) { const p = etParts(d); return p.year + '-' + p.month + '-' + p.day; }
// Midnight ET at the start of a YYYY-MM-DD date, as a Date.
function etMidnight(ymd) {
  const [y, m, dd] = ymd.split('-').map(Number);
  let guess = new Date(Date.UTC(y, m - 1, dd, 5, 0, 0));
  for (let i = 0; i < 2; i++) {
    const off = etOffsetMinutes(guess);
    guess = new Date(Date.UTC(y, m - 1, dd, 0, 0, 0) - off * 60000);
  }
  return guess;
}

// Last Activity -> Date. Date-only values count from midnight ET of that day.
function parseActivity(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: etMidnight(s), dateOnly: true, ymd: s };
  const t = Date.parse(s);
  if (isNaN(t)) return null;
  return { date: new Date(t), dateOnly: false, ymd: etDate(new Date(t)) };
}

// Estimated Entered At for a STAGE change: Last Activity if it falls between the previous
// run and this one (by ET date for date-only values), else Detected At. Clamped to
// [previous run, detected] so an entry can never predate the run that still saw the old stage.
function estimateEntered(lastActivityRaw, prevRunAt, detectedAt) {
  const act = parseActivity(lastActivityRaw);
  if (!act || !prevRunAt) return { at: detectedAt, source: 'detected' };
  const lo = etDate(prevRunAt), hi = etDate(detectedAt);
  const inWindow = act.dateOnly
    ? (act.ymd >= lo && act.ymd <= hi)
    : (act.date.getTime() >= prevRunAt.getTime() && act.date.getTime() <= detectedAt.getTime());
  if (!inWindow) return { at: detectedAt, source: 'detected' };
  const t = Math.min(Math.max(act.date.getTime(), prevRunAt.getTime()), detectedAt.getTime());
  return { at: new Date(t), source: 'last_activity' };
}

// ---- snapshot from Notion pages ------------------------------------------
function snapshotFromNotionPages(pages, normalizeReqType) {
  const rows = [];
  pages.forEach(pg => {
    const pr = pg.properties || {};
    const stage = pr['Stage'] && pr['Stage'].select ? pr['Stage'].select.name : null;
    const status = pr['Detailed Req Status'] && pr['Detailed Req Status'].select ? pr['Detailed Req Status'].select.name : null;
    const rt = pr['Req Type'] && pr['Req Type'].select ? pr['Req Type'].select.name : null;
    const rid = pr['Requisition ID'];
    const reqId = rid ? ((rid.rich_text && rid.rich_text[0] && (rid.rich_text[0].plain_text || (rid.rich_text[0].text && rid.rich_text[0].text.content))) || (rid.number != null ? String(rid.number) : '')) : '';
    const own = pr['Owner'] && pr['Owner'].people && pr['Owner'].people[0];
    const la = pr['Last Activity'] && pr['Last Activity'].date ? pr['Last Activity'].date.start : null;
    if (!pg.id) return;
    rows.push({
      pageId: pg.id,
      reqId: reqId || '',
      reqType: (normalizeReqType ? normalizeReqType(rt) : rt) || '',
      owner: own ? (own.name || (own.person && own.person.email) || '') : '',
      stage: stage || '',
      paused: status === 'Paused',
      lastActivity: la || ''
    });
  });
  return rows;
}

// ---- storage --------------------------------------------------------------
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
function writeJson(file, obj) { fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n'); }
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}

// ---- change detection -----------------------------------------------------
function diffRows(snapshot, state, ctx) {
  const out = [];
  const { detectedAt, prevRunAt, runId, isBaseline } = ctx;
  snapshot.forEach(cur => {
    const prev = state.pages[cur.pageId];
    const base = {
      pageId: cur.pageId, reqId: cur.reqId, reqType: cur.reqType, owner: cur.owner,
      detectedAt: etIso(detectedAt), runId
    };
    if (isBaseline) {
      out.push({ ...base, fromStage: '', toStage: cur.stage, fromPaused: '', toPaused: cur.paused,
        estimatedEnteredAt: etIso(detectedAt), flags: ['baseline'] });
      return;
    }
    if (!prev) {
      out.push({ ...base, fromStage: '', toStage: cur.stage, fromPaused: '', toPaused: cur.paused,
        estimatedEnteredAt: etIso(detectedAt), flags: ['new'] });
      return;
    }
    const stageChanged = prev.stage !== cur.stage;
    const pauseChanged = !!prev.paused !== !!cur.paused;
    if (!stageChanged && !pauseChanged) return;
    const flags = [];
    let entered = detectedAt;
    if (stageChanged) {
      const e = estimateEntered(cur.lastActivity, prevRunAt, detectedAt);
      entered = e.at;
      const a = STAGE_ORDER.indexOf(prev.stage), b = STAGE_ORDER.indexOf(cur.stage);
      if (a >= 0 && b >= 0 && b < a) flags.push('backward');
    }
    if (pauseChanged) flags.push(cur.paused ? 'pause' : 'resume');
    out.push({ ...base, fromStage: prev.stage, toStage: cur.stage, fromPaused: !!prev.paused, toPaused: !!cur.paused,
      estimatedEnteredAt: etIso(entered), flags });
  });
  return out;
}

// ---- durations ------------------------------------------------------------
// Replays the change log per page. A stay counts only if it started after go-live (it was
// opened by a non-baseline row) and has ended. Paused intervals are subtracted.
function computeStays(log, countFromMs) {
  countFromMs = countFromMs || -Infinity;
  const byPage = {};
  log.forEach((r, i) => { (byPage[r.pageId] = byPage[r.pageId] || []).push({ ...r, _i: i }); });
  const stays = [];
  Object.keys(byPage).forEach(pid => {
    const evs = byPage[pid].sort((a, b) => a._i - b._i);
    let open = null;
    let lastT = -Infinity;
    evs.forEach(ev => {
      let t = Date.parse(ev.estimatedEnteredAt);
      if (isNaN(t)) t = Date.parse(ev.detectedAt);
      if (t < lastT) t = lastT; // keep the replay monotonic
      lastT = t;
      const flags = ev.flags || [];
      const isBaseline = flags.indexOf('baseline') >= 0;
      const stageChanged = !isBaseline && ev.fromStage !== ev.toStage;
      if (isBaseline) {
        open = { stage: ev.toStage, start: t, counted: false, pausedMs: 0, pausedSince: ev.toPaused ? t : null, ev };
        return;
      }
      if (!open) { // first time we hear of this page (flag "new")
        open = { stage: ev.toStage, start: t, counted: true, pausedMs: 0, pausedSince: ev.toPaused ? t : null, ev };
        return;
      }
      if (stageChanged) {
        if (open.counted && open.start >= countFromMs) {
          let pausedMs = open.pausedMs + (open.pausedSince != null ? Math.max(0, t - open.pausedSince) : 0);
          const total = Math.max(0, t - open.start);
          pausedMs = Math.min(pausedMs, total);
          stays.push({
            pageId: pid, reqId: ev.reqId, reqType: ev.reqType, owner: ev.owner, stage: open.stage,
            start: new Date(open.start).toISOString(), end: new Date(t).toISOString(),
            activeDays: (total - pausedMs) / DAY_MS, pausedDays: pausedMs / DAY_MS
          });
        }
        open = { stage: ev.toStage, start: t, counted: true, pausedMs: 0, pausedSince: ev.toPaused ? t : null, ev };
      } else if (ev.toPaused && open.pausedSince == null) {
        open.pausedSince = t;
      } else if (!ev.toPaused && open.pausedSince != null) {
        open.pausedMs += Math.max(0, t - open.pausedSince);
        open.pausedSince = null;
      }
    });
  });
  return stays;
}

function median(a) {
  const s = a.slice().sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const r1 = n => Math.round(n * 10) / 10;

// Aggregates for stays that ENDED within the last WINDOW_DAYS, Active-type reqs only.
function aggregate(stays, now) {
  const cutoff = now.getTime() - WINDOW_DAYS * DAY_MS;
  const by = {};
  stays.forEach(s => {
    if (s.reqType !== 'Active') return;
    if (CHART_STAGES.indexOf(s.stage) < 0) return;
    if (Date.parse(s.end) < cutoff) return;
    (by[s.stage] = by[s.stage] || []).push(s.activeDays);
  });
  return CHART_STAGES.filter(st => by[st] && by[st].length).map(st => ({
    label: st,
    count: by[st].length,
    medianDays: r1(median(by[st])),
    avgDays: r1(by[st].reduce((x, y) => x + y, 0) / by[st].length)
  }));
}

function staysCsv(stays) {
  const esc = v => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const head = ['Page ID', 'Req ID', 'Req Type', 'Owner', 'Stage', 'Entered (UTC)', 'Left (UTC)', 'Active Days (paused excluded)', 'Paused Days'];
  return [head.join(',')].concat(stays.map(s => [s.pageId, s.reqId, s.reqType, s.owner, s.stage, s.start, s.end, r1(s.activeDays), r1(s.pausedDays)].map(esc).join(','))).join('\n') + '\n';
}

// ---- main entry -----------------------------------------------------------
// Returns the public aggregate block for data.json, or null when logging is unavailable.
function run(snapshot, opts) {
  opts = opts || {};
  const dir = opts.dir || process.env.HISTORY_DIR;
  if (!dir || !fs.existsSync(dir)) { console.log('Stage history: HISTORY_DIR not available, skipping.'); return null; }
  const now = opts.now || new Date();
  const runId = opts.runId || process.env.GITHUB_RUN_ID || ('local-' + now.getTime());

  const stateFile = path.join(dir, 'state.json');
  const metaFile = path.join(dir, 'meta.json');
  const logFile = path.join(dir, 'stage_changes.jsonl');

  const state = readJson(stateFile, null) || { lastRunAt: null, pages: {} };
  const meta = readJson(metaFile, null);
  const isBaseline = !meta;

  // Guard against a failed or partial Notion query wiping or faking changes.
  const known = Object.keys(state.pages).length;
  if (!snapshot.length || (!isBaseline && snapshot.length < known * 0.5)) {
    console.log('Stage history: snapshot looks incomplete (' + snapshot.length + ' rows vs ' + known + ' known), skipping this run.');
    return null;
  }

  const prevRunAt = state.lastRunAt ? new Date(state.lastRunAt) : null;
  const rows = diffRows(snapshot, state, { detectedAt: now, prevRunAt, runId, isBaseline });

  if (rows.length) {
    fs.appendFileSync(logFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  snapshot.forEach(cur => { state.pages[cur.pageId] = { stage: cur.stage, paused: cur.paused, reqId: cur.reqId }; });
  state.lastRunAt = now.toISOString();
  writeJson(stateFile, state);

  let goLive = meta;
  if (isBaseline) {
    goLive = { goLiveAt: now.toISOString(), goLiveDate: etDate(now), baselineRunId: runId, baselineRows: rows.length };
    writeJson(metaFile, goLive);
  }

  // Optional meta.countFromAt: only stays that start on or after it are counted (e.g. after a break).
  const countFromMs = goLive.countFromAt ? Date.parse(goLive.countFromAt) : -Infinity;
  const shownDate = goLive.countFromDate || goLive.goLiveDate;
  const stays = computeStays(readJsonl(logFile), countFromMs);
  const stages = aggregate(stays, now);
  fs.writeFileSync(path.join(dir, 'stay_durations.csv'), staysCsv(stays));
  const summary = {
    generatedAt: etIso(now), goLiveDate: shownDate, windowDays: WINDOW_DAYS,
    completedStaysAllTime: stays.length, stages
  };
  writeJson(path.join(dir, 'summary.json'), summary);

  console.log('Stage history: ' + (isBaseline ? 'baseline of ' + rows.length + ' rows written (go-live ' + goLive.goLiveDate + ')' : rows.length + ' change row(s)') +
    '; ' + stays.length + ' completed stay(s) logged in total.');

  // Public block: aggregates only.
  return { goLiveDate: shownDate, windowDays: WINDOW_DAYS, generatedAt: now.toISOString(), stages };
}

module.exports = { run, snapshotFromNotionPages, diffRows, computeStays, aggregate, estimateEntered, etIso, etDate, CHART_STAGES };
