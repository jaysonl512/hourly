'use strict';

/*
 * Hourly — time tracker + monthly bill progress.
 *
 * Timing accuracy: the clock never counts ticks. Every start / pause / resume
 * stores a wall-clock timestamp (Date.now()), and elapsed time is always
 * computed from those timestamps. Refreshing, closing the tab, sleeping the
 * laptop or background-tab throttling cannot make it drift or lose time.
 *
 * All data lives in localStorage under STORAGE_KEY.
 */

const STORAGE_KEY = 'hourly-tracker:v1';
const DEFAULT_CAD_USD = 0.72;
const HOUR = 3600e3;
const MINUTE = 60e3;
/** Pay is on whole minutes only: leftover seconds are shown but not paid. */
const billableMs = (ms) => Math.floor(Math.max(0, ms) / MINUTE) * MINUTE;

// ---------- State ----------

function blankState() {
  return {
    version: 1,
    projects: [],          // {id, name, rate}
    bills: [],             // recurring costs {id, name, amount, currency, kind: 'bill'|'estimate', category, dueDay}
    oneOffs: [],           // {id, name, amount, currency, month: '2026-11'} costs for one month only
    income: [],            // {id, name, amount, currency, recurring, month} other income, after tax
    entries: [],           // {id, projectId, projectName, rate, desc, segments: [{start, end}]}
    outside: {},           // {'2026-11': 1234.56} earned outside the app, per month (stored in USD)
    dailyGoals: {},        // {'2026-11-25': 212.4} each weekday's goal, as it stood that day
    daysOff: {},           // {'2026-11-26': true} weekdays taken off (no goal)
    timer: null,           // {projectName, rate, desc, segments: [{start, end|null}]}
    settings: { allocation: 'smallest', taxEnabled: false, taxRate: 25, baseCurrency: 'USD' },
    fx: { rate: DEFAULT_CAD_USD, date: null, fetchedOn: null },
  };
}

let storageOk = true;

function load() {
  const base = blankState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return base;
    const s = JSON.parse(raw);
    if (!s || s.version !== 1) return base;
    return {
      ...base, ...s,
      settings: { ...base.settings, ...(s.settings || {}) },
      fx: { ...base.fx, ...(s.fx || {}) },
      outside: s.outside || {},
    };
  } catch (e) {
    return base;
  }
}

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(S));
    storageOk = true;
  } catch (e) {
    storageOk = false;
  }
  $('storage-warning').hidden = storageOk;
}

let S = load();
let viewMonth = monthKey(Date.now());

// ---------- Helpers ----------

const $ = (id) => document.getElementById(id);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
// ---------- Currency ----------
//
// The earnings currency (Settings) is what hourly rates are in and what every
// total is shown in. Anything in the other currency is converted at the day's
// rate. S.fx.rate is always CAD -> USD.

const BASE = () => S.settings.baseCurrency || 'USD';
const fmtCache = {};
const formatter = (cur) => {
  const loc = BASE() === 'CAD' ? 'en-CA' : 'en-US'; // home currency shows as "$", the other as "CA$" / "US$"
  return (fmtCache[cur + loc] ||= new Intl.NumberFormat(loc, { style: 'currency', currency: cur }));
};
/** Format an amount that's in the earnings currency. */
const money = (n) => formatter(BASE()).format(Math.round(n * 100) / 100 || 0);
/** Format an amount in a specific currency, e.g. "CA$65.00". */
const moneyIn = (n, cur) => formatter(cur).format(n);
/** Convert an amount in `cur` to the earnings currency. */
function toBase(amount, cur = 'USD') {
  if (cur === BASE()) return amount;
  return cur === 'CAD' ? amount * S.fx.rate : amount / S.fx.rate;
}
/** Convert an amount in the earnings currency to `cur`. */
function fromBase(amount, cur = 'USD') {
  if (cur === BASE()) return amount;
  return cur === 'CAD' ? amount / S.fx.rate : amount * S.fx.rate;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function monthKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}
function shiftMonth(key, delta) {
  const [y, m] = key.split('-').map(Number);
  return monthKey(new Date(y, m - 1 + delta, 1).getTime());
}
function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}
function localDateStr(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((v) => String(v).padStart(2, '0')).join(':');
}
function fmtHours(ms) {
  const m = Math.floor(ms / 60000);
  return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm';
}
function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
function dayLabel(ts) {
  const today = localDateStr();
  const yest = localDateStr(Date.now() - 86400e3);
  const k = localDateStr(ts);
  if (k === today) return 'Today';
  if (k === yest) return 'Yesterday';
  return new Date(ts).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
// Timestamp -> "YYYY-MM-DDTHH:MM:SS" in local time (used in the CSV export)
function toLocalInput(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const segMs = (seg, now = Date.now()) => (seg.end ?? now) - seg.start;
const entryMs = (e) => e.segments.reduce((a, s) => a + segMs(s), 0);
const entryStart = (e) => Math.min(...e.segments.map((s) => s.start));
const entryEnd = (e) => Math.max(...e.segments.map((s) => s.end));
const entryBillableMs = (e) => billableMs(entryMs(e));
const entryGross = (e) => toBase((entryBillableMs(e) / HOUR) * e.rate, e.currency || 'USD');

function projectById(id) { return S.projects.find((p) => p.id === id); }
function projectByName(name) {
  const n = name.trim().toLowerCase();
  return n ? S.projects.find((p) => p.name.toLowerCase() === n) : undefined;
}
function entryProjectName(e) { return projectById(e.projectId)?.name || e.projectName || 'No project'; }

/** Find or create a project and remember the rate as its latest. */
function upsertProject(name, rate) {
  name = name.trim();
  if (!name) return null;
  let p = projectByName(name);
  if (!p) { p = { id: uid(), name, rate, currency: BASE() }; S.projects.push(p); }
  else if (Number.isFinite(rate)) { p.rate = rate; p.currency = BASE(); }
  return p;
}

/** A project's saved rate in the earnings currency (converted if it was saved in the other one). */
function projectRate(p) {
  return Math.round(toBase(p.rate, p.currency || 'USD') * 100) / 100;
}

/** Net = what counts toward bills, after the optional tax set-aside. */
function toNet(gross) {
  const st = S.settings;
  return st.taxEnabled ? gross * (1 - Math.min(90, Math.max(0, st.taxRate || 0)) / 100) : gross;
}
/** A bill / expense / income item's amount in the earnings currency. */
const itemBase = (b) => toBase(b.amount, b.currency);

// ---------- Timer ----------

const timerRunning = () => !!S.timer && S.timer.segments.some((s) => s.end == null);
const timerMs = () => (S.timer ? S.timer.segments.reduce((a, s) => a + segMs(s), 0) : 0);
function currentRate() { const r = parseFloat($('t-rate').value); return Number.isFinite(r) && r >= 0 ? r : 0; }

function timerGo() {
  const now = Date.now();
  if (!S.timer) {
    S.timer = {
      projectName: $('t-project').value.trim(),
      rate: currentRate(),
      currency: BASE(),
      desc: '',
      segments: [{ start: now, end: null }],
    };
  } else if (timerRunning()) {
    S.timer.segments.find((s) => s.end == null).end = now; // pause
  } else {
    S.timer.segments.push({ start: now, end: null }); // resume
  }
  save();
  renderAll();
}

function timerStop() {
  if (!S.timer) return;
  const now = Date.now();
  S.timer.segments.forEach((s) => { if (s.end == null) s.end = now; });
  const t = S.timer;
  const segments = t.segments.filter((s) => s.end > s.start);
  S.timer = null;
  if (segments.length) {
    const p = upsertProject(t.projectName, t.rate);
    S.entries.push({ id: uid(), projectId: p?.id || null, projectName: p?.name || '', rate: t.rate, currency: t.currency || BASE(), desc: t.desc, segments });
  }
  viewMonth = monthKey(now);
  save();
  renderAll();
}

function timerDiscard() {
  if (!S.timer) return;
  const prev = S.timer;
  S.timer = null;
  save();
  renderAll();
  toast('Timer discarded', () => { S.timer = prev; save(); syncTimerInputs(); renderAll(); });
}

/** Keep the timer's project and rate in sync with the inputs while it exists. */
function onTimerInput() {
  if (!S.timer) return;
  S.timer.projectName = $('t-project').value.trim();
  S.timer.rate = currentRate();
  save();
  renderTick();
}

/** Raise or lower the timer's hourly rate by exactly `delta` (typed cents are kept). */
function stepRate(delta) {
  const cur = parseFloat($('t-rate').value) || 0;
  const next = Math.max(0, Math.round((cur + delta) * 100) / 100);
  $('t-rate').value = Number.isInteger(next) ? String(next) : next.toFixed(2);
  onTimerInput();
  renderDaily();
}

/** Labels that name the earnings currency. */
function applyCurrencyLabels() {
  const b = BASE();
  $('rate-wrap').title = `Hourly rate (${b})`;
  $('t-rate').setAttribute('aria-label', `Hourly rate in ${b}`);
}

function syncTimerInputs() {
  if (!S.timer) return;
  $('t-project').value = S.timer.projectName || '';
  $('t-rate').value = S.timer.rate;
}

// ---------- Rendering ----------

function renderTick() {
  const ms = timerMs();
  const running = timerRunning();
  const card = $('timer-card');
  card.classList.toggle('running', running);
  card.classList.toggle('paused', !!S.timer && !running);
  $('clock').textContent = fmtClock(ms);
  $('t-earn').textContent = money(toBase((billableMs(ms) / HOUR) * (S.timer ? S.timer.rate : currentRate()), S.timer?.currency || BASE()));
  $('t-state').hidden = !S.timer || running;
  document.title = S.timer ? `${running ? '▶' : '❚❚'} ${fmtClock(ms)} · Hourly` : 'Hourly';
}

function renderTimerButtons() {
  const running = timerRunning();
  $('t-go').textContent = !S.timer ? 'Start' : running ? 'Pause' : 'Resume';
  $('t-stop').hidden = !S.timer;
  $('t-discard').hidden = !S.timer;
}

/** Earnings for a month. With `beforeTs`, only entries started before then (used for "today"). */
function monthGross(key, beforeTs = Infinity) {
  let g = 0, ms = 0;
  for (const e of S.entries) {
    const st = entryStart(e);
    if (monthKey(st) === key && st < beforeTs) { g += entryGross(e); ms += entryMs(e); }
  }
  if (S.timer) {
    const st = S.timer.segments[0].start;
    if (monthKey(st) === key && st < beforeTs) { const t = timerMs(); ms += t; g += toBase((billableMs(t) / HOUR) * S.timer.rate, S.timer.currency || 'USD'); }
  }
  return { gross: g, ms, outside: toBase(S.outside[key] || 0, 'USD') };
}

function startOfToday() { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); }
/** Everything to cover in a month (recurring bills and estimates, plus that month's one-offs), in the earnings currency, smallest first. */
function costItems(key = monthKey(Date.now())) {
  return [
    ...S.bills.map((b) => ({ ...b, kind: b.kind || 'bill' })),
    ...S.oneOffs.filter((o) => o.month === key).map((o) => ({ ...o, kind: 'oneoff' })),
  ]
    .filter((b) => b.amount > 0)
    .map((b) => ({ ...b, base: itemBase(b) }))
    .sort((a, b) => a.base - b.base);
}
/** Other income for a month in the earnings currency. Treated as already after tax. */
const monthIncome = (key) => S.income.filter((i) => i.amount > 0 && (i.recurring || i.month === key)).reduce((a, i) => a + itemBase(i), 0);
const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'));
const isDone = (put, b) => b.base <= 0 || put >= b.base - 0.005;

/** Amount put toward each bill (keyed by id) out of `net` dollars. `bills` must be sorted smallest first. */
function allocate(net, bills) {
  const total = bills.reduce((a, b) => a + b.base, 0);
  const out = {};
  let left = Math.max(0, net);
  for (const b of bills) {
    let put;
    if (S.settings.allocation === 'smallest') { put = Math.min(left, b.base); left -= put; }
    else put = total > 0 ? Math.min(b.base, Math.max(0, net) * (b.base / total)) : 0;
    out[b.id] = Math.max(0, put);
  }
  return out;
}

/** What today's work did: earnings, and how much went to each bill. */
function todayBreakdown(bills) {
  const cur = monthKey(Date.now());
  const all = monthGross(cur);
  const before = monthGross(cur, startOfToday());
  const total = bills.reduce((a, b) => a + b.base, 0);
  const income = monthIncome(cur);
  const netAll = toNet(all.gross + all.outside) + income;
  const netBefore = toNet(before.gross + all.outside) + income;
  const putAll = allocate(netAll, bills);
  const putBefore = allocate(netBefore, bills);
  const perBill = {};
  for (const b of bills) {
    const diff = putAll[b.id] - putBefore[b.id];
    if (diff > 0.004) perBill[b.id] = { base: diff, finished: isDone(putAll[b.id], b) && !isDone(putBefore[b.id], b) };
  }
  return {
    gross: all.gross - before.gross,
    ms: all.ms - before.ms,
    perBill,
    putAll,
    extra: Math.max(0, netAll - total) - Math.max(0, netBefore - total),
  };
}

// ---------- Daily goal ----------
//
// Weekdays (Mon–Fri) get a goal; weekends don't (anything earned is extra).
// Goal = monthly costs still uncovered at the start of today ÷ workdays left in the
// month, including today. Today's own earnings don't move today's goal, so it
// stays put while you work; beating it lowers tomorrow's, falling short raises it.

const isWeekday = (ts) => { const d = new Date(ts).getDay(); return d >= 1 && d <= 5; };
const isDayOff = (ts) => !!S.daysOff[localDateStr(ts)];
/** A workday is a weekday you haven't taken off. Only workdays get a goal. */
const isWorkday = (ts) => isWeekday(ts) && !isDayOff(ts);

/** Weekdays from the day of `ts` through the end of its month, including that day. */
function workdaysLeftInMonth(ts) {
  const d = new Date(ts);
  d.setHours(12, 0, 0, 0);
  const m = d.getMonth();
  let n = 0;
  while (d.getMonth() === m) { if (isWorkday(d.getTime())) n++; d.setDate(d.getDate() + 1); }
  return n;
}

/** Gross earnings needed to end up with `net` after the optional tax set-aside. */
const grossFromNet = (net) => (S.settings.taxEnabled ? net / (1 - Math.min(90, Math.max(0, S.settings.taxRate || 0)) / 100) : net);

function dailyGoal(bills) {
  const now = Date.now();
  const total = bills.reduce((a, b) => a + b.base, 0);
  const before = monthGross(monthKey(now), startOfToday());
  const remaining = Math.max(0, total - toNet(before.gross + before.outside) - monthIncome(monthKey(now)));

  const workday = isWorkday(now);
  const daysLeft = workdaysLeftInMonth(now);
  const target = workday && daysLeft > 0 ? grossFromNet(remaining / daysLeft) : 0;
  const income = monthIncome(monthKey(now));
  const earnedBefore = toNet(before.gross + before.outside);
  return { total, income, earnedBefore, remaining, workday, dayOff: isWeekday(now) && isDayOff(now), daysLeft, target };
}

/**
 * Average hourly rate you actually earned (paid earnings ÷ paid hours) this month.
 * Falls back to last month, then to the timer's rate, when there's no history yet.
 */
function averageRate() {
  // Tracked hourly work only: other income and outside earnings have no hours, so they're left out.
  const calc = (key) => {
    let earned = 0, ms = 0;
    for (const e of S.entries) if (monthKey(entryStart(e)) === key) { earned += entryGross(e); ms += entryBillableMs(e); }
    return ms >= MINUTE && earned > 0 ? { rate: earned / (ms / HOUR), earned, ms } : null;
  };
  const name = (key, style) => new Date(+key.slice(0, 4), +key.slice(5) - 1, 1).toLocaleDateString(undefined, { month: style });
  const cur = monthKey(Date.now());
  const prev = shiftMonth(cur, -1);
  const a = calc(cur);
  if (a) return { ...a, source: 'month', month: name(cur, 'long'), short: 'avg.' };
  const b = calc(prev);
  if (b) return { ...b, source: 'prev', month: name(prev, 'long'), short: `${name(prev, 'short')} avg.` };
  const r = S.timer ? S.timer.rate : currentRate();
  return r > 0 ? { rate: r, source: 'rate', short: 'project rate' } : null;
}

/** Work time needed to earn `amount` at `rate`, rounded up to the whole minute (pay is per whole minute). */
const timeToEarn = (amount, rate) => Math.ceil(((amount / rate) * HOUR) / MINUTE) * MINUTE;

/** Save today's goal so history shows the goal you had that day. Only writes when it changes. */
function recordGoal(goal) {
  if (!goal.workday || goal.total <= 0) return;
  const k = localDateStr();
  const v = Math.round(fromBase(goal.target, 'USD') * 100) / 100; // stored in USD
  if (S.dailyGoals[k] !== v) { S.dailyGoals[k] = v; save(); }
}

/** Small grey amount in the item's own currency, shown when it differs from the earnings currency. */
const cadNote = (baseAmt, b, cls = 'cad-inline') => (b.currency && b.currency !== BASE() ? `<span class="${cls}">${esc(moneyIn(fromBase(baseAmt, b.currency), b.currency))}</span>` : '');

// ---------- Today's progress (dashboard card) ----------
//
// Updates fixed elements in place (no re-render), so the card never jumps
// between states and can refresh every second while the timer runs.

/** Earnings and time logged today (including a running timer). */
function todayTotals() {
  const cur = monthKey(Date.now());
  const all = monthGross(cur);
  const before = monthGross(cur, startOfToday());
  return { gross: all.gross - before.gross, ms: all.ms - before.ms };
}

function setBar(el, bluePct, greenPct) {
  el.children[0].style.width = bluePct + '%';
  el.children[1].style.width = greenPct + '%';
  el.classList.toggle('has-today', greenPct > 0 && bluePct > 0);
}

function renderDaily() {
  const items = costItems();
  const goal = dailyGoal(items);
  recordGoal(goal);
  const { gross: earned, ms } = todayTotals();
  const avg = averageRate();
  const hasGoal = items.length > 0 && goal.workday && goal.target > 0;

  $('d-earned').textContent = money(earned);
  $('d-hours').textContent = ms > 0 ? ` · ${fmtHours(ms)}` : '';
  $('d-target').textContent = hasGoal ? ` / ${money(goal.target)}` : '';
  const right = $('d-right-value');

  if (hasGoal) {
    const reached = earned >= goal.target - 0.004;
    const surplus = Math.max(0, earned - goal.target);
    const scale = Math.max(earned, goal.target);
    setBar($('d-bar'), (Math.min(earned, goal.target) / scale) * 100, (surplus / scale) * 100);
    if (reached) {
      $('d-right-label').textContent = 'Surplus earned';
      right.textContent = '+' + money(surplus);
      right.className = 'd-value good';
      $('d-foot-left').innerHTML = '<span class="goal-hit">✓ Daily goal reached</span>';
      $('d-foot-right').textContent = 'Now earning surplus';
    } else {
      const left = goal.target - earned;
      $('d-right-label').textContent = 'Est. work remaining';
      right.textContent = avg ? fmtHours(timeToEarn(left, avg.rate)) : '–';
      right.className = 'd-value';
      $('d-foot-left').textContent = `${money(left)} left to earn`;
      $('d-foot-right').textContent = avg ? `Based on ${money(avg.rate)}/hr ${avg.short}` : 'Set an hourly rate to estimate time';
    }
  } else {
    // No goal today (weekend, day off, costs covered, or no costs yet): everything is extra.
    setBar($('d-bar'), 0, earned > 0 ? 100 : 0);
    $('d-right-label').textContent = 'Extra earned';
    right.textContent = '+' + money(earned);
    right.className = earned > 0 ? 'd-value good' : 'd-value';
    $('d-foot-left').textContent = !items.length ? 'Add monthly costs to set a daily goal'
      : goal.dayOff ? 'Day off · no goal today'
      : !goal.workday ? 'Weekend · no goal today'
      : `${monthLabel(monthKey(Date.now())).split(' ')[0]} costs are covered`;
    $('d-foot-right').textContent = 'Everything you earn is extra';
  }
  renderGoalDetails(goal, hasGoal, earned, avg);
}

/** The ⓘ popover: how today's goal and the time estimate are worked out. */
function renderGoalDetails(goal, hasGoal, earned, avg) {
  const month = monthLabel(monthKey(Date.now())).split(' ')[0];
  const row = (k, v, sub) => `<div><dt>${k}</dt><dd>${v}</dd>${sub ? `<p>${sub}</p>` : ''}</div>`;
  const rows = [];
  const parts = [`${money(goal.total)} costs`];
  if (goal.income > 0) parts.push(`${money(goal.income)} other income`);
  if (goal.earnedBefore > 0) parts.push(`${money(goal.earnedBefore)} earned before today`);
  rows.push(row(`Left to cover in ${month}`, money(goal.remaining), parts.join(' − ')));
  rows.push(row('Workdays left, incl. today', String(goal.daysLeft), 'Monday to Friday, minus days off'));
  if (hasGoal) {
    const tax = S.settings.taxEnabled ? `, then grossed up for your ${S.settings.taxRate}% tax set-aside` : '';
    rows.push(row("Today's goal", money(goal.target), `${money(goal.remaining)} ÷ ${goal.daysLeft}${tax}. It stays the same while you work; tomorrow's goal adjusts to what you earn today.`));
  }
  if (avg) {
    const sub = avg.source === 'rate' ? 'Not enough logged time yet, so this uses the rate above.'
      : `${money(avg.earned)} earned ÷ ${fmtHours(avg.ms)} logged in ${avg.month}. Other income isn't included.`;
    rows.push(row('Average hourly rate', `${money(avg.rate)}/hr`, sub));
    if (hasGoal && earned < goal.target - 0.004) {
      rows.push(row('Est. work remaining', fmtHours(timeToEarn(goal.target - earned, avg.rate)), `${money(goal.target - earned)} left ÷ ${money(avg.rate)}/hr, rounded up to the minute`));
    }
  }
  $('d-pop-list').innerHTML = rows.join('');
}

function toggleGoalDetails(open) {
  const pop = $('d-pop');
  const show = open ?? pop.hidden;
  pop.hidden = !show;
  $('d-info').setAttribute('aria-expanded', String(show));
}

function renderBills() {
  const isCurrent = viewMonth === monthKey(Date.now());
  $('m-label').textContent = monthLabel(viewMonth);
  const lastMonth = shiftMonth(monthKey(Date.now()), 12);
  $('m-next').disabled = viewMonth >= lastMonth;
  $('m-next').style.visibility = viewMonth >= lastMonth ? 'hidden' : 'visible';

  // The Today card is always about this month; the list below follows the month you're viewing.
  const curItems = costItems();
  const today = todayBreakdown(curItems);
  renderDaily();

  const bills = isCurrent ? curItems : costItems(viewMonth);
  const { gross, ms, outside } = monthGross(viewMonth);
  const totalGross = gross + outside;
  const income = monthIncome(viewMonth);
  const net = toNet(totalGross) + income; // money available for costs
  const total = bills.reduce((a, b) => a + b.base, 0);
  const extra = Math.max(0, net - total);
  const tax = S.settings.taxEnabled;

  const stats = [
    { k: tax ? 'Earned (before tax)' : 'Earned', v: money(totalGross) },
    { k: 'Hours logged', v: fmtHours(ms) },
  ];
  if (tax) stats.push({ k: `After ${S.settings.taxRate}% set-aside`, v: money(toNet(totalGross)) });
  if (total > 0) {
    stats.push(extra > 0
      ? { k: 'Extra beyond costs', v: '+' + money(extra), cls: 'good' }
      : { k: 'Left to cover', v: money(total - net) });
  }
  $('stats').innerHTML = stats.map((s) => `<div class="stat ${s.cls || ''}"><div class="k">${esc(s.k)}</div><div class="v">${esc(s.v)}</div></div>`).join('');

  const pct = total > 0 ? Math.min(100, (net / total) * 100) : 0;
  const big = $('big-bar');
  const bigDone = total > 0 && net >= total;
  const todayToBills = isCurrent && !bigDone ? Object.values(today.perBill).reduce((a, t) => a + t.base, 0) : 0;
  const pctToday = total > 0 ? (todayToBills / total) * 100 : 0;
  big.children[0].style.width = Math.max(0, pct - pctToday) + '%';
  big.children[1].style.width = pctToday + '%';
  big.classList.toggle('has-today', pctToday > 0);
  big.classList.toggle('done', bigDone);
  big.hidden = total === 0;
  $('big-caption').textContent = '';

  const monthName = new Date(+viewMonth.slice(0, 4), +viewMonth.slice(5) - 1, 1).toLocaleDateString(undefined, { month: 'long' });
  const puts = allocate(net, bills);
  // Unfinished first (smallest first), paid off at the bottom.
  const rows = bills.map((b) => ({ b, put: puts[b.id], done: isDone(puts[b.id], b) }))
    .sort((x, y) => (x.done - y.done) || (x.b.base - y.b.base));
  const paidOff = rows.filter((r) => r.done).length;
  if (total > 0) {
    $('big-caption').textContent = `${money(Math.min(net, total))} of ${money(total)} covered · ${paidOff} of ${rows.length} paid off`
      + (income > 0 ? ` · includes ${money(income)} other income` : '')
      + (extra > 0 ? ` · ${money(extra)} extra` : '');
  }

  const rowHtml = ({ b, put, done }) => {
    // Blue = covered before today, green = added today (this month only).
    const tBase = !done && isCurrent && today.perBill[b.id] ? today.perBill[b.id].base : 0;
    const wToday = b.base > 0 ? (tBase / b.base) * 100 : 0;
    const wBefore = done ? 100 : b.base > 0 ? (Math.max(0, put - tBase) / b.base) * 100 : 100;
    const sub = done ? `${money(b.base)} · paid off` : `${money(put)} of ${money(b.base)}`;
    const t = isCurrent ? today.perBill[b.id] : null;
    const right = done
      ? '<span class="covered-label">Covered</span>'
      : `${money(b.base - put)} <span class="muted">to go</span>${cadNote(b.base - put, b, 'cad-sub')}`;
    const tag = b.kind === 'estimate' ? '<span class="kind-tag">Estimate</span>' : '';
    const due = b.kind === 'bill' && b.dueDay ? `<span class="due">due ${ordinal(b.dueDay)}</span>` : '';
    const kind = b.kind === 'oneoff' ? 'oneoff' : 'bill';
    return `<div class="bill-row tap ${done ? 'is-done' : ''}" role="button" tabindex="0" data-kind="${kind}" data-id="${b.id}" aria-label="Edit ${esc(b.name || 'item')}">
      <div class="bill-name"><div class="bn">${done ? '<span class="tick">✓</span>' : ''}${esc(b.name || 'Cost')}${tag}${due}</div><div class="bill-sub">${sub}</div></div>
      <div class="bar ${done ? 'done' : ''} ${wToday > 0 ? 'has-today' : ''}"><div style="width:${wBefore}%"></div><div class="today" style="width:${wToday}%"></div></div>
      <div class="bill-amt">${right}${t ? `<span class="today-tag">+${money(t.base)} today</span>` : ''}</div>
    </div>`;
  };
  const section = (title, totalLabel, addKind, addLabel, items, emptyText) => `
    <div class="cost-group">
      <div class="sec-head"><h3>${title}</h3><span class="sec-total">${totalLabel}</span></div>
      ${items.length ? items.join('') : `<p class="muted small sec-empty">${emptyText}</p>`}
      <button type="button" class="add-btn" data-add="${addKind}">+ ${addLabel}</button>
    </div>`;

  const recurring = rows.filter((r) => r.b.kind !== 'oneoff');
  const extras = rows.filter((r) => r.b.kind === 'oneoff');
  const sumBase = (list) => list.reduce((a, r) => a + r.b.base, 0);
  const incomeItems = S.income.filter((i) => i.amount > 0 && (i.recurring || i.month === viewMonth));
  let html = section('Monthly bills', recurring.length ? `${money(sumBase(recurring))}/mo` : '', 'bill', 'Add monthly bill',
    recurring.map(rowHtml), 'Rent, phone, insurance and anything else you pay every month.');
  html += section(`One-off expenses`, extras.length ? money(sumBase(extras)) : '', 'oneoff', 'Add one-off expense',
    extras.map(rowHtml), `Nothing planned for ${esc(monthName)} yet. Add one-time costs like a repair or a gift.`);
  if (incomeItems.length) {
    html += `<div class="cost-group">
      <div class="sec-head"><h3>Other income</h3><span class="sec-total">${money(income)}</span></div>
      ${incomeItems.map((i) => `<div class="income-row tap" role="button" tabindex="0" data-kind="income" data-id="${i.id}" aria-label="Edit ${esc(i.name || 'income')}">
        <span>${esc(i.name || 'Income')}<span class="due">${i.recurring ? 'every month' : 'this month only'}</span></span>
        <span class="income-amt">+${money(itemBase(i))}${cadNote(itemBase(i), i)}</span>
      </div>`).join('')}
      <button type="button" class="add-btn" data-add="income">+ Add other income</button>
    </div>`;
  }
  $('cost-sections').innerHTML = html;
  $('add-income').hidden = incomeItems.length > 0;

  const fx = S.fx;
  $('fx-note').textContent = [...bills, ...incomeItems].some((b) => b.currency !== BASE())
    ? `1 CAD = ${fx.rate.toFixed(4)} USD${fx.date ? ` · ${fxDateLabel(fx.date)}` : ' · default rate'}`
    : '';
}

// ---------- History (collapsible days and weeks) ----------
//
// This week: one collapsible group per day (today open by default).
// Earlier weeks: one collapsible group per week, with collapsible days inside.
// Open/closed choices are remembered per browser under UI_KEY.

const UI_KEY = 'hourly-tracker:ui';
let uiOpen = {};
try { uiOpen = JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch (e) { uiOpen = {}; }

/** Monday 00:00 of the week containing `ts`. */
function weekStart(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}
function weekLabel(startTs) {
  const end = new Date(startTs);
  end.setDate(end.getDate() + 6);
  const s = new Date(startTs);
  const sameMonth = s.getMonth() === end.getMonth();
  const a = s.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const b = end.toLocaleDateString(undefined, sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' });
  return `Week of ${a} – ${b}`;
}
const isOpen = (key, dflt) => (key in uiOpen ? uiOpen[key] : dflt);
const totals = (items) => `${fmtHours(items.reduce((a, e) => a + entryMs(e), 0))} · ${money(items.reduce((a, e) => a + entryGross(e), 0))}`;

function entryRow(e) {
  const blocks = e.segments.length;
  const meta = [
    e.desc ? esc(entryProjectName(e)) : '',
    `${fmtTime(entryStart(e))} – ${fmtTime(entryEnd(e))}`,
    `${(e.currency || 'USD') === BASE() ? money(e.rate) : moneyIn(e.rate, e.currency || 'USD')}/hr`,
    blocks > 1 ? `paused ${blocks - 1}×` : '',
  ].filter(Boolean).join(' · ');
  return `<div class="entry" data-id="${e.id}">
    <div><div class="t1">${esc(e.desc || entryProjectName(e))}</div><div class="t2">${meta}</div></div>
    <div class="dur">${fmtClock(entryMs(e))}${entryMs(e) % MINUTE >= 1000 ? `<span class="billed">${fmtHours(entryBillableMs(e))} billed</span>` : ''}</div>
    <div class="amt">${money(entryGross(e))}</div>
    <div class="acts">
      <button class="ghost" data-act="edit" aria-label="Edit entry">Edit</button>
      <button class="ghost danger-text" data-act="del" aria-label="Delete entry">Delete</button>
    </div>
  </div>`;
}

function groupBy(list, keyFn) {
  const m = new Map();
  for (const e of list) { const k = keyFn(e); if (!m.has(k)) m.set(k, []); m.get(k).push(e); }
  return m;
}

function goalBadge(dayKey, items) {
  if (S.daysOff[dayKey]) return '<span class="goal-badge">Day off</span>';
  const goal = S.dailyGoals[dayKey] > 0 ? toBase(S.dailyGoals[dayKey], 'USD') : 0;
  if (!(goal > 0)) return '';
  const earned = items.reduce((a, e) => a + entryGross(e), 0);
  return earned >= goal - 0.004
    ? `<span class="goal-badge hit" title="Goal that day: ${money(goal)}">✓ Goal</span>`
    : `<span class="goal-badge" title="Goal that day">Goal ${money(goal)}</span>`;
}

function dayGroup(dayKey, items) {
  const key = 'd:' + dayKey;
  const open = isOpen(key, dayKey === localDateStr());
  return `<details class="day-group" data-key="${key}" ${open ? 'open' : ''}>
    <summary class="day-head"><span class="chev" aria-hidden="true"></span><span class="lbl">${esc(dayLabel(entryStart(items[0])))}</span>${goalBadge(dayKey, items)}<span class="tot">${totals(items)}</span></summary>
    ${items.map(entryRow).join('')}
  </details>`;
}

function renderHistory() {
  const list = S.entries.filter((e) => monthKey(entryStart(e)) === viewMonth).sort((a, b) => entryStart(b) - entryStart(a));
  const outside = toBase(S.outside[viewMonth] || 0, 'USD');
  let html = '';

  if (!list.length && !outside) {
    html = `<div class="empty">No time logged in ${esc(monthLabel(viewMonth))}.</div>`;
  } else {
    const thisWeek = weekStart(Date.now());
    const weeks = groupBy(list, (e) => weekStart(entryStart(e)));
    for (const [ws, weekItems] of weeks) {
      const days = groupBy(weekItems, (e) => localDateStr(entryStart(e)));
      const daysHtml = [...days].map(([k, items]) => dayGroup(k, items)).join('');
      if (ws === thisWeek) {
        html += `<div class="week-label"><span>This week</span><span>${totals(weekItems)}</span></div>${daysHtml}`;
      } else {
        const key = 'w:' + localDateStr(ws);
        html += `<details class="week-group" data-key="${key}" ${isOpen(key, false) ? 'open' : ''}>
          <summary class="week-head"><span class="chev" aria-hidden="true"></span><span class="lbl">${esc(weekLabel(ws))}</span><span class="tot">${totals(weekItems)}</span></summary>
          <div class="week-days">${daysHtml}</div>
        </details>`;
      }
    }
    if (outside) {
      html += `<div class="extra-line"><span>Outside earnings added for ${esc(monthLabel(viewMonth))}</span><span><b>${money(outside)}</b> <button class="ghost small-btn" id="hist-edit-outside">Edit</button></span></div>`;
    }
  }
  $('history').innerHTML = html;
  $('history').querySelectorAll('details[data-key]').forEach((d) => {
    let shown = d.open;
    d.addEventListener('toggle', () => {
      // Browsers fire "toggle" for groups rendered open; only save real changes.
      if (d.open === shown) return;
      shown = d.open;
      uiOpen[d.dataset.key] = d.open;
      try { localStorage.setItem(UI_KEY, JSON.stringify(uiOpen)); } catch (e) { /* not critical */ }
    });
  });
  const eo = $('hist-edit-outside');
  if (eo) eo.onclick = openOutside;
}

function renderProjectsList() {
  $('project-list').innerHTML = S.projects.map((p) => `<option value="${esc(p.name)}"></option>`).join('');
}

function renderAll() {
  renderTimerButtons();
  renderTick();
  renderBills();
  renderHistory();
  renderProjectsList();
}

// ---------- Entry dialog (edit + manual add) ----------
//
// Each time block is {start, ms}. Fields only write back to a block when you
// change them, so untouched values keep their exact millisecond precision.

let editing = null; // {id|null, blocks: [{start, ms}]}

const MIN = MINUTE;
const pad2 = (n) => String(n).padStart(2, '0');
const timeOfDay = (ts) => { const d = new Date(ts); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
const totalBlockMs = () => editing.blocks.reduce((a, b) => a + b.ms, 0);

/** Same calendar day as `ts`, at the "HH:MM" given. */
function setTimeOfDay(ts, hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return NaN;
  const d = new Date(ts);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

function openEntry(id) {
  const e = id ? S.entries.find((x) => x.id === id) : null;
  const roundedNow = Math.floor(Date.now() / MIN) * MIN;
  editing = {
    id: e?.id || null,
    blocks: e
      ? e.segments.map((s) => ({ start: s.start, ms: s.end - s.start })).sort((a, b) => a.start - b.start)
      : [{ start: roundedNow - HOUR, ms: HOUR }],
  };
  $('entry-title').textContent = e ? 'Edit entry' : 'Add time';
  $('e-desc').value = e?.desc || '';
  $('e-project').value = e ? (projectById(e.projectId)?.name || e.projectName || '') : $('t-project').value;
  editing.currency = e ? (e.currency || 'USD') : BASE();
  $('e-rate-label').textContent = `Rate (${editing.currency}/hr)`;
  $('e-rate').value = e ? e.rate : currentRate();
  $('e-error').textContent = '';
  renderEntryEditor();
  $('entry-dialog').showModal();
  $('e-m').focus();
  $('e-m').select();
}

function renderDateOptions() {
  const sel = localDateStr(editing.blocks[0].start);
  const opts = [];
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  for (let i = 0; i < 120; i++) {
    const k = localDateStr(d.getTime());
    opts.push([k, i === 0 ? 'Today' : i === 1 ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })]);
    d.setDate(d.getDate() - 1);
  }
  if (!opts.some(([k]) => k === sel)) {
    opts.push([sel, new Date(editing.blocks[0].start).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })]);
  }
  $('e-date').innerHTML = opts.map(([k, label]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${esc(label)}</option>`).join('');
}

function fillDuration() {
  const totalMin = Math.floor(totalBlockMs() / MIN);
  $('e-h').value = Math.floor(totalMin / 60);
  $('e-m').value = totalMin % 60;
}

function renderEntryEditor() {
  const multi = editing.blocks.length > 1;
  renderDateOptions();
  $('e-start-wrap').hidden = multi;
  $('e-start').value = timeOfDay(editing.blocks[0].start);
  $('e-dur-label').textContent = multi ? 'Total duration (changes the last block)' : 'Duration';
  fillDuration();
  $('e-blocks').innerHTML = multi
    ? `<div class="blocks-head">Time blocks · paused ${editing.blocks.length - 1}×</div>` + editing.blocks.map((b, i) => {
        const min = Math.floor(b.ms / MIN);
        return `<div class="block-row" data-i="${i}">
          <span class="bl">Block ${i + 1}</span>
          <input type="time" step="60" data-k="start" value="${timeOfDay(b.start)}" aria-label="Block ${i + 1} start time">
          <input type="number" min="0" step="1" inputmode="numeric" data-k="h" value="${Math.floor(min / 60)}" aria-label="Block ${i + 1} hours"><span>h</span>
          <input type="number" min="0" step="1" inputmode="numeric" data-k="m" value="${min % 60}" aria-label="Block ${i + 1} minutes"><span>m</span>
          <button type="button" class="ghost danger-text" data-rm="${i}" aria-label="Remove block ${i + 1}">✕</button>
        </div>`;
      }).join('')
    : '';
  updateEntrySummary();
}

function readMinutes(hEl, mEl) {
  const h = parseInt(hEl.value || '0', 10);
  const m = parseInt(mEl.value || '0', 10);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || m < 0) return NaN;
  return h * 60 + m;
}

/** Set the entry's total duration. With several blocks, the last block absorbs the change. */
function setTotalMs(ms) {
  if (editing.blocks.length === 1) { editing.blocks[0].ms = ms; return true; }
  const last = editing.blocks[editing.blocks.length - 1];
  const others = totalBlockMs() - last.ms;
  if (ms - others <= 0) return false;
  last.ms = ms - others;
  return true;
}

function updateEntrySummary() {
  const blocks = editing.blocks;
  const ms = totalBlockMs();
  const rate = parseFloat($('e-rate').value) || 0;
  const last = blocks[blocks.length - 1];
  const ok = blocks.every((b) => Number.isFinite(b.start) && b.ms > 0);
  $('e-summary').textContent = ok
    ? `${fmtTime(blocks[0].start)} – ${fmtTime(last.start + last.ms)} · ${fmtClock(ms)}${ms % MINUTE ? ` (${fmtHours(billableMs(ms))} billed)` : ''} · ${money(toBase((billableMs(ms) / HOUR) * rate, editing.currency || BASE()))}`
    : '';
}

function onEntryField(ev) {
  const t = ev.target;
  $('e-error').textContent = '';
  if (t.id === 'e-date') {
    const oldDay = new Date(localDateStr(editing.blocks[0].start) + 'T12:00:00');
    const newDay = new Date(t.value + 'T12:00:00');
    const diff = Math.round((newDay - oldDay) / 86400e3);
    editing.blocks.forEach((b) => { const d = new Date(b.start); d.setDate(d.getDate() + diff); b.start = d.getTime(); });
  } else if (t.id === 'e-start') {
    const v = setTimeOfDay(editing.blocks[0].start, t.value);
    if (Number.isFinite(v)) editing.blocks[0].start = v;
  } else if (t.id === 'e-h' || t.id === 'e-m') {
    const min = readMinutes($('e-h'), $('e-m'));
    if (Number.isFinite(min) && min > 0) {
      if (!setTotalMs(min * MIN)) $('e-error').textContent = "That's shorter than the earlier blocks. Edit or remove a block instead.";
      else syncBlockRows();
    }
  } else if (t.closest('.block-row')) {
    const row = t.closest('.block-row');
    const b = editing.blocks[+row.dataset.i];
    if (t.dataset.k === 'start') {
      const v = setTimeOfDay(editing.blocks[0].start, t.value);
      if (Number.isFinite(v)) {
        b.start = v;
        // A block that starts "earlier" than the previous one ran past midnight.
        const prev = editing.blocks[+row.dataset.i - 1];
        if (prev && b.start < prev.start) b.start += 86400e3;
      }
    } else {
      const min = readMinutes(row.querySelector('[data-k=h]'), row.querySelector('[data-k=m]'));
      if (Number.isFinite(min) && min > 0) b.ms = min * MIN;
    }
    if (document.activeElement !== $('e-h') && document.activeElement !== $('e-m')) fillDuration();
  }
  updateEntrySummary();
}

/** Refresh block rows' duration fields after the total changed (keeps focus where it is). */
function syncBlockRows() {
  $('e-blocks').querySelectorAll('.block-row').forEach((row) => {
    const min = Math.floor(editing.blocks[+row.dataset.i].ms / MIN);
    row.querySelector('[data-k=h]').value = Math.floor(min / 60);
    row.querySelector('[data-k=m]').value = min % 60;
  });
}

function stepMinutes(delta) {
  const cur = readMinutes($('e-h'), $('e-m'));
  const next = (Number.isFinite(cur) ? cur : Math.floor(totalBlockMs() / MIN)) + delta;
  if (next < 1) return;
  if (!setTotalMs(next * MIN)) { $('e-error').textContent = "That's shorter than the earlier blocks. Edit or remove a block instead."; return; }
  $('e-error').textContent = '';
  fillDuration();
  syncBlockRows();
  updateEntrySummary();
}

function saveEntry(ev) {
  ev.preventDefault();
  const err = $('e-error');
  const rate = parseFloat($('e-rate').value);
  if (!Number.isFinite(rate) || rate < 0) { err.textContent = 'Enter an hourly rate.'; return; }
  const totalMin = readMinutes($('e-h'), $('e-m'));
  if (!Number.isFinite(totalMin) || totalMin < 1) { err.textContent = 'Enter a duration of at least 1 minute.'; return; }
  for (const b of editing.blocks) {
    if (!Number.isFinite(b.start)) { err.textContent = 'Enter a start time.'; return; }
    if (!(b.ms > 0)) { err.textContent = 'Each time block needs at least 1 minute.'; return; }
  }
  const segments = editing.blocks.map((b) => ({ start: b.start, end: b.start + b.ms })).sort((a, b) => a.start - b.start);
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].start < segments[i - 1].end) { err.textContent = "Two time blocks overlap. Adjust a start time so they don't double-count."; return; }
  }
  const p = upsertProject($('e-project').value, rate);
  const data = { projectId: p?.id || null, projectName: p?.name || '', rate, currency: editing.currency, desc: $('e-desc').value.trim(), segments };
  if (editing.id) Object.assign(S.entries.find((x) => x.id === editing.id), data);
  else S.entries.push({ id: uid(), ...data });
  viewMonth = monthKey(segments[0].start);
  save();
  $('entry-dialog').close();
  renderAll();
}

function deleteEntry(id) {
  const i = S.entries.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [removed] = S.entries.splice(i, 1);
  save();
  renderAll();
  toast('Entry deleted', () => { S.entries.push(removed); save(); renderAll(); });
}

// ---------- Days off ----------

let calMonth = null;

function openDaysOff() {
  calMonth = monthKey(Date.now());
  renderCal();
  $('daysoff-dialog').showModal();
}

function renderCal() {
  const [y, m] = calMonth.split('-').map(Number);
  const todayStr = localDateStr();
  const isCurrent = calMonth === monthKey(Date.now());
  $('cal-label').textContent = monthLabel(calMonth);
  $('cal-prev').style.visibility = isCurrent ? 'hidden' : 'visible';
  $('cal-next').style.visibility = calMonth >= shiftMonth(monthKey(Date.now()), 12) ? 'hidden' : 'visible';

  const d = new Date(y, m - 1, 1, 12);
  let html = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n) => `<div class="cal-h">${n}</div>`).join('');
  html += '<div></div>'.repeat((d.getDay() + 6) % 7);
  let work = 0, workLeft = 0, off = 0;
  while (d.getMonth() === m - 1) {
    const k = localDateStr(d.getTime());
    const wd = isWeekday(d.getTime());
    const past = k < todayStr;
    const isOff = wd && !!S.daysOff[k];
    if (wd) { if (isOff) off++; else { work++; if (!past) workLeft++; } }
    const cls = `cal-d ${wd ? 'wd' : 'we'}${isOff ? ' off' : ''}${past ? ' past' : ''}${k === todayStr ? ' today' : ''}`;
    const label = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    const inner = `${d.getDate()}${isOff ? '<span>Off</span>' : k === todayStr ? '<span>Today</span>' : ''}`;
    html += wd && !past
      ? `<button type="button" class="${cls}" data-date="${k}" aria-pressed="${isOff}" aria-label="${esc(label)}${isOff ? ', day off' : ''}">${inner}</button>`
      : `<div class="${cls}">${inner}</div>`;
    d.setDate(d.getDate() + 1);
  }
  $('cal-grid').innerHTML = html;
  const parts = [isCurrent ? `${workLeft} workday${workLeft === 1 ? '' : 's'} left this month` : `${work} workday${work === 1 ? '' : 's'}`];
  if (off) parts.push(`${off} day${off === 1 ? '' : 's'} off`);
  if (isCurrent) {
    const g = dailyGoal(costItems());
    if (g.workday && g.target > 0) parts.push(`today's goal ${money(g.target)}`);
  }
  $('cal-summary').textContent = parts.join(' · ');
}

function toggleDayOff(k) {
  if (S.daysOff[k]) delete S.daysOff[k];
  else {
    S.daysOff[k] = true;
    delete S.dailyGoals[k]; // a day off has no goal
  }
  save();
  renderCal();
  renderBills();
  renderHistory();
}

// ---------- Earnings calendar ----------
//
// A month grid with what you earned each day (tracked time only, by the day it started).
// Days where you hit that day's goal are tinted green.

let earnMonth = null;

function openEarnCal() {
  earnMonth = monthKey(Date.now());
  renderEarnCal();
  $('earn-dialog').showModal();
}

/** Earnings and paid time per day, keyed 'YYYY-MM-DD'. Includes today's running or paused timer. */
function earningsByDay() {
  const days = {};
  const add = (k, gross, ms) => { const d = (days[k] ||= { gross: 0, ms: 0 }); d.gross += gross; d.ms += ms; };
  for (const e of S.entries) add(localDateStr(entryStart(e)), entryGross(e), entryBillableMs(e));
  if (S.timer && S.timer.segments.length) {
    const ms = Math.floor(timerMs() / MINUTE) * MINUTE;
    add(localDateStr(S.timer.segments[0].start), toBase((ms / HOUR) * (S.timer.rate || 0), S.timer.currency || 'USD'), ms);
  }
  return days;
}

/** Whole dollars for the small day cells, e.g. "$245" or "$1.2k". */
function moneyShort(n) {
  if (n >= 10000) return formatter(BASE()).format(0).replace(/[\d.,\s]+/, '') + (n / 1000).toFixed(0) + 'k';
  if (n >= 1000) return formatter(BASE()).format(0).replace(/[\d.,\s]+/, '') + (n / 1000).toFixed(1) + 'k';
  return formatter(BASE()).format(Math.floor(n)).replace(/[.,]00$/, '');
}

function renderEarnCal() {
  const [y, m] = earnMonth.split('-').map(Number);
  const todayStr = localDateStr();
  const cur = monthKey(Date.now());
  const firstKey = S.entries.length ? monthKey(Math.min(...S.entries.map(entryStart))) : cur;
  $('ec-label').textContent = monthLabel(earnMonth);
  $('ec-prev').style.visibility = earnMonth > firstKey ? 'visible' : 'hidden';
  $('ec-next').style.visibility = earnMonth < cur ? 'visible' : 'hidden';

  const byDay = earningsByDay();
  const d = new Date(y, m - 1, 1, 12);
  let html = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n) => `<div class="cal-h">${n}</div>`).join('');
  html += '<div></div>'.repeat((d.getDay() + 6) % 7);
  let total = 0, ms = 0, worked = 0, hits = 0;
  while (d.getMonth() === m - 1) {
    const k = localDateStr(d.getTime());
    const day = byDay[k];
    const earned = day ? day.gross : 0;
    const goal = S.dailyGoals[k] > 0 && !S.daysOff[k] ? toBase(S.dailyGoals[k], 'USD') : 0;
    const hit = goal > 0 && earned >= goal - 0.004;
    if (day && day.ms > 0) { total += earned; ms += day.ms; worked++; if (hit) hits++; }
    const cls = `cal-d ec-d${isWeekday(d.getTime()) ? '' : ' we'}${k > todayStr ? ' future' : ''}${k === todayStr ? ' today' : ''}${earned > 0 ? ' has' : ''}${hit ? ' hit' : ''}${S.daysOff[k] ? ' off' : ''}`;
    const label = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    const tip = earned > 0
      ? `${label}: ${money(earned)} · ${fmtHours(day.ms)}${goal > 0 ? ` · goal ${money(goal)}${hit ? ' ✓' : ''}` : ''}`
      : `${label}${S.daysOff[k] ? ': day off' : ''}`;
    html += `<div class="${cls}" title="${esc(tip)}" aria-label="${esc(tip)}">${d.getDate()}<span>${earned > 0 ? esc(moneyShort(earned)) : S.daysOff[k] ? 'Off' : ''}</span></div>`;
    d.setDate(d.getDate() + 1);
  }
  $('ec-grid').innerHTML = html;
  $('ec-summary').textContent = worked
    ? `${money(total)} · ${fmtHours(ms)} over ${worked} day${worked === 1 ? '' : 's'} · ${money(total / worked)}/day avg.${hits ? ` · goal hit ${hits}×` : ''}`
    : 'No time tracked this month.';
}

// ---------- Bill / expense / income form ----------
//
// One small form for everything in the bills card:
//   bill    -> S.bills   (kind 'bill', or 'estimate' when the amount varies)
//   oneoff  -> S.oneOffs (extra expense for one month: the month being viewed)
//   income  -> S.income  (every month, or one month only)

let editingItem = null; // {kind, id|null, month}

function costStore(kind) { return kind === 'oneoff' ? S.oneOffs : kind === 'income' ? S.income : S.bills; }

function openItem(kind, id) {
  const it = id ? costStore(kind).find((x) => x.id === id) : null;
  const month = it?.month || viewMonth;
  editingItem = { kind, id: it?.id || null, month };
  const label = monthLabel(month);
  const titles = {
    bill: ['Add monthly bill', 'Edit monthly bill'],
    oneoff: [`Add one-off expense for ${label}`, 'Edit one-off expense'],
    income: ['Add other income', 'Edit other income'],
  };
  const placeholders = { bill: 'Rent', oneoff: 'Car repair', income: 'Side gig' };
  $('item-title').textContent = titles[kind][it ? 1 : 0];
  $('i-name').value = it?.name || '';
  $('i-name').placeholder = placeholders[kind];
  $('i-amount').value = it?.amount || '';
  $('i-currency').value = it?.currency || (kind === 'income' ? BASE() : 'CAD');
  $('i-bill-extra').hidden = kind !== 'bill';
  $('i-category').value = it?.category || '';
  $('i-due').value = it?.dueDay || '';
  $('i-varies').checked = it?.kind === 'estimate';
  $('i-when-wrap').hidden = kind !== 'income';
  $('i-when-once').textContent = `Only in ${label}`;
  $('i-when').value = it && !it.recurring ? '0' : '1';
  $('i-note').textContent = kind === 'oneoff' ? `Only counts in ${label}.` : kind === 'income' ? 'After tax. It lowers what you need to earn.' : '';
  $('i-delete').hidden = !it;
  $('i-error').textContent = '';
  $('item-dialog').showModal();
  $('i-name').focus();
}

function saveItem(ev) {
  ev.preventDefault();
  const name = $('i-name').value.trim();
  const amount = parseFloat($('i-amount').value);
  if (!name) { $('i-error').textContent = 'Enter a name.'; return; }
  if (!Number.isFinite(amount) || amount <= 0) { $('i-error').textContent = 'Enter an amount above 0.'; return; }
  const { kind, id, month } = editingItem;
  const store = costStore(kind);
  const data = { name, amount: Math.round(amount * 100) / 100, currency: $('i-currency').value };
  if (kind === 'bill') {
    const due = parseInt($('i-due').value, 10);
    Object.assign(data, {
      kind: $('i-varies').checked ? 'estimate' : 'bill',
      category: $('i-category').value.trim(),
      dueDay: due >= 1 && due <= 31 ? due : null,
    });
  } else if (kind === 'oneoff') {
    data.month = month;
  } else {
    data.recurring = $('i-when').value === '1';
    data.month = data.recurring ? undefined : month;
  }
  if (id) Object.assign(store.find((x) => x.id === id), data);
  else store.push({ id: uid(), ...data });
  save();
  $('item-dialog').close();
  renderBills();
}

function deleteItem() {
  const { kind, id } = editingItem;
  const store = costStore(kind);
  const i = store.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [removed] = store.splice(i, 1);
  save();
  $('item-dialog').close();
  renderBills();
  toast(`${removed.name} removed`, () => { store.splice(i, 0, removed); save(); renderBills(); });
}

// ---------- Outside earnings ----------

function openOutside() {
  $('extra-help').textContent = `Money you earned in ${monthLabel(viewMonth)} that isn't logged here, like hours tracked before you started using this app. It counts toward that month's bills.`;
  $('x-label').textContent = `Amount (${BASE()})`;
  $('x-amount').value = S.outside[viewMonth] ? Math.round(toBase(S.outside[viewMonth], 'USD') * 100) / 100 : '';
  $('extra-dialog').showModal();
}
function saveOutside(ev) {
  ev.preventDefault();
  const v = parseFloat($('x-amount').value);
  if (Number.isFinite(v) && v > 0) S.outside[viewMonth] = Math.round(fromBase(v, 'USD') * 100) / 100;
  else delete S.outside[viewMonth];
  save();
  $('extra-dialog').close();
  renderAll();
}

// ---------- Settings ----------

function openSettings() {
  renderProjectsEditor();
  $('s-alloc').value = S.settings.allocation;
  $('s-base').value = BASE();
  $('s-tax-on').checked = S.settings.taxEnabled;
  $('s-tax-rate').value = S.settings.taxRate;
  $('s-tax-rate').disabled = !S.settings.taxEnabled;
  renderFxSetting();
  $('s-fx-status').textContent = '';
  $('settings-dialog').showModal();
}

function renderFxSetting() {
  const fx = S.fx;
  $('s-fx').textContent = fx.date
    ? `1 CAD = ${fx.rate.toFixed(4)} USD, the European Central Bank rate from ${fxDateLabel(fx.date)}. A new rate comes out each weekday around 10am ET, and the app picks it up automatically.`
    : `Using a default of 1 CAD = ${fx.rate} USD until a live rate can be loaded.`;
}

function renderProjectsEditor() {
  $('projects-edit').innerHTML = S.projects.length ? S.projects.map((p) => `
    <div class="edit-row project" data-id="${p.id}">
      <input type="text" data-k="name" value="${esc(p.name)}" aria-label="Project name">
      <input type="number" data-k="rate" value="${projectRate(p)}" min="0" step="any" inputmode="decimal" aria-label="Rate per hour in ${BASE()}">
      <button type="button" class="ghost danger-text" data-del aria-label="Delete project">✕</button>
    </div>`).join('') : '<p class="muted small">Projects are added automatically when you start a timer with a new project name.</p>';
}

function onProjectsEdit(ev) {
  const row = ev.target.closest('.edit-row');
  if (!row) return;
  const p = S.projects.find((x) => x.id === row.dataset.id);
  if (!p) return;
  if (ev.type === 'click' && ev.target.closest('[data-del]')) {
    const i = S.projects.indexOf(p);
    S.projects.splice(i, 1); // entries keep their projectName snapshot
    save(); renderProjectsEditor(); renderAll();
    toast(`${p.name} removed (its time entries stay)`, () => { S.projects.splice(i, 0, p); save(); renderProjectsEditor(); renderAll(); });
    return;
  }
  const k = ev.target.dataset.k;
  if (k === 'rate') { const v = parseFloat(ev.target.value); if (Number.isFinite(v) && v >= 0) { p.rate = v; p.currency = BASE(); } }
  else if (k === 'name' && ev.target.value.trim()) {
    p.name = ev.target.value.trim();
    S.entries.forEach((e) => { if (e.projectId === p.id) e.projectName = p.name; });
  }
  save(); renderAll();
}

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportJson() {
  download(`hourly-backup-${localDateStr()}.json`, JSON.stringify(S, null, 2), 'application/json');
}

function exportCsv() {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Date', 'Start', 'End', 'Project', 'Description', 'Hours worked', 'Hours billed', 'Rate', 'Rate currency', `Earned (${BASE()})`, 'Time blocks']];
  [...S.entries].sort((a, b) => entryStart(a) - entryStart(b)).forEach((e) => {
    rows.push([
      localDateStr(entryStart(e)), toLocalInput(entryStart(e)).replace('T', ' '), toLocalInput(entryEnd(e)).replace('T', ' '),
      entryProjectName(e), e.desc, (entryMs(e) / HOUR).toFixed(4), (entryBillableMs(e) / HOUR).toFixed(4), e.rate.toFixed(2), e.currency || 'USD', entryGross(e).toFixed(2), e.segments.length,
    ]);
  });
  download(`hourly-time-${localDateStr()}.csv`, rows.map((r) => r.map(q).join(',')).join('\n'), 'text/csv');
}

function importJson(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const s = JSON.parse(reader.result);
      if (!s || s.version !== 1 || !Array.isArray(s.entries)) throw new Error('bad');
      if (!confirm(`Replace everything in this browser with this backup (${s.entries.length} time entries)?`)) return;
      const prev = S;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
      S = load();
      save();
      syncTimerInputs();
      $('settings-dialog').close();
      renderAll();
      toast('Backup imported', () => { S = prev; save(); renderAll(); });
    } catch (e) {
      alert("That file isn't a Hourly backup.");
    }
  };
  reader.readAsText(file);
}

// ---------- Exchange rate ----------

// The ECB publishes one rate per weekday, around 10am Eastern. Until today's is out,
// keep checking (at most hourly) instead of settling on yesterday's rate for the day.
const FX_RECHECK_MS = 60 * 60 * 1000;
let fxLastAttempt = 0;
const fxDateLabel = (d) => new Date(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** Returns {ok, changed}. Without `force` it skips when today's rate is already in or it checked within the hour. */
async function refreshFx(force = false) {
  const today = localDateStr();
  if (!force) {
    if (S.fx.date === today) return { ok: true, changed: false };
    if (Date.now() - Math.max(fxLastAttempt, S.fx.checkedAt || 0) < FX_RECHECK_MS) return { ok: true, changed: false };
  }
  fxLastAttempt = Date.now();
  const sources = [
    'https://api.frankfurter.dev/v1/latest?base=CAD&symbols=USD',
    'https://api.frankfurter.app/latest?from=CAD&to=USD',
  ];
  for (const url of sources) {
    try {
      const r = await fetch(url, { cache: 'no-store' });
      if (!r.ok) continue;
      const j = await r.json();
      const rate = j?.rates?.USD;
      if (typeof rate === 'number' && rate > 0) {
        const changed = rate !== S.fx.rate || (j.date || today) !== S.fx.date;
        S.fx = { rate, date: j.date || today, fetchedOn: today, checkedAt: Date.now() };
        save();
        renderBills();
        renderFxSetting();
        return { ok: true, changed };
      }
    } catch (e) { /* try next source */ }
  }
  return { ok: false, changed: false };
}

// ---------- Toast ----------

let toastTimer = null, toastUndo = null;
function toast(msg, undo) {
  $('toast-msg').textContent = msg;
  toastUndo = undo || null;
  $('toast-undo').hidden = !undo;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; toastUndo = null; }, 7000);
}

// ---------- Wiring ----------

function wire() {
  $('t-go').onclick = timerGo;
  $('t-stop').onclick = timerStop;
  $('t-discard').onclick = timerDiscard;
  $('t-rate').addEventListener('input', () => { onTimerInput(); renderDaily(); });
  $('t-rate').addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') { ev.preventDefault(); stepRate(ev.key === 'ArrowUp' ? 1 : -1); }
  });
  $('rate-wrap').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-rstep]');
    if (b) stepRate(+b.dataset.rstep);
    else $('t-rate').focus();
  });
  $('t-project').addEventListener('input', () => {
    const p = projectByName($('t-project').value);
    if (p) $('t-rate').value = projectRate(p);
    onTimerInput();
  });

  $('m-prev').onclick = () => { viewMonth = shiftMonth(viewMonth, -1); renderBills(); renderHistory(); };
  $('m-next').onclick = () => { if (viewMonth < shiftMonth(monthKey(Date.now()), 12)) { viewMonth = shiftMonth(viewMonth, 1); renderBills(); renderHistory(); } };

  $('s-alloc').onchange = (e) => { S.settings.allocation = e.target.value; save(); renderBills(); };
  $('s-base').onchange = (e) => {
    S.settings.baseCurrency = e.target.value;
    save();
    applyCurrencyLabels();
    renderAll();
    if ($('settings-dialog').open) renderProjectsEditor();
  };
  $('add-income').onclick = () => openItem('income', null);
  const onCostTap = (ev) => {
    const add = ev.target.closest('[data-add]');
    if (add) return openItem(add.dataset.add, null);
    const row = ev.target.closest('.tap');
    if (row) openItem(row.dataset.kind, row.dataset.id);
  };
  $('cost-sections').addEventListener('click', onCostTap);
  $('cost-sections').addEventListener('keydown', (ev) => { if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.classList.contains('tap')) { ev.preventDefault(); onCostTap(ev); } });
  $('open-extra').onclick = openOutside;
  $('open-settings').onclick = openSettings;
  $('add-manual').onclick = () => openEntry(null);
  $('open-earn-cal').onclick = openEarnCal;
  $('ec-prev').onclick = () => { earnMonth = shiftMonth(earnMonth, -1); renderEarnCal(); };
  $('ec-next').onclick = () => { earnMonth = shiftMonth(earnMonth, 1); renderEarnCal(); };

  $('history').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('.entry').dataset.id;
    if (btn.dataset.act === 'edit') openEntry(id);
    else deleteEntry(id);
  });

  // Entry dialog
  $('entry-form').addEventListener('submit', saveEntry);
  $('entry-form').addEventListener('input', (ev) => { if (ev.target.closest('#e-date, #e-start, #e-h, #e-m, .block-row')) onEntryField(ev); });
  $('e-date').addEventListener('change', onEntryField);
  ['e-h', 'e-m'].forEach((id) => $(id).addEventListener('blur', () => { if (Number.isFinite(readMinutes($('e-h'), $('e-m')))) fillDuration(); }));
  $('entry-form').querySelectorAll('[data-step]').forEach((btn) => { btn.onclick = () => stepMinutes(+btn.dataset.step); });
  $('e-blocks').addEventListener('click', (ev) => {
    const rm = ev.target.closest('[data-rm]');
    if (!rm || editing.blocks.length < 2) return;
    editing.blocks.splice(+rm.dataset.rm, 1);
    renderEntryEditor();
  });
  $('e-add-seg').onclick = () => {
    const last = editing.blocks[editing.blocks.length - 1];
    editing.blocks.push({ start: last.start + last.ms + 15 * MIN, ms: 30 * MIN });
    renderEntryEditor();
  };
  $('e-rate').addEventListener('input', () => { $('e-error').textContent = ''; updateEntrySummary(); });
  $('e-project').addEventListener('input', () => {
    const p = projectByName($('e-project').value);
    if (p && !editing.id) { $('e-rate').value = projectRate(p); updateEntrySummary(); }
  });

  // Bill / expense / income form
  $('item-form').addEventListener('submit', saveItem);
  $('i-delete').onclick = deleteItem;
  $('item-form').addEventListener('input', () => { $('i-error').textContent = ''; });

  // Outside earnings
  $('extra-form').addEventListener('submit', saveOutside);

  // Days off
  document.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-open-daysoff]')) { toggleGoalDetails(false); openDaysOff(); return; }
    if (ev.target.closest('#d-info')) { toggleGoalDetails(); return; }
    if (!$('d-pop').hidden && !ev.target.closest('#d-pop')) toggleGoalDetails(false);
  });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !$('d-pop').hidden) toggleGoalDetails(false); });
  $('cal-grid').addEventListener('click', (ev) => { const b = ev.target.closest('[data-date]'); if (b) toggleDayOff(b.dataset.date); });
  $('cal-prev').onclick = () => { calMonth = shiftMonth(calMonth, -1); renderCal(); };
  $('cal-next').onclick = () => { calMonth = shiftMonth(calMonth, 1); renderCal(); };

  // Settings
  $('projects-edit').addEventListener('change', onProjectsEdit);
  $('projects-edit').addEventListener('click', onProjectsEdit);
  $('project-add').onclick = () => {
    S.projects.push({ id: uid(), name: 'New project', rate: 30 });
    save(); renderProjectsEditor(); renderProjectsList();
    const inputs = $('projects-edit').querySelectorAll('input[data-k="name"]');
    inputs[inputs.length - 1]?.select();
  };
  $('s-tax-on').onchange = (e) => { S.settings.taxEnabled = e.target.checked; $('s-tax-rate').disabled = !e.target.checked; save(); renderBills(); };
  $('s-tax-rate').oninput = (e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) { S.settings.taxRate = Math.min(90, Math.max(0, v)); save(); renderBills(); } };
  $('s-fx-refresh').onclick = async () => {
    // Shown inside Settings: a toast would sit behind the open dialog.
    const status = $('s-fx-status');
    $('s-fx-refresh').textContent = 'Refreshing…';
    status.textContent = '';
    const { ok, changed } = await refreshFx(true);
    $('s-fx-refresh').textContent = 'Refresh rate';
    status.classList.toggle('bad', !ok);
    status.textContent = !ok ? "Couldn't load the exchange rate. Check your connection."
      : changed ? `✓ Updated to 1 CAD = ${S.fx.rate.toFixed(4)} USD.`
      : S.fx.date === localDateStr() ? "✓ Checked: you already have today's rate."
      : `✓ Checked: ${fxDateLabel(S.fx.date)} is still the latest rate. New rates come out weekdays around 10am ET.`;
  };
  $('s-export').onclick = exportJson;
  $('s-csv').onclick = exportCsv;
  $('s-import').onchange = (e) => { if (e.target.files[0]) importJson(e.target.files[0]); e.target.value = ''; };

  // Close buttons + click outside to close
  document.querySelectorAll('dialog').forEach((d) => {
    d.addEventListener('click', (ev) => { if (ev.target === d || ev.target.closest('[data-close]')) d.close(); });
  });

  $('toast-undo').onclick = () => { if (toastUndo) toastUndo(); toastUndo = null; $('toast').hidden = true; };

  // Another tab changed the data: reload it.
  window.addEventListener('storage', (ev) => {
    if (ev.key !== STORAGE_KEY) return;
    S = load();
    syncTimerInputs();
    renderAll();
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { renderAll(); refreshFx(); } });
}

// Live clock: redraw 4x a second (display only — time comes from timestamps).
let lastBillsRender = 0, lastDailyRender = 0;
setInterval(() => {
  if (!document.hidden) refreshFx(); // cheap: returns at once unless an hourly re-check is due
  if (!S.timer) return;
  renderTick();
  if (Date.now() - lastDailyRender >= 1000) { lastDailyRender = Date.now(); renderDaily(); }
  if (timerRunning() && Date.now() - lastBillsRender > 5000) {
    lastBillsRender = Date.now();
    renderBills();
  }
}, 250);

wire();
applyCurrencyLabels();
syncTimerInputs();
save();
renderAll();
refreshFx();
