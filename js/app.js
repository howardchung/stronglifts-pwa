import { Storage, DEFAULT_GITHUB_REPO, DEFAULT_GITHUB_FILENAME } from './storage.js';
import { RestTimer, fmt } from './timer.js';

// ============================================================
// Data model
// ============================================================
const uid = () =>
  crypto.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36);

const DEFAULT_DISTANCE = 0.5;
const DEFAULT_INCLINE = 0;
const DEFAULT_SPEED = 3;

const isCardio = (ex) => ex?.kind === 'cardio';

const tplEx = (name, sets, reps, increment, startWeight) => ({
  id: uid(), name, sets, reps, increment, startWeight,
});

const tplCardio = (name, distance = DEFAULT_DISTANCE, incline = DEFAULT_INCLINE, speed = DEFAULT_SPEED) => ({
  id: uid(), name, kind: 'cardio', distance, incline, speed,
});

const defaultData = () => ({
  version: 1,
  settings: { restSeconds: 90, onlyIncreaseOnSuccess: true, barWeight: 45 },
  templates: {
    A: [
      tplEx('Squat', 5, 5, 5, 45),
      tplEx('Bench Press', 5, 5, 5, 45),
      tplEx('Barbell Row', 5, 5, 5, 65),
      tplCardio('Treadmill', DEFAULT_DISTANCE, DEFAULT_INCLINE, DEFAULT_SPEED),
    ],
    B: [
      tplEx('Squat', 5, 5, 5, 45),
      tplEx('Overhead Press', 5, 5, 5, 45),
      tplEx('Deadlift', 1, 5, 5, 95),
      tplCardio('Treadmill', DEFAULT_DISTANCE, DEFAULT_INCLINE, DEFAULT_SPEED),
    ],
  },
  overrides: {}, // exerciseKey -> weight to use for the next workout
  workouts: [],  // { id, date, type, startedAt, finishedAt, bodyWeight, exercises: [...] }
});

function parseBodyWeight(val) {
  const s = String(val ?? '').trim();
  if (!s) return null;
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? round(n) : null;
}

function normalizeTemplateEx(t) {
  if (!isCardio(t)) return t;
  return {
    ...t,
    kind: 'cardio',
    distance: Math.max(0, round(num(t.distance, DEFAULT_DISTANCE))),
    incline: Math.max(0, round(num(t.incline, DEFAULT_INCLINE))),
    speed: Math.max(0, round(num(t.speed, DEFAULT_SPEED))),
  };
}

function normalizeWorkoutEx(e) {
  if (!isCardio(e)) return e;
  return {
    ...e,
    kind: 'cardio',
    distance: Math.max(0, round(num(e.distance, DEFAULT_DISTANCE))),
    incline: Math.max(0, round(num(e.incline, DEFAULT_INCLINE))),
    speed: Math.max(0, round(num(e.speed, DEFAULT_SPEED))),
    done: Boolean(e.done),
  };
}

function normalize(d) {
  const def = defaultData();
  if (!d || typeof d !== 'object') return def;
  return {
    version: 1,
    settings: { ...def.settings, ...(d.settings || {}) },
    templates: {
      A: Array.isArray(d.templates?.A) ? d.templates.A.map(normalizeTemplateEx) : def.templates.A,
      B: Array.isArray(d.templates?.B) ? d.templates.B.map(normalizeTemplateEx) : def.templates.B,
    },
    overrides: d.overrides && typeof d.overrides === 'object' ? d.overrides : {},
    workouts: Array.isArray(d.workouts)
      ? d.workouts.map((w) => ({
          ...w,
          bodyWeight: parseBodyWeight(w?.bodyWeight),
          exercises: Array.isArray(w?.exercises) ? w.exercises.map(normalizeWorkoutEx) : [],
        }))
      : [],
  };
}

const keyOf = (name) => name.trim().toLowerCase();
const pad = (n) => String(n).padStart(2, '0');
const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const formatDate = (s) =>
  new Date(s + 'T12:00:00').toLocaleDateString([], {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
  });
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v, fallback) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
};
const round = (n) => Math.round(n * 100) / 100;

// ============================================================
// State
// ============================================================
const store = new Storage({ onStatusChange: updateSyncUi });
let data = defaultData();
let tab = 'today';
let pendingType = null; // user-selected A/B override before starting
let pendingBodyWeight = null; // body weight entered before starting a workout

const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const modal = $('#modal');

const timer = new RestTimer({
  onTick: (rem, dur, label) => renderTimer(rem, dur, label),
  onDone: () => {
    hideTimer();
    navigator.vibrate?.([300, 120, 300]);
    beep();
    toast('Rest over — time for your next set!');
  },
  onStop: () => hideTimer(),
});

// ============================================================
// Domain logic
// ============================================================
const sortedWorkouts = () =>
  [...data.workouts].sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));

const currentWorkout = () => data.workouts.find((w) => !w.finishedAt) || null;

function nextType() {
  const last = sortedWorkouts().find((w) => w.finishedAt);
  return last ? (last.type === 'A' ? 'B' : 'A') : 'A';
}

function lastPerformance(name) {
  const k = keyOf(name);
  for (const w of sortedWorkouts()) {
    if (!w.finishedAt) continue;
    const ex = w.exercises.find((e) => keyOf(e.name) === k);
    if (ex) return ex;
  }
  return null;
}

function lastBodyWeight(excludeId = null) {
  for (const w of sortedWorkouts()) {
    if (w.id !== excludeId && w.bodyWeight != null && w.bodyWeight > 0) return w.bodyWeight;
  }
  return null;
}

const isSuccess = (ex) =>
  isCardio(ex) ? Boolean(ex.done) : ex.results.every((r) => r !== null && r >= ex.reps);

/** Weight suggested by history alone (ignores manual overrides). */
function historyWeight(t) {
  const last = lastPerformance(t.name);
  if (!last || isCardio(last)) return t.startWeight;
  const inc = num(t.increment, 5);
  return isSuccess(last) || !data.settings.onlyIncreaseOnSuccess ? round(last.weight + inc) : last.weight;
}

function nextWeight(t) {
  const o = data.overrides[keyOf(t.name)];
  return o != null ? o : historyWeight(t);
}

function plates(weight) {
  const bar = num(data.settings.barWeight, 45);
  if (weight <= bar) return 'Empty bar';
  let side = (weight - bar) / 2;
  const out = [];
  for (const p of [45, 35, 25, 10, 5, 2.5]) {
    while (side >= p - 1e-9) {
      out.push(p);
      side -= p;
    }
  }
  return `Per side: ${out.join(', ')}${side > 0.01 ? ` (+${round(side)})` : ''}`;
}

function startWorkout(type) {
  const bwInput = $('#body-weight-input');
  const bw = bwInput ? parseBodyWeight(bwInput.value) : pendingBodyWeight;
  const consumed = {};
  const exercises = data.templates[type].map((t) => {
    if (isCardio(t)) {
      return {
        name: t.name,
        kind: 'cardio',
        distance: Math.max(0, round(num(t.distance, DEFAULT_DISTANCE))),
        incline: Math.max(0, round(num(t.incline, DEFAULT_INCLINE))),
        speed: Math.max(0, round(num(t.speed, DEFAULT_SPEED))),
        done: false,
      };
    }
    const k = keyOf(t.name);
    if (data.overrides[k] != null) consumed[k] = data.overrides[k];
    return {
      name: t.name,
      sets: t.sets,
      reps: t.reps,
      increment: num(t.increment, 5),
      weight: nextWeight(t),
      results: Array(t.sets).fill(null),
    };
  });
  Object.keys(consumed).forEach((k) => delete data.overrides[k]);
  data.workouts.push({
    id: uid(),
    date: todayStr(),
    type,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    bodyWeight: bw,
    consumedOverrides: consumed,
    exercises,
  });
  pendingType = null;
  pendingBodyWeight = null;
  persist();
  render();
}

function nextPendingSet(w) {
  for (const ex of w.exercises) {
    if (isCardio(ex)) {
      if (!ex.done) return `Next: ${ex.name} — ${ex.distance} mi @ ${ex.speed} mph`;
      continue;
    }
    const j = ex.results.findIndex((r) => r === null);
    if (j !== -1) return `Next: ${ex.name} — set ${j + 1}/${ex.sets} @ ${ex.weight} lb`;
  }
  return '';
}

const isWorkoutComplete = (w) =>
  w.exercises.every((e) => (isCardio(e) ? Boolean(e.done) : e.results.every((x) => x !== null)));

function ensureSetUncovered(exIdx, setIdx) {
  const bar = $('#timer');
  if (!bar || bar.hidden) return;
  const btn = view.querySelector(`[data-action="set-tap"][data-ex="${exIdx}"][data-set="${setIdx}"]`);
  if (!btn) return;
  const timerTop = bar.getBoundingClientRect().top;
  const targetBottom = (btn.closest('.exercise') || btn).getBoundingClientRect().bottom;
  if (targetBottom > timerTop - 12) {
    window.scrollBy({ top: targetBottom - (timerTop - 16), behavior: 'auto' });
  }
}

function tapSet(exIdx, setIdx) {
  const w = currentWorkout();
  if (!w) return;
  const ex = w.exercises[exIdx];
  const r = ex.results[setIdx];
  // Cycle: empty -> target reps (done) -> reps-1 ... -> 0 -> empty
  const next = r === null ? ex.reps : r > 0 ? r - 1 : null;
  ex.results[setIdx] = next;
  persist();

  if (next !== null) {
    if (isWorkoutComplete(w)) timer.stop();
    else timer.start(num(data.settings.restSeconds, 90), nextPendingSet(w));
  }
  render();
  ensureSetUncovered(exIdx, setIdx);
}

function toggleCardio(exIdx) {
  const w = currentWorkout();
  if (!w) return;
  const ex = w.exercises[exIdx];
  if (!ex || !isCardio(ex)) return;
  ex.done = !ex.done;
  persist();
  if (ex.done && isWorkoutComplete(w)) timer.stop();
  render();
}

function finishWorkout() {
  const w = currentWorkout();
  if (!w) return;
  const bwInput = $('#body-weight-input');
  if (bwInput) w.bodyWeight = parseBodyWeight(bwInput.value);
  const missing = w.exercises.reduce(
    (n, e) => n + (isCardio(e) ? (e.done ? 0 : 1) : e.results.filter((r) => r === null).length),
    0
  );
  if (missing && !confirm(`${missing} set(s)/exercise(s) not logged. Finish anyway? Unlogged items count as missed.`)) return;
  w.finishedAt = new Date().toISOString();
  delete w.consumedOverrides;
  timer.stop();
  persist();
  render();
  toast('Workout saved 💪');
}

function discardWorkout() {
  const w = currentWorkout();
  if (!w || !confirm('Discard this workout? Logged sets will be lost.')) return;
  Object.assign(data.overrides, w.consumedOverrides || {});
  pendingBodyWeight = w.bodyWeight ?? null;
  data.workouts = data.workouts.filter((x) => x !== w);
  timer.stop();
  persist();
  render();
}

// ============================================================
// Persistence
// ============================================================
function persist(opts) {
  try {
    store.save(data, opts);
  } catch (err) {
    console.error(err);
    showBanner(`Could not save to localStorage: ${err.message}`);
  }
}

// ============================================================
// Rendering
// ============================================================
function render() {
  document.querySelectorAll('.tabs button').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === tab)
  );
  $('#title').textContent = { today: 'Today', history: 'History', settings: 'Settings' }[tab];
  view.innerHTML =
    tab === 'today' ? renderToday() : tab === 'history' ? renderHistory() : renderSettings();
  renderStorageIndicator();
}

function renderToday() {
  const w = currentWorkout();
  if (w) return renderWorkout(w);

  const rotation = nextType();
  const type = pendingType ?? rotation;
  const exs = data.templates[type];
  const doneToday = data.workouts.filter((x) => x.finishedAt && x.date === todayStr());
  const lastBw = lastBodyWeight();

  const rows = exs
    .map((t) => {
      if (isCardio(t)) {
        const dist = num(t.distance, DEFAULT_DISTANCE);
        const inc = num(t.incline, DEFAULT_INCLINE);
        const spd = num(t.speed, DEFAULT_SPEED);
        return `<li><span>${esc(t.name)}</span><span class="muted">${dist} mi</span><span class="w">${spd} mph · ${inc}%</span></li>`;
      }
      const wgt = nextWeight(t);
      const last = lastPerformance(t.name);
      let hint = '';
      if (data.overrides[keyOf(t.name)] != null) hint = '<span class="tag">custom</span>';
      else if (last && !isCardio(last) && wgt > last.weight) hint = `<span class="tag up">+${round(wgt - last.weight)}</span>`;
      else if (last && !isCardio(last) && wgt === last.weight) hint = '<span class="tag">repeat</span>';
      return `<li><span>${esc(t.name)}</span><span class="muted">${t.sets}×${t.reps}</span><span class="w">${wgt} lb ${hint}</span></li>`;
    })
    .join('');

  return `
    ${doneToday.length ? `<div class="card success">✓ Workout ${doneToday.map((x) => x.type).join(' & ')} completed today. Nice work!</div>` : ''}
    <section class="card">
      <div class="row between">
        <h2>Workout ${type}</h2>
        <div class="seg" role="group" aria-label="Workout type">
          ${['A', 'B'].map((t) => `<button class="${t === type ? 'on' : ''}" data-action="pick-type" data-type="${t}">${t}</button>`).join('')}
        </div>
      </div>
      <p class="muted small">${formatDate(todayStr())}${type !== rotation ? ` · Rotation says Workout ${rotation}` : ' · Next in rotation'}</p>
      ${exs.length
        ? `<ul class="preview">${rows}</ul>
           <div class="bw-row row between">
             <div>
               <label for="body-weight-input" class="bw-title">Body weight</label>
               <p class="muted small">${lastBw != null ? `Last: ${lastBw} lb` : 'Optional'}</p>
             </div>
             <div class="bw-input-wrap">
               <input id="body-weight-input" type="number" inputmode="decimal" min="0" max="1000" step="any"
                 placeholder="${lastBw != null ? lastBw : '—'}"
                 value="${pendingBodyWeight ?? ''}"
                 aria-label="Body weight in lb">
               <span class="muted">lb</span>
             </div>
           </div>
           <button class="btn primary block" data-action="start-workout" data-type="${type}">Start Workout ${type}</button>`
        : `<p class="empty">No exercises in Workout ${type}. Add some in <a href="#" data-action="goto" data-tab="settings">Settings</a>.</p>`}
    </section>`;
}

function renderWorkout(w) {
  const total = w.exercises.reduce((n, e) => n + (isCardio(e) ? 1 : e.sets), 0);
  const done = w.exercises.reduce(
    (n, e) => n + (isCardio(e) ? (e.done ? 1 : 0) : e.results.filter((r) => r !== null).length),
    0
  );
  const hasCardio = w.exercises.some(isCardio);
  const lastBw = lastBodyWeight(w.id);
  const exHtml = w.exercises
    .map((ex, i) => {
      if (isCardio(ex)) {
        return `
      <section class="card exercise cardio-exercise">
        <div class="row between">
          <div class="row gap ex-title">
            <h3>${esc(ex.name)}</h3>
            <button class="icon-btn ex-edit-btn" data-action="workout-ex-edit" data-id="${w.id}" data-ex="${i}" aria-label="Edit ${esc(ex.name)}">✎</button>
          </div>
          <button class="set cardio-done ${ex.done ? 'done' : 'pending'}" data-action="cardio-toggle" data-ex="${i}" aria-label="Mark ${esc(ex.name)} ${ex.done ? 'not done' : 'done'}">✓</button>
        </div>
        <div class="cardio-fields">
          <label class="cardio-field">
            <span class="muted small">Distance</span>
            <div class="cardio-input-wrap">
              <input type="number" inputmode="decimal" min="0" step="0.1" data-cardio="distance" data-ex="${i}" value="${ex.distance}" aria-label="Distance in miles">
              <span class="muted small">mi</span>
            </div>
          </label>
          <label class="cardio-field">
            <span class="muted small">Incline</span>
            <div class="cardio-input-wrap">
              <input type="number" inputmode="decimal" min="0" max="50" step="0.5" data-cardio="incline" data-ex="${i}" value="${ex.incline}" aria-label="Incline percent">
              <span class="muted small">%</span>
            </div>
          </label>
          <label class="cardio-field">
            <span class="muted small">Speed</span>
            <div class="cardio-input-wrap">
              <input type="number" inputmode="decimal" min="0" max="30" step="0.1" data-cardio="speed" data-ex="${i}" value="${ex.speed}" aria-label="Speed in mph">
              <span class="muted small">mph</span>
            </div>
          </label>
        </div>
      </section>`;
      }
      return `
      <section class="card exercise">
        <div class="row between">
          <div class="row gap ex-title">
            <h3>${esc(ex.name)}</h3>
            <button class="icon-btn ex-edit-btn" data-action="workout-ex-edit" data-id="${w.id}" data-ex="${i}" aria-label="Edit ${esc(ex.name)}">✎</button>
          </div>
          <button class="weight-btn" data-action="edit-weight" data-ex="${i}" aria-label="Edit weight">${ex.weight} lb <span aria-hidden="true">✎</span></button>
        </div>
        <p class="muted small">${ex.sets}×${ex.reps} · ${plates(ex.weight)}</p>
        <div class="sets">
          ${ex.results
            .map((r, j) => {
              const cls = r === null ? 'pending' : r >= ex.reps ? 'done' : 'fail';
              return `<button class="set ${cls}" data-action="set-tap" data-ex="${i}" data-set="${j}" aria-label="Set ${j + 1}: ${r === null ? 'not done' : r + ' reps'}">${r === null ? ex.reps : r}</button>`;
            })
            .join('')}
        </div>
      </section>`;
    })
    .join('');

  return `
    <section class="card row between">
      <div>
        <h2>Workout ${w.type}</h2>
        <p class="muted small">${formatDate(w.date)}${w.date !== todayStr() ? ' · unfinished from a previous day' : ''}</p>
      </div>
      <span class="pill">${done}/${total} ${hasCardio ? 'done' : 'sets'}</span>
    </section>
    <section class="card bw-card row between">
      <div>
        <label for="body-weight-input" class="bw-title">Body weight</label>
        <p class="muted small">${lastBw != null ? `Last: ${lastBw} lb` : 'Track for this workout'}</p>
      </div>
      <div class="bw-input-wrap">
        <input id="body-weight-input" type="number" inputmode="decimal" min="0" max="1000" step="any"
          placeholder="${lastBw != null ? lastBw : '—'}"
          value="${w.bodyWeight ?? ''}"
          aria-label="Body weight in lb">
        <span class="muted">lb</span>
      </div>
    </section>
    <p class="hint">Tap a set when complete. Tap again to lower reps if you missed.</p>
    ${exHtml}
    <button class="btn ghost block" data-action="workout-ex-add" data-id="${w.id}">+ Add exercise</button>
    <div class="actions">
      <button class="btn primary block" data-action="finish-workout">Finish Workout</button>
      <button class="btn ghost danger block" data-action="discard-workout">Discard</button>
    </div>`;
}

function renderBodyWeightTrack(list) {
  const pts = list.filter((w) => w.bodyWeight != null && w.bodyWeight > 0).reverse();
  if (!pts.length) return '';
  const latest = pts[pts.length - 1];
  const first = pts[0];
  const prev = pts.length >= 2 ? pts[pts.length - 2] : null;
  const totalDiff = pts.length >= 2 ? round(latest.bodyWeight - first.bodyWeight) : null;
  const prevDiff = prev ? round(latest.bodyWeight - prev.bodyWeight) : null;
  const fmtDiff = (d) => (d > 0 ? `+${d}` : `${d}`);
  const weights = pts.map((w) => w.bodyWeight);
  const minW = Math.min(...weights);
  const maxW = Math.max(...weights);

  let chart = '';
  if (pts.length >= 2) {
    const W = 300;
    const H = 64;
    const padX = 10;
    const padY = 12;
    const innerW = W - padX * 2;
    const innerH = H - padY * 2;
    const coords = pts.map((w, i) => {
      const x = round(padX + (i / (pts.length - 1)) * innerW);
      const y = round(
        maxW === minW ? H / 2 : padY + (1 - (w.bodyWeight - minW) / (maxW - minW)) * innerH
      );
      return { x, y, w };
    });
    const poly = coords.map((c) => `${c.x},${c.y}`).join(' ');
    const area = `${coords[0].x},${H} ${poly} ${coords[coords.length - 1].x},${H}`;
    chart = `
      <svg class="bw-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Body weight trend">
        <polygon points="${area}" class="bw-area" />
        <polyline points="${poly}" class="bw-line" />
        ${coords.map((c) => `<circle cx="${c.x}" cy="${c.y}" r="3.5" class="bw-dot"><title>${formatDate(c.w.date)}: ${c.w.bodyWeight} lb</title></circle>`).join('')}
      </svg>
      <div class="row between muted small bw-stats">
        <span>Min ${minW} lb</span>
        <span>Max ${maxW} lb</span>
        <span>Total ${fmtDiff(totalDiff)} lb</span>
      </div>`;
  }

  return `
    <section class="card bw-track">
      <div class="row between">
        <div>
          <h2>Body Weight</h2>
          <p class="muted small">${pts.length} workout${pts.length === 1 ? '' : 's'} logged · Latest ${formatDate(latest.date)}</p>
        </div>
        <div class="bw-current">
          <span class="bw-val">${latest.bodyWeight} lb</span>
          ${prevDiff != null ? `<span class="tag ${prevDiff === 0 ? '' : 'up'}">${fmtDiff(prevDiff)} lb</span>` : ''}
        </div>
      </div>
      ${chart}
    </section>`;
}

function renderHistory() {
  const list = sortedWorkouts();
  if (!list.length) return `<p class="empty">No workouts recorded yet.<br>Start one from the Today tab.</p>`;
  const finished = list.filter((w) => w.finishedAt).length;
  return `
    ${renderBodyWeightTrack(list)}
    <p class="muted small center">${finished} workout${finished === 1 ? '' : 's'} completed</p>
    ${list
      .map(
        (w) => `
      <article class="card hist">
        <div class="row between">
          <div class="row gap"><span class="badge">${w.type}</span><b>${formatDate(w.date)}</b>${w.finishedAt ? '' : '<span class="tag">in progress</span>'}</div>
          <div class="row gap">
            <button class="bw-chip" data-action="edit-body-weight" data-id="${w.id}" aria-label="Edit body weight">${w.bodyWeight != null ? `⚖️ ${w.bodyWeight} lb` : '+ Body wt'} <span aria-hidden="true">✎</span></button>
            <button class="icon-btn" data-action="edit-workout" data-id="${w.id}" aria-label="Edit workout">✎</button>
            <button class="icon-btn" data-action="delete-workout" data-id="${w.id}" aria-label="Delete workout">🗑</button>
          </div>
        </div>
        <ul>
          ${w.exercises
            .map((e) => {
              if (isCardio(e)) {
                const dist = num(e.distance, DEFAULT_DISTANCE);
                const inc = num(e.incline, DEFAULT_INCLINE);
                const spd = num(e.speed, DEFAULT_SPEED);
                return `<li class="hist-cardio">
                  <span>${esc(e.name)}</span>
                  <span class="muted">${dist} mi · ${spd} mph · ${inc}%</span>
                  <span class="reps ${w.finishedAt ? (isSuccess(e) ? 'ok' : 'miss') : ''}">${e.done ? '✓' : '–'}</span>
                </li>`;
              }
              return `<li>
                <span>${esc(e.name)}</span>
                <span class="muted">${e.weight} lb</span>
                <span class="reps ${w.finishedAt ? (isSuccess(e) ? 'ok' : 'miss') : ''}">${e.results.map((r) => (r === null ? '–' : r)).join(' ')}</span>
              </li>`;
            })
            .join('')}
        </ul>
      </article>`
      )
      .join('')}`;
}

function renderTemplate(type) {
  const list = data.templates[type];
  return `
    <section class="card">
      <h2>Workout ${type}</h2>
      <ul class="tpl">
        ${list
          .map((t, i) => {
            const summary = isCardio(t)
              ? `${num(t.distance, DEFAULT_DISTANCE)} mi · ${num(t.speed, DEFAULT_SPEED)} mph · ${num(t.incline, DEFAULT_INCLINE)}% incline`
              : `${t.sets}×${t.reps} · next ${nextWeight(t)} lb · +${num(t.increment, 5)}/workout`;
            return `<li>
              <button class="tpl-main" data-action="tpl-edit" data-type="${type}" data-idx="${i}">
                <b>${esc(t.name)}</b>
                <span class="muted small">${summary}</span>
              </button>
              <div class="tpl-ctl">
                <button class="icon-btn" data-action="tpl-move" data-type="${type}" data-idx="${i}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
                <button class="icon-btn" data-action="tpl-move" data-type="${type}" data-idx="${i}" data-dir="1" ${i === list.length - 1 ? 'disabled' : ''} aria-label="Move down">▼</button>
                <button class="icon-btn" data-action="tpl-del" data-type="${type}" data-idx="${i}" aria-label="Remove">✕</button>
              </div>
            </li>`;
          })
          .join('') || '<li class="muted small">No exercises</li>'}
      </ul>
      <button class="btn ghost block" data-action="tpl-add" data-type="${type}">+ Add exercise</button>
    </section>`;
}

function formatSyncTime(iso) {
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function githubStatusHtml() {
  const repo = store.github.repo || DEFAULT_GITHUB_REPO;
  const filename = store.github.filename || DEFAULT_GITHUB_FILENAME;
  if (store.syncing) {
    const label = store.syncAction === 'restore' ? 'Restoring from GitHub…' : 'Backing up to GitHub…';
    return `<p class="small muted" id="github-status">${label}</p>`;
  }
  if (!store.isGitHubConfigured) {
    return `<p class="small muted" id="github-status">Enter a GitHub access token to automatically back up state changes.</p>`;
  }
  if (store.lastError) {
    return `<p class="small error" id="github-status">Error: ${esc(store.lastError)}</p>`;
  }
  if (store.github.dirty) {
    const last = store.github.lastSyncAt ? ` · Last synced ${esc(formatSyncTime(store.github.lastSyncAt))}` : '';
    return `<p class="small muted" id="github-status">Changes pending backup to ${esc(repo)}/${esc(filename)}${last}</p>`;
  }
  if (store.github.lastSyncAt) {
    return `<p class="small ok-text" id="github-status">✓ Synced with ${esc(repo)}/${esc(filename)} · ${esc(formatSyncTime(store.github.lastSyncAt))}</p>`;
  }
  return `<p class="small muted" id="github-status">Ready to sync with ${esc(repo)}/${esc(filename)}.</p>`;
}

function updateSyncUi() {
  renderStorageIndicator();
  if (tab !== 'settings') return;
  const statusEl = $('#github-status');
  if (statusEl) statusEl.outerHTML = githubStatusHtml();
  const backupBtn = view.querySelector('[data-action="github-backup"]');
  const restoreBtn = view.querySelector('[data-action="github-restore"]');
  const disabled = !store.isGitHubConfigured || store.syncing;
  if (backupBtn) {
    backupBtn.disabled = disabled;
    backupBtn.textContent = store.syncing && store.syncAction === 'backup' ? 'Backing up…' : 'Back up now';
  }
  if (restoreBtn) {
    restoreBtn.disabled = disabled;
    restoreBtn.textContent =
      store.syncing && store.syncAction === 'restore' ? 'Restoring…' : 'Restore from GitHub';
  }
}

function renderSettings() {
  const s = data.settings;
  const gh = store.github;
  const notif = 'Notification' in window ? Notification.permission : 'unsupported';
  const ghDisabled = !store.isGitHubConfigured || store.syncing;

  return `
    ${renderTemplate('A')}
    ${renderTemplate('B')}
    <section class="card">
      <h2>Training</h2>
      <label class="field"><span>Rest timer (seconds)</span>
        <input type="number" inputmode="numeric" min="10" max="900" step="5" data-setting="restSeconds" value="${s.restSeconds}"></label>
      <label class="field"><span>Bar weight (lb)</span>
        <input type="number" inputmode="decimal" min="0" step="2.5" data-setting="barWeight" value="${s.barWeight}"></label>
      <label class="field toggle"><span>Only add weight when all sets &amp; reps were completed</span>
        <input type="checkbox" data-setting="onlyIncreaseOnSuccess" ${s.onlyIncreaseOnSuccess ? 'checked' : ''}></label>
    </section>
    <section class="card">
      <h2>Notifications</h2>
      <p class="small">${
        notif === 'granted' ? 'Enabled — the rest timer shows a notification with time remaining.'
        : notif === 'denied' ? 'Blocked. Enable notifications for this site in your browser settings.'
        : notif === 'unsupported' ? 'Not supported in this browser.'
        : 'Allow notifications to see the rest timer outside the app.'}</p>
      ${notif === 'default' ? '<button class="btn ghost block" data-action="notif-enable">Enable notifications</button>' : ''}
    </section>
    <section class="card">
      <h2>GitHub Backup</h2>
      <p class="small muted">State is always stored in browser localStorage and backed up to GitHub when an access token is provided.</p>
      <label class="field"><span>Repository</span>
        <input type="text" data-github="repo" placeholder="${DEFAULT_GITHUB_REPO}" value="${esc(gh.repo)}" spellcheck="false" autocomplete="off"></label>
      <label class="field"><span>Backup filename</span>
        <input type="text" data-github="filename" placeholder="${DEFAULT_GITHUB_FILENAME}" value="${esc(gh.filename)}" spellcheck="false" autocomplete="off"></label>
      <label class="field"><span>Access token</span>
        <input type="password" data-github="token" placeholder="ghp_… or github_pat_…" value="${esc(gh.token)}" spellcheck="false" autocomplete="off"></label>
      <p class="muted small">Requires Contents read &amp; write permission on the repository. Token is saved only in localStorage on this device.</p>
      ${githubStatusHtml()}
      <div class="row gap backup-actions">
        <button class="btn primary grow" data-action="github-backup" ${ghDisabled ? 'disabled' : ''}>${store.syncing && store.syncAction === 'backup' ? 'Backing up…' : 'Back up now'}</button>
        <button class="btn ghost grow" data-action="github-restore" ${ghDisabled ? 'disabled' : ''}>${store.syncing && store.syncAction === 'restore' ? 'Restoring…' : 'Restore from GitHub'}</button>
      </div>
    </section>
    <section class="card">
      <h2>Local Storage</h2>
      <p class="small muted">Download a JSON copy of your localStorage data or import a JSON file.</p>
      <div class="row gap">
        <button class="btn ghost grow" data-action="export">Export JSON</button>
        <button class="btn ghost grow" data-action="import">Import JSON</button>
      </div>
    </section>
    <p class="muted small center">Stronglifts 5×5 tracker · stored in localStorage</p>`;
}

function renderStorageIndicator() {
  const el = $('#storage-indicator');
  if (!el) return;
  if (store.syncing) {
    el.textContent = store.syncAction === 'restore' ? '☁️ Restoring…' : '☁️ Syncing…';
    el.classList.remove('warn');
  } else if (!store.isGitHubConfigured) {
    el.textContent = '📱 Local';
    el.classList.remove('warn');
  } else if (store.lastError) {
    el.textContent = '⚠️ Sync failed';
    el.classList.add('warn');
  } else if (store.github.dirty) {
    el.textContent = '☁️ Pending';
    el.classList.remove('warn');
  } else {
    el.textContent = '☁️ Synced';
    el.classList.remove('warn');
  }
}

// ---------- Timer bar ----------
function renderTimer(rem, dur, label) {
  const bar = $('#timer');
  const wasHidden = bar.hidden;
  bar.hidden = false;
  document.body.classList.add('timer-on');
  $('#timer-time').textContent = fmt(rem);
  $('#timer-label').textContent = label || 'Rest';
  $('#timer-progress').style.transform = `scaleX(${dur ? rem / dur : 0})`;
  if (wasHidden) {
    document.documentElement.style.setProperty('--timer-actual-h', `${bar.offsetHeight}px`);
  }
}
function hideTimer() {
  $('#timer').hidden = true;
  document.body.classList.remove('timer-on');
}

// ---------- Banner / toast ----------
function showBanner(msg, btn) {
  const el = $('#banner');
  el.innerHTML = `<span>${esc(msg)}</span>${btn ? `<button class="btn small" data-action="${btn.action}">${esc(btn.label)}</button>` : ''}<button class="icon-btn" data-action="banner-close" aria-label="Dismiss">✕</button>`;
  el.hidden = false;
}
const hideBanner = () => ($('#banner').hidden = true);

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach((t) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.25, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.2);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + t);
      o.stop(ctx.currentTime + t + 0.2);
    });
  } catch { /* ignore */ }
}

// ============================================================
// Modals
// ============================================================
function openModal(html, { locked = false } = {}) {
  modal.innerHTML = html;
  modal.dataset.locked = locked ? '1' : '';
  if (!modal.open) modal.showModal();
}
function closeModal() {
  modal.dataset.locked = '';
  if (modal.open) modal.close();
}
modal.addEventListener('cancel', (e) => {
  if (modal.dataset.locked) e.preventDefault();
});
modal.addEventListener('click', (e) => {
  // tap on backdrop closes (when not locked)
  if (e.target === modal && !modal.dataset.locked) closeModal();
});

function weightModal(exIdx) {
  const w = currentWorkout();
  const ex = w.exercises[exIdx];
  const inc = num(ex.increment, 5);
  openModal(`
    <form class="sheet" id="weight-form">
      <h2>${esc(ex.name)}</h2>
      <div class="stepper">
        <button type="button" class="btn round" data-step="-${inc}">−${inc}</button>
        <input id="weight-input" type="number" inputmode="decimal" step="any" min="0" value="${ex.weight}" aria-label="Weight in lb">
        <button type="button" class="btn round" data-step="${inc}">+${inc}</button>
      </div>
      <p class="muted small center" id="plate-info">${plates(ex.weight)}</p>
      <div class="row gap">
        <button type="button" class="btn ghost grow" data-action="modal-close">Cancel</button>
        <button type="submit" class="btn primary grow">Save</button>
      </div>
    </form>`);
  const input = $('#weight-input');
  const update = () => ($('#plate-info').textContent = plates(num(input.value, 0)));
  input.addEventListener('input', update);
  modal.querySelectorAll('[data-step]').forEach((b) =>
    b.addEventListener('click', () => {
      input.value = Math.max(0, round(num(input.value, 0) + num(b.dataset.step, 0)));
      update();
    })
  );
  $('#weight-form').onsubmit = (e) => {
    e.preventDefault();
    ex.weight = Math.max(0, round(num(input.value, ex.weight)));
    closeModal();
    persist();
    render();
  };
}

function bodyWeightModal(workoutId) {
  const w = data.workouts.find((x) => x.id === workoutId);
  if (!w) return;
  const lastBw = lastBodyWeight(w.id);
  const initial = w.bodyWeight ?? lastBw ?? '';
  openModal(`
    <form class="sheet" id="bw-form">
      <h2>Body Weight · ${formatDate(w.date)}</h2>
      <div class="stepper">
        <button type="button" class="btn round" data-step="-1">−1</button>
        <input id="bw-modal-input" type="number" inputmode="decimal" step="any" min="0" max="1000" placeholder="—" value="${initial}" aria-label="Body weight in lb">
        <button type="button" class="btn round" data-step="1">+1</button>
      </div>
      <p class="muted small center">${lastBw != null ? `Previous logged: ${lastBw} lb` : 'Enter body weight in lb (leave blank to clear)'}</p>
      <div class="row gap">
        <button type="button" class="btn ghost grow" data-action="modal-close">Cancel</button>
        ${w.bodyWeight != null ? '<button type="button" class="btn ghost danger" id="bw-clear">Clear</button>' : ''}
        <button type="submit" class="btn primary grow">Save</button>
      </div>
    </form>`);
  const input = $('#bw-modal-input');
  modal.querySelectorAll('[data-step]').forEach((b) =>
    b.addEventListener('click', () => {
      const base = num(input.value, lastBw ?? 150);
      input.value = Math.max(0, round(base + num(b.dataset.step, 0)));
    })
  );
  $('#bw-clear')?.addEventListener('click', () => {
    w.bodyWeight = null;
    closeModal();
    persist();
    render();
  });
  $('#bw-form').onsubmit = (e) => {
    e.preventDefault();
    w.bodyWeight = parseBodyWeight(input.value);
    closeModal();
    persist();
    render();
  };
}

const allExerciseNames = () => [
  ...new Set([
    ...data.templates.A.map((x) => x.name),
    ...data.templates.B.map((x) => x.name),
    ...data.workouts.flatMap((w) => w.exercises.map((e) => e.name)),
  ]),
];

function workoutEditModal(workoutId) {
  const w = data.workouts.find((x) => x.id === workoutId);
  if (!w) return;
  const rows = w.exercises
    .map((ex, i) => {
      const summary = isCardio(ex)
        ? `${num(ex.distance, DEFAULT_DISTANCE)} mi · ${num(ex.speed, DEFAULT_SPEED)} mph · ${num(ex.incline, DEFAULT_INCLINE)}% · ${ex.done ? 'done' : 'not done'}`
        : `${ex.sets}×${ex.reps} · ${ex.weight} lb · ${ex.results.map((r) => (r === null ? '–' : r)).join(' ')}`;
      return `<li>
        <button type="button" class="tpl-main" data-we-edit="${i}">
          <b>${esc(ex.name)}</b>
          <span class="muted small">${summary}</span>
        </button>
        <div class="tpl-ctl">
          <button type="button" class="icon-btn" data-we-move="${i}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
          <button type="button" class="icon-btn" data-we-move="${i}" data-dir="1" ${i === w.exercises.length - 1 ? 'disabled' : ''} aria-label="Move down">▼</button>
          <button type="button" class="icon-btn" data-we-del="${i}" aria-label="Remove ${esc(ex.name)}">✕</button>
        </div>
      </li>`;
    })
    .join('');

  openModal(`
    <div class="sheet">
      <h2>Edit Workout ${w.type}</h2>
      <p class="muted small">${formatDate(w.date)}${w.finishedAt ? '' : ' · in progress'}</p>
      <ul class="tpl">${rows || '<li class="muted small">No exercises</li>'}</ul>
      <button type="button" class="btn ghost block" id="we-add">+ Add exercise</button>
      <button type="button" class="btn primary block" data-action="modal-close">Done</button>
    </div>`);

  modal.querySelectorAll('[data-we-edit]').forEach((b) =>
    b.addEventListener('click', () => workoutExModal(workoutId, +b.dataset.weEdit, { returnToList: true }))
  );
  modal.querySelectorAll('[data-we-move]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = +b.dataset.weMove;
      const j = i + +b.dataset.dir;
      if (j < 0 || j >= w.exercises.length) return;
      [w.exercises[i], w.exercises[j]] = [w.exercises[j], w.exercises[i]];
      persist();
      render();
      workoutEditModal(workoutId);
    })
  );
  modal.querySelectorAll('[data-we-del]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = +b.dataset.weDel;
      const ex = w.exercises[i];
      if (!ex || !confirm(`Remove ${ex.name} from this workout?`)) return;
      w.exercises.splice(i, 1);
      if (!w.finishedAt && isWorkoutComplete(w)) timer.stop();
      persist();
      render();
      workoutEditModal(workoutId);
    })
  );
  $('#we-add').addEventListener('click', () => workoutExModal(workoutId, null, { returnToList: true }));
}

function workoutExModal(workoutId, exIdx, { returnToList = false } = {}) {
  const w = data.workouts.find((x) => x.id === workoutId);
  if (!w) return;
  const editing = exIdx != null;
  const ex = editing
    ? w.exercises[exIdx]
    : {
        name: '',
        sets: 5,
        reps: 5,
        increment: 5,
        weight: 45,
        results: Array(5).fill(null),
        distance: DEFAULT_DISTANCE,
        incline: DEFAULT_INCLINE,
        speed: DEFAULT_SPEED,
        done: false,
      };
  let kind = editing && isCardio(ex) ? 'cardio' : 'strength';
  let setValues = !isCardio(ex) && Array.isArray(ex.results) ? [...ex.results] : Array(ex.sets ?? 5).fill(null);
  const allNames = allExerciseNames();
  const back = () => (returnToList ? workoutEditModal(workoutId) : closeModal());

  openModal(`
    <form class="sheet" id="we-ex-form">
      <h2>${editing ? 'Edit' : 'Add'} exercise · ${formatDate(w.date)}</h2>
      <div class="field">
        <span>Type</span>
        <div class="seg seg-full" role="group" aria-label="Exercise type">
          <button type="button" class="${kind === 'strength' ? 'on' : ''}" data-we-kind="strength">Strength</button>
          <button type="button" class="${kind === 'cardio' ? 'on' : ''}" data-we-kind="cardio">Cardio</button>
        </div>
      </div>
      <label class="field"><span>Name</span>
        <input name="name" required maxlength="40" list="workout-ex-names" value="${esc(ex.name)}" placeholder="${kind === 'cardio' ? 'e.g. Treadmill' : 'e.g. Chin-ups'}"></label>
      <datalist id="workout-ex-names">${allNames.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
      <div id="we-strength-fields" ${kind === 'cardio' ? 'hidden' : ''}>
        <div class="grid2">
          <label class="field"><span>Sets</span><input name="sets" type="number" inputmode="numeric" min="1" max="20" required value="${ex.sets ?? 5}"></label>
          <label class="field"><span>Reps</span><input name="reps" type="number" inputmode="numeric" min="1" max="50" required value="${ex.reps ?? 5}"></label>
          <label class="field"><span>Weight (lb)</span><input name="weight" type="number" inputmode="decimal" step="any" min="0" required value="${ex.weight ?? 45}"></label>
          <label class="field"><span>Increase / workout</span><input name="increment" type="number" inputmode="decimal" step="any" min="0" required value="${num(ex.increment, 5)}"></label>
        </div>
        <div class="field">
          <span>Logged reps per set (blank = unlogged)</span>
          <div class="set-edit-grid" id="we-set-inputs"></div>
        </div>
      </div>
      <div id="we-cardio-fields" ${kind === 'strength' ? 'hidden' : ''}>
        <div class="grid3">
          <label class="field"><span>Distance (mi)</span><input name="distance" type="number" inputmode="decimal" step="any" min="0" required value="${num(ex.distance, DEFAULT_DISTANCE)}"></label>
          <label class="field"><span>Incline (%)</span><input name="incline" type="number" inputmode="decimal" step="any" min="0" max="50" required value="${num(ex.incline, DEFAULT_INCLINE)}"></label>
          <label class="field"><span>Speed (mph)</span><input name="speed" type="number" inputmode="decimal" step="any" min="0" max="30" required value="${num(ex.speed, DEFAULT_SPEED)}"></label>
        </div>
        <label class="field toggle"><span>Completed</span>
          <input type="checkbox" name="done" ${ex.done ? 'checked' : ''}></label>
      </div>
      <div class="row gap">
        <button type="button" class="btn ghost grow" id="we-cancel">Cancel</button>
        ${editing ? '<button type="button" class="btn ghost danger" id="we-remove">Remove</button>' : ''}
        <button type="submit" class="btn primary grow">Save</button>
      </div>
    </form>`);

  const strengthBox = $('#we-strength-fields');
  const cardioBox = $('#we-cardio-fields');
  const nameInput = modal.querySelector('input[name="name"]');
  const setsInput = modal.querySelector('input[name="sets"]');
  const repsInput = modal.querySelector('input[name="reps"]');
  const setInputsWrap = $('#we-set-inputs');

  const readSetInputs = () => {
    setInputsWrap.querySelectorAll('input[data-set-idx]').forEach((inp) => {
      const idx = +inp.dataset.setIdx;
      const raw = inp.value.trim();
      setValues[idx] = raw === '' ? null : Math.max(0, Math.round(num(raw, 0)));
    });
  };

  const renderSetInputs = () => {
    const count = Math.min(20, Math.max(1, Math.round(num(setsInput.value, 5))));
    const target = Math.max(1, Math.round(num(repsInput.value, 5)));
    while (setValues.length < count) setValues.push(null);
    if (setValues.length > count) setValues.length = count;
    setInputsWrap.innerHTML = setValues
      .map(
        (v, idx) =>
          `<input type="number" inputmode="numeric" min="0" max="99" data-set-idx="${idx}" placeholder="${target}" value="${v ?? ''}" aria-label="Set ${idx + 1} reps">`
      )
      .join('');
    setInputsWrap.querySelectorAll('input[data-set-idx]').forEach((inp) =>
      inp.addEventListener('input', readSetInputs)
    );
  };

  const syncKind = () => {
    const cardio = kind === 'cardio';
    strengthBox.hidden = cardio;
    cardioBox.hidden = !cardio;
    strengthBox.querySelectorAll('input').forEach((i) => (i.disabled = cardio));
    cardioBox.querySelectorAll('input').forEach((i) => (i.disabled = !cardio));
    nameInput.placeholder = cardio ? 'e.g. Treadmill' : 'e.g. Chin-ups';
    modal.querySelectorAll('[data-we-kind]').forEach((b) =>
      b.classList.toggle('on', b.dataset.weKind === kind)
    );
  };

  renderSetInputs();
  syncKind();

  setsInput.addEventListener('input', () => {
    readSetInputs();
    renderSetInputs();
  });
  repsInput.addEventListener('input', () => {
    const target = Math.max(1, Math.round(num(repsInput.value, 5)));
    setInputsWrap.querySelectorAll('input').forEach((inp) => (inp.placeholder = target));
  });
  modal.querySelectorAll('[data-we-kind]').forEach((b) =>
    b.addEventListener('click', () => {
      kind = b.dataset.weKind;
      syncKind();
    })
  );
  $('#we-cancel').addEventListener('click', back);
  $('#we-remove')?.addEventListener('click', () => {
    if (!confirm(`Remove ${ex.name} from this workout?`)) return;
    w.exercises.splice(exIdx, 1);
    if (!w.finishedAt && isWorkoutComplete(w)) timer.stop();
    persist();
    render();
    back();
  });
  $('#we-ex-form').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get('name')).trim();
    if (!name) return;
    let next;
    if (kind === 'cardio') {
      next = {
        name,
        kind: 'cardio',
        distance: Math.max(0, round(num(f.get('distance'), DEFAULT_DISTANCE))),
        incline: Math.max(0, round(num(f.get('incline'), DEFAULT_INCLINE))),
        speed: Math.max(0, round(num(f.get('speed'), DEFAULT_SPEED))),
        done: Boolean(f.get('done')),
      };
    } else {
      readSetInputs();
      const sets = Math.min(20, Math.max(1, Math.round(num(f.get('sets'), 5))));
      const reps = Math.max(1, Math.round(num(f.get('reps'), 5)));
      const results = Array.from({ length: sets }, (_, i) => (i < setValues.length ? setValues[i] : null));
      next = {
        name,
        sets,
        reps,
        increment: Math.max(0, num(f.get('increment'), 5)),
        weight: Math.max(0, round(num(f.get('weight'), 45))),
        results,
      };
    }
    if (editing) w.exercises[exIdx] = next;
    else w.exercises.push(next);
    if (!w.finishedAt && isWorkoutComplete(w)) timer.stop();
    persist();
    render();
    back();
  };
}

function templateModal(type, idx) {
  const editing = idx != null;
  const t = editing
    ? data.templates[type][idx]
    : { name: '', sets: 5, reps: 5, increment: 5, startWeight: 45, distance: DEFAULT_DISTANCE, incline: DEFAULT_INCLINE, speed: DEFAULT_SPEED };
  let kind = editing && isCardio(t) ? 'cardio' : 'strength';
  const allNames = [...new Set([...data.templates.A, ...data.templates.B].map((x) => x.name))];
  const initWeight = editing && !isCardio(t) ? nextWeight(t) : (t.startWeight ?? 45);
  openModal(`
    <form class="sheet" id="tpl-form">
      <h2>${editing ? 'Edit' : 'Add'} exercise · Workout ${type}</h2>
      <div class="field">
        <span>Type</span>
        <div class="seg seg-full" role="group" aria-label="Exercise type">
          <button type="button" class="${kind === 'strength' ? 'on' : ''}" data-tpl-kind="strength">Strength</button>
          <button type="button" class="${kind === 'cardio' ? 'on' : ''}" data-tpl-kind="cardio">Cardio</button>
        </div>
      </div>
      <label class="field"><span>Name</span>
        <input name="name" required maxlength="40" list="ex-names" value="${esc(t.name)}" placeholder="${kind === 'cardio' ? 'e.g. Treadmill' : 'e.g. Chin-ups'}"></label>
      <datalist id="ex-names">${allNames.map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
      <div class="grid2" id="tpl-strength-fields" ${kind === 'cardio' ? 'hidden' : ''}>
        <label class="field"><span>Sets</span><input name="sets" type="number" inputmode="numeric" min="1" max="20" required value="${t.sets ?? 5}"></label>
        <label class="field"><span>Reps</span><input name="reps" type="number" inputmode="numeric" min="1" max="50" required value="${t.reps ?? 5}"></label>
        <label class="field"><span>Next weight (lb)</span><input name="weight" type="number" inputmode="decimal" step="any" min="0" required value="${initWeight}"></label>
        <label class="field"><span>Increase / workout</span><input name="increment" type="number" inputmode="decimal" step="any" min="0" required value="${num(t.increment, 5)}"></label>
      </div>
      <div class="grid3" id="tpl-cardio-fields" ${kind === 'strength' ? 'hidden' : ''}>
        <label class="field"><span>Distance (mi)</span><input name="distance" type="number" inputmode="decimal" step="any" min="0" required value="${num(t.distance, DEFAULT_DISTANCE)}"></label>
        <label class="field"><span>Incline (%)</span><input name="incline" type="number" inputmode="decimal" step="any" min="0" max="50" required value="${num(t.incline, DEFAULT_INCLINE)}"></label>
        <label class="field"><span>Speed (mph)</span><input name="speed" type="number" inputmode="decimal" step="any" min="0" max="30" required value="${num(t.speed, DEFAULT_SPEED)}"></label>
      </div>
      <div class="row gap">
        <button type="button" class="btn ghost grow" data-action="modal-close">Cancel</button>
        <button type="submit" class="btn primary grow">Save</button>
      </div>
    </form>`);
  const strengthBox = $('#tpl-strength-fields');
  const cardioBox = $('#tpl-cardio-fields');
  const nameInput = modal.querySelector('input[name="name"]');
  const syncKind = () => {
    const cardio = kind === 'cardio';
    strengthBox.hidden = cardio;
    cardioBox.hidden = !cardio;
    strengthBox.querySelectorAll('input').forEach((i) => (i.disabled = cardio));
    cardioBox.querySelectorAll('input').forEach((i) => (i.disabled = !cardio));
    nameInput.placeholder = cardio ? 'e.g. Treadmill' : 'e.g. Chin-ups';
    modal.querySelectorAll('[data-tpl-kind]').forEach((b) =>
      b.classList.toggle('on', b.dataset.tplKind === kind)
    );
  };
  syncKind();
  modal.querySelectorAll('[data-tpl-kind]').forEach((b) =>
    b.addEventListener('click', () => {
      kind = b.dataset.tplKind;
      syncKind();
    })
  );
  $('#tpl-form').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const name = String(f.get('name')).trim();
    if (!name) return;
    let next;
    if (kind === 'cardio') {
      next = {
        id: editing ? t.id : uid(),
        name,
        kind: 'cardio',
        distance: Math.max(0, round(num(f.get('distance'), DEFAULT_DISTANCE))),
        incline: Math.max(0, round(num(f.get('incline'), DEFAULT_INCLINE))),
        speed: Math.max(0, round(num(f.get('speed'), DEFAULT_SPEED))),
      };
      if (editing && !isCardio(t)) delete data.overrides[keyOf(t.name)];
    } else {
      next = {
        id: editing ? t.id : uid(),
        name,
        sets: Math.max(1, Math.round(num(f.get('sets'), 5))),
        reps: Math.max(1, Math.round(num(f.get('reps'), 5))),
        increment: Math.max(0, num(f.get('increment'), 5)),
      };
      const weight = Math.max(0, round(num(f.get('weight'), 45)));
      const k = keyOf(name);
      if (editing && keyOf(t.name) !== k) delete data.overrides[keyOf(t.name)];
      const last = lastPerformance(name);
      if (!last || isCardio(last)) {
        next.startWeight = weight;
        delete data.overrides[k];
      } else {
        next.startWeight = t.startWeight ?? weight;
        if (weight === historyWeight(next)) delete data.overrides[k];
        else data.overrides[k] = weight;
      }
    }
    if (editing) data.templates[type][idx] = next;
    else data.templates[type].push(next);
    closeModal();
    persist();
    render();
  };
}

// ============================================================
// Actions
// ============================================================
async function ensureNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch { /* ignore */ }
  }
}

const actions = {
  goto: (el) => { tab = el.dataset.tab; render(); },
  'pick-type': (el) => { pendingType = el.dataset.type; render(); },
  'start-workout': (el) => { ensureNotificationPermission(); startWorkout(el.dataset.type); },
  'set-tap': (el) => tapSet(+el.dataset.ex, +el.dataset.set),
  'cardio-toggle': (el) => toggleCardio(+el.dataset.ex),
  'edit-weight': (el) => weightModal(+el.dataset.ex),
  'edit-body-weight': (el) => bodyWeightModal(el.dataset.id),
  'edit-workout': (el) => workoutEditModal(el.dataset.id),
  'workout-ex-add': (el) => workoutExModal(el.dataset.id, null),
  'workout-ex-edit': (el) => workoutExModal(el.dataset.id, +el.dataset.ex),
  'finish-workout': finishWorkout,
  'discard-workout': discardWorkout,
  'delete-workout': (el) => {
    const w = data.workouts.find((x) => x.id === el.dataset.id);
    if (!w || !confirm(`Delete Workout ${w.type} from ${formatDate(w.date)}?`)) return;
    if (!w.finishedAt) timer.stop();
    data.workouts = data.workouts.filter((x) => x !== w);
    persist();
    render();
  },
  'tpl-add': (el) => templateModal(el.dataset.type, null),
  'tpl-edit': (el) => templateModal(el.dataset.type, +el.dataset.idx),
  'tpl-del': (el) => {
    const list = data.templates[el.dataset.type];
    const i = +el.dataset.idx;
    if (!confirm(`Remove ${list[i].name} from Workout ${el.dataset.type}?`)) return;
    list.splice(i, 1);
    persist();
    render();
  },
  'tpl-move': (el) => {
    const list = data.templates[el.dataset.type];
    const i = +el.dataset.idx;
    const j = i + +el.dataset.dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    persist();
    render();
  },
  'notif-enable': async () => { await ensureNotificationPermission(); render(); },
  'modal-close': closeModal,
  'banner-close': hideBanner,
  'timer-add': () => timer.add(30),
  'timer-skip': () => timer.stop(),

  // ---- GitHub backup / restore ----
  'github-backup': async () => {
    try {
      store.save(data, { sync: false });
      const res = await store.backup({
        confirmOverwrite: ({ remoteWorkouts, fullName, filename }) =>
          confirm(
            `${fullName} (${filename}) already has ${remoteWorkouts} workout(s), while this device has 0. Overwrite GitHub backup anyway?`
          ),
      });
      if (res.status === 'cancelled') return;
      if (tab === 'settings') render();
      toast(res.status === 'unchanged' ? 'GitHub backup already up to date' : `Backed up to ${res.repo}`);
    } catch (err) {
      console.error(err);
      toast(`Backup failed: ${err.message}`);
    }
  },
  'github-restore': async () => {
    try {
      const { data: parsed, repo, filename } = await store.fetchRestore();
      const count = parsed.workouts.length;
      if (
        !confirm(
          `Replace current state with ${count} workout${count === 1 ? '' : 's'} from ${repo} (${filename})?`
        )
      ) {
        return;
      }
      data = normalize(parsed);
      pendingType = null;
      pendingBodyWeight = null;
      timer.stop();
      store.applyRestored(data);
      render();
      toast(`Restored ${count} workout${count === 1 ? '' : 's'} from GitHub`);
    } catch (err) {
      console.error(err);
      toast(`Restore failed: ${err.message}`);
    }
  },

  // ---- import / export ----
  export: () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `stronglifts-${todayStr()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  },
  import: () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!Array.isArray(parsed.workouts)) throw new Error('Not a Stronglifts data file');
        if (!confirm(`Replace current data with ${parsed.workouts.length} workout(s) from ${file.name}?`)) return;
        data = normalize(parsed);
        timer.stop();
        persist();
        render();
        toast('Data imported');
      } catch (err) {
        alert(`Import failed: ${err.message}`);
      }
    };
    input.click();
  },
};

document.addEventListener('click', (e) => {
  const tabBtn = e.target.closest('.tabs button');
  if (tabBtn) {
    tab = tabBtn.dataset.tab;
    render();
    window.scrollTo(0, 0);
    return;
  }
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) {
    e.preventDefault();
    fn(el);
  }
});

view.addEventListener('input', (e) => {
  const ghKey = e.target.dataset.github;
  if (ghKey) {
    store.setGitHubConfig({ [ghKey]: e.target.value });
    return;
  }
  const cardioField = e.target.dataset.cardio;
  if (cardioField) {
    const w = currentWorkout();
    const ex = w?.exercises[+e.target.dataset.ex];
    if (ex && isCardio(ex)) {
      const val = parseFloat(e.target.value);
      if (Number.isFinite(val) && val >= 0) {
        ex[cardioField] = round(val);
        persist();
      }
    }
    return;
  }
  if (e.target.id !== 'body-weight-input') return;
  const bw = parseBodyWeight(e.target.value);
  const w = currentWorkout();
  if (w) {
    w.bodyWeight = bw;
    persist();
  } else {
    pendingBodyWeight = bw;
  }
});

view.addEventListener('change', (e) => {
  const ghKey = e.target.dataset.github;
  if (ghKey) {
    store.setGitHubConfig({ [ghKey]: e.target.value });
    store.finalizeGitHubDefaults();
    if (ghKey === 'repo' && !e.target.value.trim()) e.target.value = store.github.repo;
    if (ghKey === 'filename' && !e.target.value.trim()) e.target.value = store.github.filename;
    return;
  }
  const cardioField = e.target.dataset.cardio;
  if (cardioField) {
    const w = currentWorkout();
    const ex = w?.exercises[+e.target.dataset.ex];
    if (ex && isCardio(ex)) {
      const defaults = { distance: DEFAULT_DISTANCE, incline: DEFAULT_INCLINE, speed: DEFAULT_SPEED };
      const val = parseFloat(e.target.value);
      const nextVal = Number.isFinite(val) && val >= 0 ? round(val) : defaults[cardioField];
      ex[cardioField] = nextVal;
      e.target.value = nextVal;
      persist();
    }
    return;
  }
  const key = e.target.dataset.setting;
  if (!key) return;
  if (e.target.type === 'checkbox') data.settings[key] = e.target.checked;
  else data.settings[key] = Math.max(0, num(e.target.value, data.settings[key]));
  persist();
});

$('#storage-indicator').addEventListener('click', () => {
  tab = 'settings';
  render();
});

// The service worker owns the timer notification; when the user presses +30s /
// Skip on it (or it expires) the new state is synced back to the page.
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type !== 'timer-sync') return;
  timer.applyRemote(e.data.state, { done: !!e.data.done });
});

// When an updated service worker takes over, reload so page and worker match.
// (Workout and timer state are persisted, so nothing is lost.)
if (navigator.serviceWorker?.controller) {
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    timer.refresh();
    if (tab === 'today') render(); // date may have rolled over
  }
});

// ============================================================
// Boot
// ============================================================
function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((err) => console.warn('SW registration failed', err));
  }

  store.init();
  const loaded = store.load();
  data = normalize(loaded);
  if (!loaded) store.save(data, { sync: false });
  render();

  timer.restore();
}

boot();
