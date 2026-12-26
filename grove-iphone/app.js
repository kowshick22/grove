'use strict';

/* Grove — a planner for daily life
   Everything persists in localStorage. No server, no accounts. */

/* ---------------- date helpers (noon-based to dodge DST drift) --------------- */

const atNoon = (d) => { const x = new Date(d); x.setHours(12, 0, 0, 0); return x; };

function fmtKey(d) {
  const x = atNoon(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
function parseKey(k) {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}
function addDays(k, n) {
  const d = parseKey(k);
  d.setDate(d.getDate() + n);
  return fmtKey(d);
}
const todayKey = () => fmtKey(new Date());
const nowStamp = () => Date.now();

/* ---------------- state ---------------- */

const KEY = 'grove.v1';

const COLOR_HEX = {
  sage: '#f3b9c7', sky: '#f6d3b4', bloom: '#ef8fb0',
  amber: '#f3cf8e', violet: '#d9b3e6', peach: '#f0a58c',
};

function freshState() {
  return { v: 1, h: [], days: {}, tasks: {}, events: [], settings: { grace: 1, name: '', sound: true, buzz: true } };
}

var groveFresh = false;      // true when this run started with no saved data at all
function loadState() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) { groveFresh = true; return freshState(); }
    const s = JSON.parse(raw);
    if (!s || !Array.isArray(s.h) || typeof s.days !== 'object') return freshState();
    s.settings = Object.assign({ grace: 1, name: '', sound: true, buzz: true }, s.settings || {});
    s.tasks = s.tasks || {};
    s.events = Array.isArray(s.events) ? s.events : [];
    return s;
  } catch (e) {
    console.warn('Grove: could not read saved data', e);
    return freshState();
  }
}

let state = loadState();
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); }
  catch (e) { console.warn('Grove: save failed', e); }
  ghSchedule();
}

const uid = () => Math.random().toString(36).slice(2, 10);

/* ---------------- derivations ---------------- */

const activeHabits = (key = todayKey()) =>
  state.h.filter((h) => !h.archived && (h.createdAt || '0000-00-00') <= key);

function ensureDay(key) {
  if (!state.days[key]) state.days[key] = { habits: {} };
  if (!state.days[key].habits) state.days[key].habits = {};
  return state.days[key];
}

function val(key, h) {
  const d = state.days[key];
  return d && d.habits && d.habits[h.id] != null ? d.habits[h.id] : 0;
}

function isDone(h, key) {
  return h.type === 'count' ? val(key, h) >= h.target : val(key, h) >= 1;
}

function streakDone(h, key) {
  if (isDone(h, key)) return true;
  // kind rule for count habits: 7/8 of the target still counts toward a streak,
  // so 7 of 8 glasses never nukes a two-year run
  if (h.type === 'count') return val(key, h) >= Math.ceil(h.target * 0.875);
  return false;
}

/* streak: consecutive days done, walking back from asOf.
   Today pending never burns grace; up to `grace` missed days are forgiven. */
function streak(h, asOf = todayKey()) {
  const grace = state.settings.grace || 0;
  const start = h.createdAt || '0000-00-00';
  let n = 0, miss = 0, k = asOf;
  for (let i = 0; i < 3000; i++) {
    if (k < start) break;
    if (streakDone(h, k)) { n++; miss = 0; }
    else if (!(i === 0 && k === asOf)) {          // today still pending: don't count it as a miss
      miss++;
      if (miss > grace) break;
    }
    k = addDays(k, -1);
  }
  return n;
}

function bestStreak(h) {
  const start = h.createdAt || todayKey();
  const end = todayKey();
  const grace = state.settings.grace || 0;
  let best = 0, cur = 0, miss = 0, k = start;
  while (k <= end) {
    if (streakDone(h, k)) { cur++; miss = 0; if (cur > best) best = cur; }
    else {
      miss++;
      if (miss > grace) { cur = 0; miss = 0; }
    }
    k = addDays(k, 1);
  }
  return best;
}

function completionRatio(key) {
  const hs = activeHabits(key);
  if (!hs.length) return null;
  let done = 0;
  for (const h of hs) if (isDone(h, key)) done++;
  return done / hs.length;
}

function xpTotal() {
  let xp = 0;
  for (const key of Object.keys(state.days)) {
    const d = state.days[key];
    if (!d || !d.habits) continue;
    const hs = activeHabits(key);
    let done = 0;
    for (const h of hs) {
      const v = d.habits[h.id] || 0;
      if (h.type === 'count') {
        if (v <= 0) continue;
        if (v >= h.target) { xp += 10; done++; }
        else if (v >= h.target * 0.5) xp += 4;
        else xp += 2;
      } else if (v >= 1) { xp += 10; done++; }
    }
    if (hs.length && done === hs.length) xp += 25;
  }
  for (const list of Object.values(state.tasks)) {
    for (const t of list) if (t.done) xp += 5;
  }
  return xp;
}

function levelInfo(xp) {
  const level = Math.floor(Math.sqrt(xp / 120)) + 1;
  const curAt = Math.pow(level - 1, 2) * 120;
  const nextAt = Math.pow(level, 2) * 120;
  return { level, pct: Math.round(((xp - curAt) / (nextAt - curAt)) * 100), nextAt, toNext: nextAt - xp };
}

/* ---------------- DOM helpers ---------------- */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/* ---------------- toast (with undo) ---------------- */

const toastEl = $('#toast');
const toastMsg = $('#toastMsg');
const toastAction = $('#toastAction');
let toastTimer = null, toastDeadline = 0, toastCb = null;

function hideToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  toastEl.classList.add('hide-fast');
  toastEl.classList.remove('show');
  setTimeout(() => toastEl.classList.remove('hide-fast'), 260);
}

function showToast(msg, actionLabel, cb) {
  clearTimeout(toastTimer);
  toastMsg.textContent = msg;
  toastCb = cb || null;
  if (actionLabel && cb) {
    toastAction.hidden = false;
    toastAction.textContent = actionLabel;
  } else {
    toastAction.hidden = true;
  }
  toastEl.classList.remove('hide-fast');
  requestAnimationFrame(() => toastEl.classList.add('show'));
  toastDeadline = nowStamp() + 5000;
  toastTimer = setTimeout(hideToast, 5000);
}

toastAction.addEventListener('click', () => {
  const cb = toastCb;
  toastCb = null;
  hideToast();
  if (cb) cb();
});

// pause the undo window while the tab is hidden — an undo you never saw is no undo
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = -Math.max(0, toastDeadline - nowStamp()); // remaining ms, negative marks paused
    }
  } else if (toastTimer && toastTimer < 0) {
    const remaining = -toastTimer;
    toastTimer = setTimeout(hideToast, Math.max(400, remaining));
  }
});

/* ---------------- garden ---------------- */

const SVG_NS = 'http://www.w3.org/2000/svg';
let prevBloomIds = null;   // null → first render (orchestrated entrance)
let gardenSig = '';

function gardenMarkup(newIds) {
  const t = todayKey();
  const hs = activeHabits(t).slice(0, 10);
  const xp = xpTotal();
  const { level } = levelInfo(xp);

  const stars = [
    [60, 40, 1.5], [140, 70, 1], [230, 34, 1.6], [330, 62, 1], [420, 30, 1.4],
    [520, 55, 1], [610, 36, 1.7], [700, 66, 1], [840, 42, 1.5], [760, 24, 1],
    [180, 110, 1], [480, 96, 1.2], [660, 104, 1], [300, 100, 1.1], [870, 96, 1.2],
  ];

  // tree scales with level
  const s = Math.min(1.4, 0.72 + level * 0.035);

  // plants along the ground, right of the tree
  const n = hs.length;
  const x0 = 265, x1 = 858;
  const xs = n === 0 ? [] : n === 1 ? [560] : hs.map((_, i) => x0 + (i * (x1 - x0)) / (n - 1));

  const plants = hs.map((h, i) => {
    const done = isDone(h, t);
    const hex = COLOR_HEX[h.color] || COLOR_HEX.sage;
    const isNew = done && newIds && newIds.has(h.id);
    const body = done
      ? `<path d="M0 0 C -3 -16 -3 -30 -2 -44" stroke="#c97a92" stroke-width="3" stroke-linecap="round"/>
         <ellipse cx="-9" cy="-24" rx="8" ry="4.5" fill="#b06077" transform="rotate(-24 -9 -24)"/>
         <ellipse cx="8" cy="-33" rx="7" ry="4" fill="#b06077" transform="rotate(22 8 -33)"/>
         <g>
           ${[0, 60, 120, 180, 240, 300].map((a) =>
             `<ellipse cx="0" cy="-56" rx="6.5" ry="10" fill="${hex}" transform="rotate(${a} 0 -44)" opacity="0.95"/>`).join('')}
           <circle cx="0" cy="-44" r="5.5" fill="#f8ead6"/>
         </g>`
      : `<path d="M0 0 C -1 -8 -1 -13 -1 -17" stroke="#8a5164" stroke-width="2.4" stroke-linecap="round"/>
         <ellipse cx="-5" cy="-11" rx="5" ry="3" fill="#76455a" transform="rotate(-25 -5 -11)"/>
         <ellipse cx="4" cy="-15" rx="4.5" ry="2.6" fill="#76455a" transform="rotate(24 4 -15)"/>`;
    return `<g class="plant ${isNew ? 'is-new' : ''}" style="--i:${i}" transform="translate(${xs[i].toFixed(1)},272)">
        <g class="plant-inner">${body}</g>
      </g>`;
  }).join('');

  return `<svg viewBox="0 0 900 300" preserveAspectRatio="xMidYMid slice" role="img" aria-label="Garden">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#4b0d26"/>
        <stop offset="0.6" stop-color="#862148"/>
        <stop offset="1" stop-color="#c25a7c"/>
      </linearGradient>
      <radialGradient id="moonGlow">
        <stop offset="0" stop-color="#ffe6c4" stop-opacity="0.55"/>
        <stop offset="1" stop-color="#ffe6c4" stop-opacity="0"/>
      </radialGradient>
      <radialGradient id="horizonGlow">
        <stop offset="0" stop-color="#ffb0c6" stop-opacity="0.5"/>
        <stop offset="1" stop-color="#ffb0c6" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect width="900" height="300" fill="url(#sky)"/>
    ${stars.map(([x, y, r], i) => `<circle class="star" cx="${x}" cy="${y}" r="${r}" fill="#f8ead6" opacity="0.55" style="animation-delay:${(i % 5) * 0.8}s"/>`).join('')}
    <ellipse cx="450" cy="250" rx="520" ry="90" fill="url(#horizonGlow)"/>
    <circle cx="792" cy="58" r="52" fill="url(#moonGlow)"/>
    <circle cx="792" cy="58" r="22" fill="#f8ead6" opacity="0.95"/>
    <circle cx="786" cy="52" r="5" fill="#ecd2b4" opacity="0.7"/>
    <circle cx="800" cy="64" r="3.5" fill="#ecd2b4" opacity="0.6"/>
    <circle cx="797" cy="49" r="2.5" fill="#ecd2b4" opacity="0.5"/>
    <path d="M0 244 Q180 214 380 240 T690 230 T900 244 L900 300 L0 300 Z" fill="#430e25"/>
    <path d="M0 266 Q450 250 900 268 L900 300 L0 300 Z" fill="#54122e"/>
    <g transform="translate(110,272) scale(${s.toFixed(3)}) translate(-110,-272)">
      <path d="M108 272 Q112 240 109 218" stroke="#9c6250" stroke-width="9" stroke-linecap="round" fill="none"/>
      <path d="M109 236 Q94 224 86 214 M110 230 Q126 220 134 212" stroke="#9c6250" stroke-width="5" stroke-linecap="round" fill="none"/>
      <circle cx="109" cy="200" r="34" fill="#c95a7e"/>
      <circle cx="84" cy="214" r="24" fill="#d96a8e"/>
      <circle cx="134" cy="212" r="24" fill="#d96a8e"/>
      <circle cx="104" cy="184" r="21" fill="#e77ea2"/>
      <circle cx="122" cy="194" r="14" fill="#ef9ab6" opacity="0.85"/>
      <circle cx="90" cy="198" r="10" fill="#ef9ab6" opacity="0.7"/>
      <circle cx="96" cy="182" r="3" fill="#f8ead6" opacity="0.9"/>
      <circle cx="126" cy="206" r="2.6" fill="#f8ead6" opacity="0.8"/>
      <circle cx="112" cy="216" r="2.2" fill="#f8ead6" opacity="0.7"/>
    </g>
    ${plants}
  </svg>`;
}

function renderGarden() {
  const t = todayKey();
  const hs = activeHabits(t);
  const doneIds = hs.filter((h) => isDone(h, t)).map((h) => h.id).sort();
  const { level } = levelInfo(xpTotal());
  const sig = doneIds.join(',') + '|' + level + '|' + hs.length;

  let newIds = null;
  if (sig !== gardenSig) {
    if (prevBloomIds !== null) {
      newIds = new Set(doneIds.filter((id) => !prevBloomIds.has(id)));
    }
    $('#gardenSvg').innerHTML = gardenMarkup(newIds);
    prevBloomIds = new Set(doneIds);
    gardenSig = sig;
  }

  const caption = $('#gardenCaption');
  if (!hs.length) caption.textContent = 'Your plot is empty — plant a habit below';
  else caption.textContent = `${doneIds.length} of ${hs.length} habit${hs.length === 1 ? '' : 's'} bloomed today`;
}

/* ---------------- header / greeting ---------------- */

function renderHeader() {
  const now = new Date();
  $('#topDate').textContent = now.toLocaleDateString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric',
  });

  const xp = xpTotal();
  const { level, pct } = levelInfo(xp);
  $('#xpLevel').textContent = `Lv ${level}`;
  $('#xpFill').style.width = `${Math.max(3, pct)}%`;
  $('#xpPill').title = `${xp} XP total`;

  const h = now.getHours();
  const part = h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const name = state.settings.name ? `, ${state.settings.name}` : '';
  $('#greeting').textContent = `${part}${name}.`;

  const t = todayKey();
  const hs = activeHabits(t);
  const done = hs.filter((x) => isDone(x, t)).length;
  const tasks = state.tasks[t] || [];
  const left = tasks.filter((x) => !x.done).length;
  const best = hs.reduce((m, x) => Math.max(m, streak(x)), 0);
  const bits = [];
  bits.push(hs.length ? `${done} of ${hs.length} habits done` : 'no habits yet');
  if (tasks.length) bits.push(`${left} task${left === 1 ? '' : 's'} left`);
  if (best > 1) bits.push(`longest run ${best} days`);
  $('#subtitle').textContent = bits.join(' · ');

  $('#topDate').textContent = now.toLocaleDateString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric',
  });
}

/* ---------------- habits ---------------- */

let openPopId = null;

function habitCard(h, focusMap) {
  const t = todayKey();
  const hex = COLOR_HEX[h.color] || COLOR_HEX.sage;
  const done = isDone(h, t);
  const s = streak(h);
  const best = bestStreak(h);
  const v = val(t, h);
  const target = h.type === 'count' ? h.target : 1;
  const pct = h.type === 'count' ? Math.min(100, Math.round((v / h.target) * 100)) : (done ? 100 : 0);

  let control;
  if (h.type === 'count') {
    const dots = h.target <= 21
      ? `<div class="dots">${Array.from({ length: h.target }, (_, i) =>
          `<span class="dot ${i < Math.min(v, h.target) ? 'on' : ''}"></span>`).join('')}</div>`
      : `<div class="bar"><span style="width:${pct}%"></span></div>`;
    control = `
      <div class="count-block">
        <div class="count-row">
          <button class="step-btn" data-act="dec" data-id="${h.id}" data-focus="dec:${h.id}"
                  aria-label="One less ${h.unit || ''}" ${v <= 0 ? 'disabled' : ''}>−</button>
          <div class="count-value"><strong>${Number(v).toLocaleString()}</strong><span>of ${Number(h.target).toLocaleString()} ${h.unit || ''}</span></div>
          <button class="step-btn primary" data-act="inc" data-id="${h.id}" data-focus="inc:${h.id}"
                  aria-label="One more ${h.unit || ''}">+</button>
        </div>
        ${dots}
      </div>`;
  } else {
    control = `
      <div class="check-row">
        <button class="check-btn" data-act="toggle" data-id="${h.id}" data-focus="check:${h.id}"
                aria-pressed="${done}" aria-label="${done ? 'Un-mark' : 'Mark'} ${h.name} done">
          <svg viewBox="0 0 24 24"><path d="M5 12.5 10 17.5 19 7.5"/></svg>
        </button>
        <span class="check-label">${done ? 'Done for today' : 'Tap when done'}</span>
      </div>`;
  }

  const pop = openPopId === h.id ? `
    <div class="habit-pop" role="menu">
      <span class="pop-label">Log for a past day</span>
      <input type="date" data-act="backfill" data-id="${h.id}" max="${t}" min="${h.createdAt || ''}">
      <button data-act="yesterday" data-id="${h.id}" role="menuitem">Yesterday</button>
      <button data-act="edit" data-id="${h.id}" role="menuitem">Edit habit</button>
      <button class="danger" data-act="archive" data-id="${h.id}" role="menuitem">Archive habit</button>
    </div>` : '';

  return `
    <article class="habit-card ${done ? 'is-done' : ''}" style="--accent:${hex}" data-card="${h.id}">
      <div class="habit-head">
        <span class="habit-icon" aria-hidden="true">${h.icon || '✓'}</span>
        <span class="habit-name">${escapeHtml(h.name)}</span>
        <span class="habit-streak ${s > 0 ? 'on' : ''}" title="Current streak, best ${best}">
          ${s > 0 ? '🔥' : '·'} ${s}
        </span>
      </div>
      <button class="habit-menu-btn" data-act="menu" data-id="${h.id}"
              aria-label="Options for ${escapeHtml(h.name)}" aria-expanded="${openPopId === h.id}">⋯</button>
      ${pop}
      ${control}
      <div class="habit-foot">
        <span>best ${best} day${best === 1 ? '' : 's'}</span>
        <span>${done ? '✓ today' : 'not yet today'}</span>
      </div>
    </article>`;
}

function renderHabits() {
  const grid = $('#habitsGrid');
  const hs = activeHabits();

  if (!state.h.length) {
    grid.innerHTML = `
      <div class="empty-state">
        <h3>Your plot is empty</h3>
        <p>Add one small habit you can do most days — water, a walk, ten pages. Watch it bloom in the garden above.</p>
        <div class="empty-actions">
          <button class="solid-btn" data-empty="add">Plant first habit</button>
          <button class="ghost-btn" data-empty="demo">Load 2-year demo history</button>
        </div>
      </div>`;
    $('#addHabitBtn').hidden = true;
    $('#todayMeta').textContent = '';                // don't leave a stale count behind
    return;
  }

  $('#addHabitBtn').hidden = false;
  grid.innerHTML = hs.map((h) => habitCard(h)).join('');

  const done = hs.filter((h) => isDone(h, todayKey())).length;
  $('#todayMeta').textContent = `${done} of ${hs.length} done`;
}

/* ---------------- tasks ---------------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderTasks() {
  const t = todayKey();
  const y = addDays(t, -1);
  const list = state.tasks[t] || [];
  const yList = state.tasks[y] || [];

  // leftover from yesterday: undone and not already brought forward
  const leftover = yList.filter((x) => !x.done && !x.moved);
  const lo = $('#leftover');
  if (leftover.length) {
    lo.innerHTML = `
      <div class="leftover">
        <p>Left over from yesterday</p>
        <ul>${leftover.map((x) => `<li>${escapeHtml(x.title)}</li>`).join('')}</ul>
        <button class="ghost-btn" id="carryBtn">Bring ${leftover.length} to today</button>
      </div>`;
    $('#carryBtn').onclick = () => {
      if (!state.tasks[t]) state.tasks[t] = [];
      const broughtIds = [];
      for (const x of leftover) {
        x.moved = true;
        const nt = { id: uid(), title: x.title, done: false, created: nowStamp(), brought: y };
        state.tasks[t].push(nt);
        broughtIds.push(nt.id);
      }
      save();
      render();
      showToast(`Brought ${leftover.length} task${leftover.length === 1 ? '' : 's'} to today`, 'Undo', () => {
        state.tasks[t] = state.tasks[t].filter((x) => !broughtIds.includes(x.id));
        for (const x of leftover) delete x.moved;
        save();
        render();
      });
    };
  } else {
    lo.innerHTML = '';
  }

  const ul = $('#taskList');
  if (!list.length) {
    ul.innerHTML = `<li class="empty-line">Nothing on your plate. Add what today needs.</li>`;
  } else {
    ul.innerHTML = list.map((x) => `
      <li class="task-item ${x.done ? 'done' : ''}">
        <button class="task-check" data-task="toggle" data-id="${x.id}"
                aria-pressed="${x.done}" aria-label="${x.done ? 'Reopen' : 'Complete'} task">
          <svg viewBox="0 0 24 24"><path d="M5 12.5 10 17.5 19 7.5"/></svg>
        </button>
        <span class="task-title">${escapeHtml(x.title)}</span>
        <button class="task-del" data-task="del" data-id="${x.id}" aria-label="Delete task">✕</button>
      </li>`).join('');
  }

  const left = list.filter((x) => !x.done).length;
  $('#tasksMeta').textContent = list.length ? `${left} left` : '';
}

/* ---------------- mood ---------------- */

const MOODS = [
  { v: 1, e: '😖', label: 'Rough' },
  { v: 2, e: '😕', label: 'Low' },
  { v: 3, e: '😐', label: 'Okay' },
  { v: 4, e: '🙂', label: 'Good' },
  { v: 5, e: '😄', label: 'Great' },
];

function renderMood() {
  const t = todayKey();
  const day = state.days[t];
  const cur = day && day.mood != null ? day.mood : null;

  $('#moodRow').innerHTML = MOODS.map((m) => `
    <button class="mood-btn" role="radio" data-mood="${m.v}" aria-checked="${cur === m.v}"
            aria-label="${m.label}">
      <span aria-hidden="true">${m.e}</span><small>${m.label}</small>
    </button>`).join('');

  const strip = [];
  for (let i = 13; i >= 0; i--) {
    const k = addDays(t, -i);
    const d = state.days[k];
    const m = d && d.mood != null ? d.mood : null;
    const mm = m ? MOODS.find((x) => x.v === m) : null;
    strip.push(`<span class="mood-day" title="${k}${mm ? ' · ' + mm.label : ''}">${mm ? mm.e : ''}</span>`);
  }
  $('#moodStrip').innerHTML = strip.join('');
}

/* ---------------- week strip ---------------- */

function renderWeek() {
  const t = todayKey();
  const dow = (parseKey(t).getDay() + 6) % 7;          // Monday = 0
  const monday = addDays(t, -dow);
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  $('#weekStrip').innerHTML = names.map((name, i) => {
    const k = addDays(monday, i);
    const future = k > t;
    const r = future ? null : completionRatio(k);
    const p = r == null ? 0 : Math.round(r * 100);
    const label = future ? '' : r == null ? '·' : String(p);
    return `<div class="week-day ${k === t ? 'today' : ''} ${future ? 'future' : ''}"
                 title="${k}">
      <span class="wd-name">${name}</span>
      <span class="wd-ring" style="--p:${p}" data-label="${label}"></span>
    </div>`;
  }).join('');
}

/* ---------------- heatmap (2 years) ---------------- */

function renderHeatmap() {
  const t = todayKey();
  const dow = (parseKey(t).getDay() + 6) % 7;
  const start = addDays(t, -dow - 103 * 7);            // 104 weeks, ending this week

  const cells = [];
  const months = [];
  const hm = $('#heatmap');
  let lastMonth = -1;
  let lastLabelCol = -99;
  const oldRow = hm.parentElement.querySelector('.hm-months');
  if (oldRow) oldRow.remove();                          // one row per render, ever
  for (let col = 0; col < 104; col++) {
    const weekMonday = addDays(start, col * 7);
    const m = parseKey(weekMonday).getMonth();
    const monthChanged = m !== lastMonth;
    // keep labels at least 3 columns apart so "Dec" and "Jan" never collide
    months.push(monthChanged && col < 103 && col - lastLabelCol >= 3
      ? `<div class="hm-month">${parseKey(weekMonday).toLocaleDateString(undefined, { month: 'short' })}</div>`
      : '<div></div>');
    if (monthChanged && col < 103 && col - lastLabelCol >= 3) lastLabelCol = col;
    lastMonth = m;

    for (let row = 0; row < 7; row++) {
      const k = addDays(weekMonday, row);
      if (k > t) { cells.push('<div class="hm-cell empty"></div>'); continue; }
      const r = completionRatio(k);
      if (r == null) { cells.push(`<div class="hm-cell empty" data-k="${k}" title="${k} — no habits yet"></div>`); continue; }
      const lvl = r === 0 ? 0 : r < 0.34 ? 1 : r < 0.67 ? 2 : r < 1 ? 3 : 4;
      const hs = activeHabits(k);
      const done = hs.filter((h) => isDone(h, k)).length;
      cells.push(`<div class="hm-cell ${lvl ? 'l' + lvl : ''}" data-k="${k}" title="${k} — ${Math.round(r * 100)}% (${done} of ${hs.length})"></div>`);
    }
  }

  hm.innerHTML = cells.join('');
  const mrow = document.createElement('div');
  mrow.className = 'hm-months';
  mrow.style.gridTemplateColumns = 'repeat(104, 13px)';
  mrow.innerHTML = months.join('');
  hm.parentElement.insertBefore(mrow, hm);

  const first = state.h.length ? state.h.map((h) => h.createdAt).filter(Boolean).sort()[0] : null;
  $('#historyMeta').textContent = first ? `since ${parseKey(first).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}` : '';
}

/* ---------------- stats ---------------- */
function renderStats() {
  const t = todayKey();
  const hs = activeHabits();

  // current longest running streak
  let topStreak = 0, topH = null;
  for (const h of hs) { const s = streak(h); if (s > topStreak) { topStreak = s; topH = h; } }

  // completion over the last 30 days (days that had habits)
  let sum = 0, days = 0;
  for (let i = 0; i < 30; i++) {
    const r = completionRatio(addDays(t, -i));
    if (r != null) { sum += r; days++; }
  }
  const rate = days ? Math.round((sum / days) * 100) : 0;

  // lifetime check-ins
  let checkins = 0;
  for (const [k, d] of Object.entries(state.days)) {
    if (!d || !d.habits) continue;
    for (const h of activeHabits(k)) if (isDone(h, k)) checkins++;
  }

  let tasksDone = 0;
  for (const list of Object.values(state.tasks)) for (const x of list) if (x.done) tasksDone++;

  const xp = xpTotal();
  const { level, toNext } = levelInfo(xp);

  $('#statCards').innerHTML = `
    <div class="stat-card">
      <div class="stat-label">Running streak</div>
      <div class="stat-value">${topStreak}<small> days</small></div>
      <div class="stat-sub">${topH ? escapeHtml(topH.icon || '') + ' ' + escapeHtml(topH.name) : 'nothing running yet'}</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Last 30 days</div>
      <div class="stat-value">${rate}<small>%</small></div>
      <div class="stat-sub">of habits done each day</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Check-ins</div>
      <div class="stat-value">${checkins}</div>
      <div class="stat-sub">habits completed, all time</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Level</div>
      <div class="stat-value">${level}</div>
      <div class="stat-sub">${toNext} XP to level ${level + 1}</div>
    </div>`;

  const chips = [];
  for (const h of state.h.filter((x) => x.type === 'count' && !x.archived)) {
    let total = 0;
    for (const d of Object.values(state.days)) {
      if (d && d.habits && d.habits[h.id]) total += d.habits[h.id];
    }
    if (total > 0) chips.push(`<span class="lifetime-chip">${h.icon || ''} <strong>${total.toLocaleString()}</strong> ${h.unit || 'total'}</span>`);
  }
  if (tasksDone) chips.push(`<span class="lifetime-chip">✅ <strong>${tasksDone}</strong> tasks done</span>`);
  $('#lifetime').innerHTML = chips.join('');
}

/* ---------------- render orchestration ---------------- */

function render() {
  renderGoals();
  if (typeof renderExtras === 'function') renderExtras();
  const fk = document.activeElement && document.activeElement.dataset
    ? document.activeElement.dataset.focus : null;

  renderHeader();
  renderGarden();
  renderHabits();
  renderTasks();
  renderMood();
  renderCalendar();
  renderSteps();
  renderWeek();
  renderHeatmap();
  renderStats();

  if (fk) {
    const el = document.querySelector(`[data-focus="${fk}"]`);
    if (el) el.focus({ preventScroll: true });
  }
}

/* ---------------- habit mutations ---------------- */

function setHabitVal(h, key, v, toastLabel) {
  const prev = val(key, h);
  if (prev === v) return false;
  ensureDay(key).habits[h.id] = v;
  save();
  render();
  if (toastLabel) {
    showToast(toastLabel, 'Undo', () => {
      const d = ensureDay(key);
      if (prev === 0) delete d.habits[h.id]; else d.habits[h.id] = prev;
      save();
      render();
    });
  }
  return true;
}

function toggleHabit(h) {
  const t = todayKey();
  const now = !isDone(h, t);
  setHabitVal(h, t, now ? 1 : 0,
    now ? `${h.name} done — nice` : `${h.name} unmarked`);
}

/* count stepping with press-and-hold repeat */
let stepSession = null, holdTimer = null, repeatTimer = null, lastPointerEnd = 0;

function endStepSession() {
  if (!stepSession) return;
  const { h, start, changed } = stepSession;
  stepSession = null;
  clearTimeout(holdTimer);
  clearInterval(repeatTimer);
  lastPointerEnd = performance.now();      // a click arriving after this is ours, not a keyboard one
  if (changed) {
    const v = val(todayKey(), h);
    showToast(`${h.name}: ${v} of ${h.target}`, 'Undo', () => {
      setHabitVal(h, todayKey(), start, null);
    });
  }
}

function beginStep(h, dir) {
  const t = todayKey();
  const start = stepSession ? stepSession.start : val(t, h);
  const v = Math.max(0, val(t, h) + dir);
  const changed = setHabitVal(h, t, v, null);
  if (!stepSession) stepSession = { h, start, changed: false };
  if (changed) stepSession.changed = true;
}

function scheduleRepeat(h, dir) {
  holdTimer = setTimeout(() => {
    repeatTimer = setInterval(() => beginStep(h, dir), 130);
  }, 450);
}

/* ---------------- popover ---------------- */

function closePop() {
  if (openPopId) {
    openPopId = null;
    renderHabits();
  }
}

document.addEventListener('click', (e) => {
  if (openPopId && !e.target.closest('.habit-pop') && !e.target.closest('.habit-menu-btn')) closePop();
});

/* ---------------- events: habits grid ---------------- */

const grid = $('#habitsGrid');

grid.addEventListener('pointerdown', (e) => {
  const btn = e.target.closest('.step-btn');
  if (!btn || btn.disabled) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();                                   // keep focus, avoid click ghosting
  const h = state.h.find((x) => x.id === btn.dataset.id);
  if (!h) return;
  const dir = btn.dataset.act === 'inc' ? 1 : -1;
  beginStep(h, dir);
  scheduleRepeat(h, dir);
});

window.addEventListener('pointerup', endStepSession);
window.addEventListener('pointercancel', endStepSession);

grid.addEventListener('click', (e) => {
  const empty = e.target.closest('[data-empty]');
  if (empty) {
    if (empty.dataset.empty === 'add') openHabitDialog(null);
    else { seedDemo(); }
    return;
  }

  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const h = state.h.find((x) => x.id === btn.dataset.id);
  const act = btn.dataset.act;

  if (act === 'inc' || act === 'dec') {
    // pointer sessions handle these; only act on keyboard-generated clicks (detail 0)
    // or a click that did not follow our pointer session
    if (e.detail !== 0 && performance.now() - lastPointerEnd < 400) return;
    if (h) {
      beginStep(h, act === 'inc' ? 1 : -1);
      endStepSession();
    }
    return;
  }

  if (!h) return;

  if (act === 'toggle') toggleHabit(h);

  else if (act === 'menu') {
    openPopId = openPopId === h.id ? null : h.id;
    renderHabits();
  }

  else if (act === 'yesterday') {
    const y = addDays(todayKey(), -1);
    if (y < (h.createdAt || '')) { showToast('That habit did not exist yet'); closePop(); return; }
    if (isDone(h, y)) { showToast('Already logged for yesterday'); closePop(); return; }
    const v = h.type === 'count' ? h.target : 1;
    const prev = val(y, h);
    ensureDay(y).habits[h.id] = v;
    save(); closePop(); render();
    showToast(`Logged ${h.name} for yesterday`, 'Undo', () => {
      const d = ensureDay(y);
      if (prev === 0) delete d.habits[h.id]; else d.habits[h.id] = prev;
      save(); render();
    });
  }

  else if (act === 'edit') { closePop(); openHabitDialog(h); }

  else if (act === 'archive') {
    h.archived = true;
    h.archivedAt = todayKey();
    save(); closePop(); render();
    showToast(`${h.name} archived — history kept`, 'Undo', () => {
      delete h.archived; delete h.archivedAt; save(); render();
    });
  }
});

grid.addEventListener('change', (e) => {
  const inp = e.target.closest('[data-act="backfill"]');
  if (!inp) return;
  const h = state.h.find((x) => x.id === inp.dataset.id);
  const k = inp.value;
  if (!h || !k) return;
  if (k < (h.createdAt || '')) { showToast('That habit did not exist yet'); return; }
  if (isDone(h, k)) { showToast(`Already logged for ${k}`); closePop(); return; }
  const prev = val(k, h);
  ensureDay(k).habits[h.id] = h.type === 'count' ? h.target : 1;
  save(); closePop(); render();
  showToast(`Logged for ${parseKey(k).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`, 'Undo', () => {
    const d = ensureDay(k);
    if (prev === 0) delete d.habits[h.id]; else d.habits[h.id] = prev;
    save(); render();
  });
});

$('#addHabitBtn').addEventListener('click', () => openHabitDialog(null));

/* tap a heatmap day — hover tooltips don't exist on phones */
$('#heatmap').addEventListener('click', (e) => {
  const cell = e.target.closest('[data-k]');
  if (!cell) return;
  const k = cell.dataset.k;
  const d = parseKey(k);
  const pretty = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const r = completionRatio(k);
  if (r == null) { showToast(`${pretty} — no habits yet`); return; }
  const hs = activeHabits(k);
  const done = hs.filter((h) => isDone(h, k)).length;
  const mood = state.days[k] && state.days[k].mood ? ` · ${MOODS[state.days[k].mood - 1].e} mood` : '';
  showToast(`${pretty} — ${Math.round(r * 100)}% (${done} of ${hs.length} done${mood})`);
});

/* ---------------- events: tasks ---------------- */

$('#taskForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#taskInput');
  const title = input.value.trim();
  if (!title) return;
  const t = todayKey();
  if (!state.tasks[t]) state.tasks[t] = [];
  state.tasks[t].push({ id: uid(), title, done: false, created: nowStamp() });
  input.value = '';
  save();
  renderTasks();
  renderStats();
  input.focus();                                         // stay in the flow
});

$('#taskList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-task]');
  if (!btn) return;
  const t = todayKey();
  const list = state.tasks[t] || [];
  const x = list.find((i) => i.id === btn.dataset.id);
  if (!x) return;

  if (btn.dataset.task === 'toggle') {
    x.done = !x.done;
    save(); renderTasks(); renderStats(); renderHeader();
    if (x.done) showToast(`“${x.title}” done`, 'Undo', () => { x.done = false; save(); renderTasks(); renderStats(); renderHeader(); });
  } else {
    const idx = list.indexOf(x);
    list.splice(idx, 1);
    save(); renderTasks(); renderStats();
    showToast('Task deleted', 'Undo', () => { list.splice(idx, 0, x); save(); renderTasks(); renderStats(); });
  }
});

/* ---------------- events: mood ---------------- */

$('#moodRow').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-mood]');
  if (!btn) return;
  const v = Number(btn.dataset.mood);
  const t = todayKey();
  const day = ensureDay(t);
  const prev = day.mood;
  if (prev === v) delete day.mood; else day.mood = v;
  save(); renderMood(); renderHeader();
  if (prev !== v) {
    showToast(prev == null ? 'Mood saved' : 'Mood updated', 'Undo', () => {
      const d = ensureDay(t);
      if (prev == null) delete d.mood; else d.mood = prev;
      save(); renderMood();
    });
  }
});

/* ---------------- habit dialog ---------------- */

const habitDialog = $('#habitDialog');
const habitForm = $('#habitForm');
let editingHabitId = null;
let selectedColor = 'sage';

function paintSwatches() {
  $('#fColor').innerHTML = Object.keys(COLOR_HEX).map((c) => `
    <button type="button" class="swatch" style="--sw:${COLOR_HEX[c]}" data-color="${c}"
            aria-pressed="${selectedColor === c}" aria-label="${c}"></button>`).join('');
}

$('#fColor').addEventListener('click', (e) => {
  const sw = e.target.closest('[data-color]');
  if (!sw) return;
  selectedColor = sw.dataset.color;
  paintSwatches();
});

function openHabitDialog(h) {
  editingHabitId = h ? h.id : null;
  $('#habitDialogTitle').textContent = h ? 'Edit habit' : 'New habit';
  $('#fName').value = h ? h.name : '';
  $('#fIcon').value = h ? (h.icon || '') : '';
  $('#fType').value = h ? h.type : 'check';
  $('#fTarget').value = h && h.type === 'count' ? h.target : 8;
  $('#fUnit').value = h && h.type === 'count' ? (h.unit || '') : '';
  selectedColor = h ? (h.color || 'sage') : 'sage';
  paintSwatches();
  $('#countFields').hidden = $('#fType').value !== 'count';
  $('#habitDeleteBtn').hidden = !h;
  $('#habitHardDeleteBtn').hidden = !h;
  habitDialog.showModal();
  $('#fName').focus();
}

$('#fType').addEventListener('change', () => {
  $('#countFields').hidden = $('#fType').value !== 'count';
});

$('#habitDeleteBtn').addEventListener('click', () => {
  const h = state.h.find((x) => x.id === editingHabitId);
  habitDialog.close();
  if (!h) return;
  h.archived = true;
  h.archivedAt = todayKey();
  save(); render();
  showToast(`${h.name} archived — history kept`, 'Undo', () => {
    delete h.archived; delete h.archivedAt; save(); render();
  });
});

$('#habitHardDeleteBtn').addEventListener('click', () => {
  const h = state.h.find((x) => x.id === editingHabitId);
  if (!h) return;
  if (!confirm(`Delete “${h.name}” forever? Its ${Object.keys(state.days).length} days of history go too.`)) return;

  const idx = state.h.indexOf(h);
  const entries = [];                       // keep history for undo
  for (const [k, d] of Object.entries(state.days)) {
    if (d && d.habits && d.habits[h.id] != null) entries.push([k, d.habits[h.id]]);
  }
  habitDialog.close();

  const name = h.name;
  state.h.splice(idx, 1);
  for (const [k] of entries) delete state.days[k].habits[h.id];
  for (const k of Object.keys(state.days)) {
    const d = state.days[k];
    if (d && !Object.keys(d.habits).length && d.mood == null) delete state.days[k];
  }
  save(); render();
  showToast(`${name} deleted`, 'Undo', () => {
    state.h.splice(idx, 0, h);
    for (const [k, v] of entries) { ensureDay(k).habits[h.id] = v; }
    save(); render();
  });
});

habitForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#fName').value.trim();
  if (!name) return;
  const type = $('#fType').value;
  const target = Math.max(1, Number($('#fTarget').value) || 8);
  const unit = $('#fUnit').value.trim();
  const icon = $('#fIcon').value.trim() || (type === 'count' ? '·' : '✓');

  let h = editingHabitId ? state.h.find((x) => x.id === editingHabitId) : null;
  const isNew = !h;
  if (isNew) {
    h = { id: uid(), createdAt: todayKey() };
    state.h.push(h);
  } else if (h.type !== type) {
    // normalise stored values to the new type — a historically done day stays done
    for (const d of Object.values(state.days)) {
      if (!d || !d.habits || d.habits[h.id] == null) continue;
      const v = d.habits[h.id];
      if (type === 'check') d.habits[h.id] = v >= 1 ? 1 : 0;
      else d.habits[h.id] = v >= 1 ? target : v;      // check→count: done day = full target
    }
  }

  Object.assign(h, { name, icon, type, color: selectedColor });
  if (type === 'count') { h.target = target; h.unit = unit || 'times'; }

  save();
  habitDialog.close();
  render();
  showToast(isNew ? `${name} planted` : `${name} updated`, null, null);
});

/* ---------------- settings dialog ---------------- */

const settingsDialog = $('#settingsDialog');

function refreshSettingsForm() {
  $('#sName').value = state.settings.name || '';
  $('#sGrace').value = String(state.settings.grace ?? 1);
  $('#sSound').checked = state.settings.sound !== false;
  $('#sBuzz').checked = state.settings.buzz !== false;
  updateNotifyNote();
  $('#ghRepo').value = GH_REPO;
  $('#ghRepo').readOnly = true;
  $('#ghProfile').value = ghCfg().profile || '';
  $('#ghToken').value = '';
  $('#ghToken').placeholder = ghCfg().token ? 'saved on this device' : 'github_pat_…';
  ghNote(ghStatusLine());
  const kb = Math.round(JSON.stringify(state).length / 102.4) / 10;
  $('#storageNote').textContent =
    `Everything lives in this browser — currently ${kb} KB across ${Object.keys(state.days).length} days.`;

  const archived = state.h.filter((x) => x.archived);
  $('#archivedField').hidden = !archived.length;
  $('#archivedList').innerHTML = archived.map((x) => `
    <div class="manage-row">
      <span>${x.icon || ''} ${escapeHtml(x.name)}</span>
      <button type="button" class="ghost-btn" data-restore="${x.id}">Restore</button>
    </div>`).join('');
}

function updateNotifyNote() {
  const note = $('#notifyNote');
  if (!('Notification' in window)) {
    note.textContent = 'This browser cannot show system notifications. In-app alarms still work while Grove is open.';
    return;
  }
  const p = Notification.permission;
  note.textContent = p === 'granted'
    ? 'System notifications are on.'
    : p === 'denied'
      ? 'Notifications are blocked in your browser settings.'
      : /iPhone|iPad/.test(navigator.userAgent)
        ? 'Notifications are off. On iPhone, add Grove to your Home Screen first (iOS 16.4+).'
        : 'Notifications are off.';
}

$('#archivedList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-restore]');
  if (!btn) return;
  const h = state.h.find((x) => x.id === btn.dataset.restore);
  if (!h) return;
  delete h.archived;
  delete h.archivedAt;
  save();
  refreshSettingsForm();
  render();
  showToast(`${h.name} restored`);
});

$('#settingsBtn').addEventListener('click', () => {
  refreshSettingsForm();
  settingsDialog.showModal();
});

$('#settingsForm').addEventListener('submit', (e) => {
  e.preventDefault();
  state.settings.name = $('#sName').value.trim();
  state.settings.grace = Number($('#sGrace').value);
  state.settings.sound = $('#sSound').checked;
  state.settings.buzz = $('#sBuzz').checked;
  save();
  settingsDialog.close();
  render();
  showToast('Settings saved');
});

$('#notifyBtn').addEventListener('click', async () => {
  if (!('Notification' in window)) { showToast('Notifications are not supported here'); return; }
  try { await Notification.requestPermission(); } catch (e) {}
  updateNotifyNote();
  showToast(Notification.permission === 'granted' ? 'Notifications allowed' : 'Notifications not allowed');
});

$('#testReminderBtn').addEventListener('click', () => {
  unlockAudio();
  const ev = state.events[0] || { title: 'This is your reminder', cat: 'water' };
  fireReminder(ev, new Date());
});

$('#exportBtn').addEventListener('click', () => {
  downloadFile(`grove-backup-${todayKey()}.json`, JSON.stringify(state, null, 2), 'application/json');
  showToast('Backup downloaded');
});

$('#importBtn').addEventListener('click', () => $('#importFile').click());

$('#importFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const s = JSON.parse(reader.result);
      if (!s || !Array.isArray(s.h) || typeof s.days !== 'object') throw new Error('bad shape');
      const before = state;
      state = s;
      state.settings = Object.assign({ grace: 1, name: '', sound: true, buzz: true }, state.settings || {});
      state.tasks = state.tasks || {};
      state.events = Array.isArray(state.events) ? state.events : [];
      save();
      settingsDialog.close();
      prevBloomIds = null;                               // let the garden re-enter
      gardenSig = '';
      render();
      showToast(`Imported ${Object.keys(state.days).length} days`, 'Undo', () => {
        state = before; save(); prevBloomIds = null; gardenSig = ''; render();
      });
    } catch (err) {
      showToast('That file is not a Grove backup');
    }
    e.target.value = '';
  };
  reader.readAsText(file);
});

$('#demoBtn').addEventListener('click', () => {
  settingsDialog.close();
  seedDemo();
});

$('#resetBtn').addEventListener('click', () => {
  if (!confirm('Erase all Grove data in this browser? Export a backup first if you want to keep it.')) return;
  state = freshState();
  save();
  settingsDialog.close();
  prevBloomIds = null;
  gardenSig = '';
  render();
  showToast('Everything erased');
});

$$('[data-close]').forEach((b) =>
  b.addEventListener('click', () => b.closest('dialog').close()));

/* ---------------- GitHub sync (private repo; one file per backup name) ----------------
   Three-way merge: this device's data, GitHub's copy, and what both agreed on last time.
   Anything added or changed on one side is carried over; anything deleted on one side is
   deleted on the other. Only real differences are committed. */

var ghTimer = null, ghBusy = false, ghAgain = false, ghApplying = false, ghTried = 0;
const GH_REPO = 'kowshick22/grove-data';
const GH_KEY = 'grove.gh.v1';          // repo, token, backup name: stays on this device
const GH_BASE_KEY = 'grove.base.v1';   // what this device last agreed on with GitHub

function ghCfg() { try { const c = JSON.parse(localStorage.getItem(GH_KEY)) || {}; if (c.token) c.repo = GH_REPO; return c; } catch (e) { return {}; } }
function ghSaveCfg(c) { try { localStorage.setItem(GH_KEY, JSON.stringify(c)); } catch (e) {} }
function ghProfile(c) {
  return String(c.profile || 'main').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'main';
}
function ghFile(c) { return `grove-${ghProfile(c)}.json`; }
function ghHeaders(c, extra) {
  return Object.assign({ Authorization: `Bearer ${c.token}`, Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28' }, extra || {});
}
function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function unb64(s) {
  const bin = atob(String(s).replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}
function ghNote(text) { const n = $('#ghNote'); if (n) n.textContent = text; }
function ghStatusLine() {
  const c = ghCfg();
  if (!c.repo || !c.token) return 'Not connected.';
  const when = c.last ? ` Last sync ${new Date(c.last).toLocaleString()}.` : ' Not synced yet.';
  return `Backup name “${ghProfile(c)}” in ${c.repo}.${when}`;
}
function ghError(r) {
  return r.status === 401 ? 'GitHub rejected the token'
    : r.status === 404 ? 'repository not found (check the name and the token’s access)'
    : r.status === 403 ? 'token needs Contents: Read and write' : `GitHub error ${r.status}`;
}

/* a state becomes a flat map of  path -> canonical JSON  so every item merges on its own */
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
function flatten(s) {
  const m = new Map();
  s = s || {};
  for (const h of s.h || []) m.set('h|' + h.id, canon(h));
  for (const [k, d] of Object.entries(s.days || {})) {
    if (!d) continue;
    for (const [id, v] of Object.entries(d.habits || {})) m.set(`d|${k}|h|${id}`, canon(v));
    if (d.mood != null) m.set(`d|${k}|mood`, canon(d.mood));
    if (d.steps != null) m.set(`d|${k}|steps`, canon(d.steps));
  }
  for (const [k, list] of Object.entries(s.tasks || {})) for (const t of list || []) m.set(`t|${k}|${t.id}`, canon(t));
  for (const e of s.events || []) m.set('e|' + e.id, canon(e));
  for (const g of s.goals || []) m.set('g|' + g.id, canon(g));
  for (const [k, v] of Object.entries(s.x || {})) m.set('x|' + k, canon(v));
  if (s.settings) {
    if (s.settings.name) m.set('s|name', canon(s.settings.name));
    if (s.settings.grace != null) m.set('s|grace', canon(s.settings.grace));
  }
  return m;
}
function mergeMaps(base, l, r, remoteWins) {
  const out = new Map();
  for (const k of new Set([...base.keys(), ...l.keys(), ...r.keys()])) {
    const b = base.get(k), lv = l.get(k), rv = r.get(k);
    let v;
    if (lv === rv) v = lv;
    else if (lv === b) v = rv;                 // only GitHub changed it (or deleted it)
    else if (rv === b) v = lv;                 // only this device changed it (or deleted it)
    else if (lv === undefined) v = rv;         // deleted here, edited there: keep the edit
    else if (rv === undefined) v = lv;
    else v = remoteWins ? rv : lv;             // both edited: this device wins (GitHub wins on a first sync)
    if (v !== undefined) out.set(k, v);
  }
  return out;
}
function sameMap(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}
function unflatten(m, local, remote) {
  const ns = { v: 1, h: [], days: {}, tasks: {}, events: [], goals: [], x: {}, settings: Object.assign({}, local.settings) };
  const rank = new Map();
  let i = 0;
  for (const src of [local, remote]) {          // keep this device's order, then add the rest
    for (const h of src.h || []) if (!rank.has('h|' + h.id)) rank.set('h|' + h.id, i++);
    for (const e of src.events || []) if (!rank.has('e|' + e.id)) rank.set('e|' + e.id, i++);
    for (const [d, list] of Object.entries(src.tasks || {}))
      for (const t of list || []) if (!rank.has(`t|${d}|${t.id}`)) rank.set(`t|${d}|${t.id}`, i++);
  }
  const day = (k) => ns.days[k] || (ns.days[k] = { habits: {} });
  for (const key of [...m.keys()].sort()) {
    const v = JSON.parse(m.get(key));
    const p = key.split('|');
    if (p[0] === 'h') ns.h.push(v);
    else if (p[0] === 'e') ns.events.push(v);
    else if (p[0] === 'g') ns.goals.push(v);
    else if (p[0] === 'x') ns.x[p[1]] = v;
    else if (p[0] === 'd') { if (p[2] === 'h') day(p[1]).habits[p[3]] = v; else day(p[1])[p[2]] = v; }
    else if (p[0] === 't') (ns.tasks[p[1]] = ns.tasks[p[1]] || []).push(v);
    else if (p[0] === 's') ns.settings[p[1]] = v;
  }
  const r = (k) => (rank.has(k) ? rank.get(k) : 1e9);
  ns.h.sort((a, b) => r('h|' + a.id) - r('h|' + b.id));
  ns.events.sort((a, b) => r('e|' + a.id) - r('e|' + b.id));
  for (const [d, list] of Object.entries(ns.tasks)) list.sort((a, b) => r(`t|${d}|${a.id}`) - r(`t|${d}|${b.id}`));
  return ns;
}
function ghDoc(s, c) {                          // sorted, so a commit only shows what really changed
  const days = {}, tasks = {};
  for (const k of Object.keys(s.days).sort()) days[k] = s.days[k];
  for (const k of Object.keys(s.tasks).sort()) tasks[k] = s.tasks[k];
  return JSON.stringify({ format: 'grove-sync', backup: ghProfile(c), h: s.h, days, tasks, events: s.events, goals: s.goals || [], x: s.x || {},
    settings: { name: s.settings.name || '', grace: s.settings.grace } }, null, 1) + '\n';
}

function ghBase(c) {
  try {
    const o = JSON.parse(localStorage.getItem(GH_BASE_KEY));
    if (o && o.id === `${c.repo}|${ghFile(c)}`) return new Map(Object.entries(o.m));
  } catch (e) {}
  return null;
}
function ghSaveBase(c, map) {
  try { localStorage.setItem(GH_BASE_KEY, JSON.stringify({ id: `${c.repo}|${ghFile(c)}`, m: Object.fromEntries(map) })); } catch (e) {}
}

async function ghFetchRemote(c) {
  const url = `https://api.github.com/repos/${c.repo}/contents/${ghFile(c)}`;
  const g = await fetch(url, { headers: ghHeaders(c), cache: 'no-store' });
  if (g.status === 404) return { url, sha: null, doc: null };
  if (!g.ok) throw new Error(ghError(g));
  const j = await g.json();
  let text;
  if (j.content) text = unb64(j.content);
  else {                                        // large files come without inline content
    const raw = await fetch(url, { headers: ghHeaders(c, { Accept: 'application/vnd.github.raw+json' }), cache: 'no-store' });
    if (!raw.ok) throw new Error(ghError(raw));
    text = await raw.text();
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw new Error('the file on GitHub is not valid Grove data'); }
  if (!doc || typeof doc !== 'object') throw new Error('the file on GitHub is not valid Grove data');
  return { url, sha: j.sha, doc };
}

async function ghSync(silent) {
  const c = ghCfg();
  if (!c.repo || !c.token) return false;
  if (ghBusy) { ghAgain = true; return false; }
  ghBusy = true;
  ghTried = Date.now();
  let summary = '';
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { url, sha, doc } = await ghFetchRemote(c);
      const remote = doc || {};
      const lf = flatten(state), rf = flatten(remote);
      let base = ghBase(c);
      const first = base === null && doc !== null;
      const userData = [...lf.keys()].filter((k) => k[0] !== 's').length;
      // never read a missing or empty side as "deleted everything"
      if (base === null || doc === null || userData === 0 || groveFresh) base = new Map();
      const merged = mergeMaps(base, lf, rf, first);

      const gone = (from) => [...from.keys()].filter((k) => !merged.has(k)).length;
      const big = (n, total) => n > 20 && n > total * 0.5;
      if (big(gone(rf), rf.size) || big(gone(lf), lf.size)) {
        throw new Error('sync paused: it would delete most of your data. Export a backup first, then use “Replace this device” if GitHub’s copy is right');
      }

      const next = unflatten(merged, state, remote);
      if (!sameMap(merged, lf)) {                // pull whatever changed elsewhere
        ghApplying = true;
        state = next;
        save();
        ghApplying = false;
        render();
      }
      let pushed = '';
      if (!sameMap(merged, rf)) {                // push only what differs
        const add = [...merged.keys()].filter((k) => !rf.has(k)).length;
        const del = gone(rf);
        const chg = [...merged.keys()].filter((k) => rf.has(k) && rf.get(k) !== merged.get(k)).length;
        pushed = `+${add} −${del} ~${chg}`;
        const body = { message: `Grove ${ghProfile(c)}: ${pushed}`, content: b64(ghDoc(next, c)) };
        if (sha) body.sha = sha;
        const p = await fetch(url, { method: 'PUT', headers: ghHeaders(c, { 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
        if (p.status === 409 || (p.status === 422 && attempt < 2)) continue;   // GitHub changed meanwhile: merge again
        if (!p.ok) throw new Error(ghError(p));
      }
      ghSaveBase(c, merged);
      groveFresh = false;
      const c2 = ghCfg(); c2.last = Date.now(); ghSaveCfg(c2);
      summary = pushed ? `sent ${pushed}` : (sameMap(merged, lf) ? 'already up to date' : 'received changes');
      break;
    }
    ghNote(ghStatusLine());
    if (!silent) showToast(`Synced · ${summary}`);
    return true;
  } catch (e) {
    ghApplying = false;
    ghNote(`Sync failed: ${e.message}`);
    if (!silent) showToast(`Sync failed: ${e.message}`);
    return false;
  } finally {
    ghBusy = false;
    if (ghAgain) { ghAgain = false; ghSchedule(); }
  }
}

function ghSchedule() {
  if (ghApplying) return;
  const c = ghCfg();
  if (!c.repo || !c.token) return;
  clearTimeout(ghTimer);
  ghTimer = setTimeout(() => ghSync(true), 20000);      // one sync shortly after things go quiet
}

async function ghReplace() {                              // emergency: make this device an exact copy of GitHub
  const c = ghCfg();
  if (!c.repo || !c.token) { showToast('Connect GitHub first'); return; }
  try {
    const { doc } = await ghFetchRemote(c);
    if (!doc) { showToast('No backup with that name on GitHub yet'); return; }
    const rf = flatten(doc);
    if (state.h.length && !confirm(`Replace everything on this device with the GitHub copy (${rf.size} items)?`)) return;
    const before = state;
    ghApplying = true;
    state = unflatten(rf, { settings: state.settings, h: [], events: [], tasks: {} }, doc);
    save();
    ghApplying = false;
    ghSaveBase(c, rf);
    settingsDialog.close();
    prevBloomIds = null; gardenSig = '';
    render();
    showToast('Replaced with the GitHub copy', 'Undo', () => {
      state = before; save(); prevBloomIds = null; gardenSig = ''; render();
    });
  } catch (e) { ghApplying = false; showToast(`Restore failed: ${e.message}`); }
}

$('#ghSaveBtn').addEventListener('click', async () => {
  const repo = GH_REPO;
  const profile = $('#ghProfile').value.trim();
  const typed = $('#ghToken').value.trim();
  const c = ghCfg();
  if (!profile) { showToast('Give this backup a name, like user-1'); return; }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { showToast('Repository should look like your-name/grove-data'); return; }
  if (!typed && !c.token) { showToast('Paste your GitHub token'); return; }
  const next = { repo, token: typed || c.token, profile, last: 0 };
  try {                                                  // refuse to put personal data in a public repo
    const info = await fetch(`https://api.github.com/repos/${repo}`, { headers: ghHeaders(next), cache: 'no-store' });
    if (!info.ok) throw new Error(ghError(info));
    if (!(await info.json()).private &&
        !confirm('This repository is PUBLIC — anyone could read your habits, tasks and moods. Use it anyway?')) return;
  } catch (e) { ghNote(`Could not connect: ${e.message}`); showToast(`Could not connect: ${e.message}`); return; }
  ghSaveCfg(next);
  $('#ghToken').value = '';
  ghNote('Syncing…');
  await ghSync(false);
});

$('#ghSyncBtn').addEventListener('click', () => {
  if (!ghCfg().token) { showToast('Connect GitHub first'); return; }
  ghNote('Syncing…');
  ghSync(false);
});
$('#ghPullBtn').addEventListener('click', ghReplace);
$('#ghOffBtn').addEventListener('click', () => {
  try { localStorage.removeItem(GH_KEY); localStorage.removeItem(GH_BASE_KEY); } catch (e) {}
  $('#ghRepo').value = GH_REPO; $('#ghToken').value = ''; $('#ghProfile').value = '';
  ghNote(ghStatusLine());
  showToast('Disconnected on this device. GitHub keeps its copy');
});
document.addEventListener('visibilitychange', () => {       // opening or returning to the app syncs
  if (!document.hidden && Date.now() - ghTried > 30000) ghSync(true);
});
setInterval(() => { if (!document.hidden && Date.now() - ghTried > 240000) ghSync(true); }, 60000);

/* ---------------- demo seed: two years of life ---------------- */

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedDemo() {
  if (state.h.length && !confirm('Replace your current data with two years of demo history?')) return;
  const rand = mulberry32(20261221);
  const t = todayKey();
  const s = freshState();

  const defs = [
    { id: 'water',  name: 'Drink water',    icon: '💧', type: 'count', target: 8,     unit: 'glasses', color: 'sky',    ago: 730, base: 0.82 },
    { id: 'sleep',  name: 'Sleep 7–9h',     icon: '🌙', type: 'count', target: 8,     unit: 'hours',   color: 'violet', ago: 730, base: 0.74 },
    { id: 'steps',  name: 'Steps',          icon: '👟', type: 'count', target: 7500,  unit: 'steps',   color: 'peach',  ago: 690, base: 0.68 },
    { id: 'skin',   name: 'Skincare',       icon: '✨', type: 'check', target: 1,     unit: '',        color: 'amber',  ago: 600, base: 0.86 },
    { id: 'deep',   name: 'Deep work',      icon: '🧠', type: 'check', target: 1,     unit: '',        color: 'sage',   ago: 420, base: 0.62 },
  ];
  s.h = defs.map((d) => ({
    id: d.id, name: d.name, icon: d.icon, type: d.type,
    ...(d.type === 'count' ? { target: d.target, unit: d.unit } : {}),
    color: d.color, createdAt: addDays(t, -d.ago),
  }));

  const vacationStart = -310, vacationEnd = -298;       // two weeks where life happened
  const doneYesterday = {};

  for (let off = -730; off <= 0; off++) {
    const key = addDays(t, off);
    const dow = parseKey(key).getDay();
    const weekend = dow === 0 || dow === 6;
    const inVacation = off >= vacationStart && off <= vacationEnd;
    const day = { habits: {} };

    for (const d of defs) {
      if (key < s.h.find((x) => x.id === d.id).createdAt) continue;
      let p = d.base;
      if (d.id === 'deep' && weekend) p *= 0.45;
      if (inVacation) p *= 0.12;
      if (doneYesterday[d.id]) p = Math.min(0.97, p + 0.13);   // momentum

      const hit = rand() < p;
      doneYesterday[d.id] = hit;

      if (d.type === 'check') {
        if (hit) day.habits[d.id] = 1;
      } else if (d.id === 'water') {
        day.habits[d.id] = hit ? (rand() < 0.55 ? 8 : rand() < 0.7 ? 7 : 6) : Math.floor(rand() * 5);
      } else if (d.id === 'sleep') {
        day.habits[d.id] = hit ? (rand() < 0.3 ? 9 : 8) : 5 + Math.floor(rand() * 3);
      } else if (d.id === 'steps') {
        day.habits[d.id] = hit ? 7500 + Math.floor(rand() * 4500) : Math.floor(2500 + rand() * 4200);
      }
    }

    if (off > -90) day.mood = Math.max(1, Math.min(5, 3 + Math.round((rand() - 0.42) * 3)));
    s.days[key] = day;
  }

  const titles = ['Prep slides for Thursday', 'Book flights to Lisbon', 'Reply to Priya',
    'Grocery run', 'Call the dentist', 'Water the balcony plants', 'Renew gym pass'];
  for (let off = -7; off <= 0; off++) {
    const key = addDays(t, off);
    const n = 2 + Math.floor(rand() * 3);
    s.tasks[key] = Array.from({ length: n }, (_, i) => ({
      id: uid(), title: titles[(off + i * 3 + 7) % titles.length],
      done: off < 0 ? rand() < 0.7 : rand() < 0.35, created: nowStamp(),
    }));
  }

  // a lived-in calendar, matching the habits above
  s.events = [
    { id: uid(), title: 'Team standup', date: t, time: '09:30', cat: 'meeting', repeat: 'weekdays', lead: 10, created: nowStamp() },
    { id: uid(), title: 'Drink water', date: t, time: '09:00', cat: 'water', repeat: 'interval', every: 2, end: '21:00', lead: 0, created: nowStamp() },
    { id: uid(), title: 'Personal time', date: t, time: '19:00', cat: 'personal', repeat: 'daily', lead: 5, created: nowStamp() },
  ];

  state = s;
  save();
  prevBloomIds = null;
  gardenSig = '';
  settingsDialog.close();
  render();
  showToast('Two years of demo history planted');
}

/* ---------------- calendar ---------------- */

const CATS = [
  { id: 'meeting',  label: 'Meeting',       emoji: '👥' },
  { id: 'water',    label: 'Water',         emoji: '💧' },
  { id: 'personal', label: 'Personal time', emoji: '🌿' },
  { id: 'focus',    label: 'Focus',         emoji: '🎯' },
  { id: 'other',    label: 'Other',         emoji: '📌' },
];
const CAT_COLOR = { meeting: 'sky', water: 'bloom', personal: 'violet', focus: 'sage', other: 'amber' };
const catOf = (id) => CATS.find((c) => c.id === id) || CATS[4];
const catHex = (id) => COLOR_HEX[CAT_COLOR[id] || 'sage'];

let calMonth = todayKey().slice(0, 7);
let calSelected = todayKey();

function hhmmToMin(str) { const [h, m] = String(str || '09:00').split(':').map(Number); return h * 60 + m; }
function minToHHMM(n) {
  n = ((n % 1440) + 1440) % 1440;
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}

function eventOccursOn(ev, key) {
  if (key < ev.date) return false;
  const dow = parseKey(key).getDay();            // 0 = Sunday
  switch (ev.repeat || 'once') {
    case 'once':     return key === ev.date;
    case 'daily':    return true;
    case 'weekdays': return dow >= 1 && dow <= 5;
    case 'weekly':   return dow === parseKey(ev.date).getDay();
    case 'interval': return true;
    default:         return key === ev.date;
  }
}

function occurrencesOn(ev, key) {
  if (!eventOccursOn(ev, key)) return [];
  const start = hhmmToMin(ev.time);
  if ((ev.repeat || 'once') !== 'interval') return [start];
  const end = hhmmToMin(ev.end || '21:00');
  const step = Math.max(1, Number(ev.every) || 2) * 60;
  const out = [];
  for (let m = start; m <= end; m += step) out.push(m);
  return out;
}

function occDate(key, min) {
  const d = parseKey(key);                       // noon-anchored
  d.setHours(Math.floor(min / 60), min % 60, 0, 0);
  return d;
}

function relTime(ms) {
  const diff = Math.round((ms - Date.now()) / 60000);
  if (diff <= 0) return 'now';
  if (diff < 60) return `in ${diff}m`;
  const h = Math.round(diff / 60);
  if (h < 24) return `in ${h}h`;
  return `in ${Math.round(h / 24)}d`;
}

function renderCalendar() {
  const [y, m] = calMonth.split('-').map(Number);
  $('#calTitle').textContent = new Date(y, m - 1, 1)
    .toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;      // Monday first
  const daysInMonth = new Date(y, m, 0).getDate();
  const t = todayKey();
  const cells = [];
  for (const d of ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']) {
    cells.push(`<div class="cal-dow" aria-hidden="true">${d}</div>`);
  }
  for (let i = 0; i < lead; i++) cells.push('<div class="cal-cell blank" aria-hidden="true"></div>');
  for (let day = 1; day <= daysInMonth; day++) {
    const key = `${calMonth}-${String(day).padStart(2, '0')}`;
    const evs = state.events.filter((e) => eventOccursOn(e, key));
    const cats = [...new Set(evs.map((e) => e.cat || 'other'))].slice(0, 4);
    cells.push(`<button type="button" class="cal-cell ${key === t ? 'today' : ''} ${key === calSelected ? 'selected' : ''}" data-day="${key}" aria-label="${key}${evs.length ? `, ${evs.length} event${evs.length === 1 ? '' : 's'}` : ''}">
      <span class="cal-num">${day}</span>
      <span class="cal-dots">${cats.map((c) => `<i style="--c:${catHex(c)}"></i>`).join('')}</span>
      ${evs.length > 1 ? `<span class="cal-count">${evs.length}</span>` : ''}
    </button>`);
  }
  $('#calGrid').innerHTML = cells.join('');
  renderCalendarDay();
  renderUpcoming();
}

function renderCalendarDay() {
  const k = calSelected;
  const title = parseKey(k).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  $('#calDayTitle').textContent = k === todayKey() ? `Today · ${title}` : title;

  const items = [];
  for (const ev of state.events) for (const min of occurrencesOn(ev, k)) items.push({ ev, min });
  items.sort((a, b) => a.min - b.min);

  const steps = stepsToday(k);
  const stepsLine = steps ? `<div class="cal-steps-line">👟 ${Number(steps).toLocaleString()} steps</div>` : '';
  const list = items.length
    ? items.map(({ ev, min }) => `
      <div class="cal-item">
        <span class="cal-time">${minToHHMM(min)}</span>
        <span class="cal-dot" style="--c:${catHex(ev.cat)}"></span>
        <span class="cal-item-title">${escapeHtml(ev.title)}</span>
        ${ev.repeat && ev.repeat !== 'once' ? '<span class="cal-repeat" title="Repeats">↻</span>' : ''}
        <button type="button" class="icon-btn sm" data-edit="${ev.id}" aria-label="Edit ${escapeHtml(ev.title)}">✎</button>
        <a class="icon-btn sm" href="${escapeHtml(alarmURL(ev, min))}" data-alarm="${ev.id}" data-min="${min}" aria-label="Set iPhone alarm for ${escapeHtml(ev.title)}">⏰</a>
        <button type="button" class="icon-btn sm" data-ics="${ev.id}" aria-label="Send ${escapeHtml(ev.title)} to phone calendar">📅</button>
      </div>`).join('')
    : '<p class="empty-note">Nothing planned. Add a meeting, a water break, some you-time.</p>';
  $('#calDayList').innerHTML = stepsLine + list;
}

function nextOccurrences(limit = 5) {
  const out = [];
  const seen = new Set();
  const now = Date.now();
  let k = todayKey();
  for (let i = 0; i < 21 && out.length < limit; i++) {
    for (const ev of state.events) {
      if (seen.has(ev.id)) continue;
      for (const min of occurrencesOn(ev, k)) {
        const occ = occDate(k, min);
        if (occ.getTime() < now - 60000) continue;
        out.push({ ev, occ });
        seen.add(ev.id);                        // one line per event, its next occurrence
        break;
      }
    }
    k = addDays(k, 1);
  }
  return out.sort((a, b) => a.occ - b.occ).slice(0, limit);
}

function renderUpcoming() {
  const next = nextOccurrences(5);
  $('#upcomingList').innerHTML = next.length
    ? next.map(({ ev, occ }) => `
      <div class="up-item">
        <span>${catOf(ev.cat).emoji} ${escapeHtml(ev.title)}</span>
        <span class="up-when">${relTime(occ.getTime())}</span>
      </div>`).join('')
    : '<p class="empty-note">A quiet stretch ahead.</p>';
}

/* ---- event dialog ---- */

const eventDialog = $('#eventDialog');
let editingEventId = null;
let selectedCat = 'meeting';

function paintCats() {
  $('#evCat').innerHTML = CATS.map((c) =>
    `<button type="button" class="chip ${selectedCat === c.id ? 'on' : ''}" data-cat="${c.id}" aria-pressed="${selectedCat === c.id}">${c.emoji} ${c.label}</button>`).join('');
}

function nextHour() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return `${String(d.getHours()).padStart(2, '0')}:00`;
}

function openEventDialog(ev, preset = {}) {
  editingEventId = ev ? ev.id : null;
  $('#eventDialogTitle').textContent = ev ? 'Edit event' : 'New event';
  $('#evTitle').value = ev ? ev.title : (preset.title || '');
  $('#evDate').value = ev ? ev.date : (preset.date || calSelected || todayKey());
  $('#evTime').value = ev ? ev.time : (preset.time || nextHour());
  $('#evRepeat').value = ev ? (ev.repeat || 'once') : (preset.repeat || 'once');
  $('#evLead').value = String(ev ? (ev.lead ?? 10) : (preset.lead ?? 10));
  $('#evEvery').value = ev ? (ev.every || 2) : (preset.every || 2);
  $('#evEnd').value = ev ? (ev.end || '21:00') : '21:00';
  selectedCat = ev ? (ev.cat || 'other') : (preset.cat || 'meeting');
  paintCats();
  $('#intervalFields').hidden = $('#evRepeat').value !== 'interval';
  $('#evDeleteBtn').hidden = !ev;
  eventDialog.showModal();
}

const QUICK = [
  { cat: 'meeting',  label: '👥 Meeting',       preset: { title: '', repeat: 'once', lead: 10 } },
  { cat: 'water',    label: '💧 Water',         preset: { title: 'Drink water', repeat: 'interval', lead: 0, every: 2 } },
  { cat: 'personal', label: '🌿 Personal time', preset: { title: 'Personal time', repeat: 'daily', lead: 5 } },
  { cat: 'focus',    label: '🎯 Focus block',   preset: { title: 'Focus block', repeat: 'once', lead: 5 } },
];

const MINE_KEY = 'grove.quick.v1';          // your own quick buttons, kept on this device
function mine() { try { return JSON.parse(localStorage.getItem(MINE_KEY)) || []; } catch (e) { return []; } }
function saveMine(list) { try { localStorage.setItem(MINE_KEY, JSON.stringify(list)); } catch (e) {} }

function renderQuick() {
  $('#calQuick').innerHTML = QUICK.map((q) =>
    `<button type="button" class="chip" data-quick="${q.cat}">${q.label}</button>`).join('')
    + mine().map((t, i) =>
    `<span class="quick-mine"><button type="button" class="chip" data-mine="${i}">⭐ ${escapeHtml(t)}</button><button type="button" class="chip" data-drop="${i}" aria-label="Remove ${escapeHtml(t)}">✕</button></span>`).join('')
    + '<span class="quick-mine"><input type="text" id="quickNew" placeholder="Add your own…" aria-label="New quick button name" maxlength="40"><button type="button" class="chip" data-add>+ Add</button></span>';
}

function openMine(title) {
  openEventDialog(null, { title, cat: 'other', repeat: 'once', lead: 5, date: calSelected });
}

function addMine() {
  const title = $('#quickNew').value.trim();
  if (!title) { $('#quickNew').focus(); return; }
  const list = mine();
  if (!list.includes(title)) saveMine([...list, title]);
  renderQuick();
  openMine(title);
}

renderQuick();

$('#calQuick').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.add !== undefined) { addMine(); return; }
  if (btn.dataset.drop !== undefined) { saveMine(mine().filter((_, i) => i !== Number(btn.dataset.drop))); renderQuick(); return; }
  if (btn.dataset.mine !== undefined) { openMine(mine()[Number(btn.dataset.mine)]); return; }
  const q = QUICK.find((x) => x.cat === btn.dataset.quick);
  if (q) openEventDialog(null, Object.assign({ cat: q.cat, date: calSelected }, q.preset));
});

$('#calQuick').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'quickNew') { e.preventDefault(); addMine(); }
});

$('#calGrid').addEventListener('click', (e) => {
  const cell = e.target.closest('[data-day]');
  if (!cell) return;
  calSelected = cell.dataset.day;
  renderCalendar();
});

$('#calDayList').addEventListener('click', (e) => {
  const edit = e.target.closest('[data-edit]');
  if (edit) {
    const ev = state.events.find((x) => x.id === edit.dataset.edit);
    if (ev) openEventDialog(ev);
    return;
  }
  const alarm = e.target.closest('[data-alarm]');
  if (alarm) {
    const ev = state.events.find((x) => x.id === alarm.dataset.alarm);
    if (ev) checkPhoneAlarm(e, ev, calSelected, Number(alarm.dataset.min));
    return;
  }
  const ics = e.target.closest('[data-ics]');
  if (ics) {
    const ev = state.events.find((x) => x.id === ics.dataset.ics);
    if (ev) exportEventICS(ev);
  }
});

$('#evCat').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-cat]');
  if (!chip) return;
  selectedCat = chip.dataset.cat;
  paintCats();
});

$('#evRepeat').addEventListener('change', () => {
  $('#intervalFields').hidden = $('#evRepeat').value !== 'interval';
});

$('#calAddBtn').addEventListener('click', () => openEventDialog(null, { date: calSelected }));

$('#eventForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('#evTitle').value.trim();
  if (!title) return;
  const data = {
    title,
    date: $('#evDate').value || todayKey(),
    time: $('#evTime').value || '09:00',
    cat: selectedCat,
    repeat: $('#evRepeat').value,
    lead: Number($('#evLead').value) || 0,
    every: Math.max(1, Number($('#evEvery').value) || 2),
    end: $('#evEnd').value || '21:00',
  };
  if (editingEventId) {
    const ev = state.events.find((x) => x.id === editingEventId);
    if (ev) Object.assign(ev, data); else state.events.push(Object.assign({ id: editingEventId }, data));
  } else {
    state.events.push(Object.assign({ id: uid(), created: nowStamp() }, data));
  }
  save();
  eventDialog.close();
  calSelected = data.date;
  calMonth = data.date.slice(0, 7);
  renderCalendar();
  showToast(`${title} saved`);
  tickReminders();                                   // an event due right now still fires (and its alarm wins the toast)
});

$('#evDeleteBtn').addEventListener('click', () => {
  const ev = state.events.find((x) => x.id === editingEventId);
  if (!ev) return;
  eventDialog.close();
  const idx = state.events.indexOf(ev);
  state.events.splice(idx, 1);
  save();
  renderCalendar();
  showToast(`${ev.title} deleted`, 'Undo', () => {
    state.events.splice(idx, 0, ev);
    save();
    renderCalendar();
  });
});

$('#calPrev').addEventListener('click', () => shiftMonth(-1));
$('#calNext').addEventListener('click', () => shiftMonth(1));
$('#calToday').addEventListener('click', () => {
  calMonth = todayKey().slice(0, 7);
  calSelected = todayKey();
  renderCalendar();
});

function shiftMonth(n) {
  const [y, m] = calMonth.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  calMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  renderCalendar();
}

/* ---- reminders: sound, buzz, notification ---- */

const FIRED_KEY = 'grove.fired.v1';
const SNOOZE_KEY = 'grove.snooze.v1';

function firedMap() {
  try { return JSON.parse(localStorage.getItem(FIRED_KEY)) || {}; } catch (e) { return {}; }
}
function saveFired(map) {
  const keep = addDays(todayKey(), -2);
  for (const k of Object.keys(map)) if (k.slice(0, 10) < keep) delete map[k];
  try { localStorage.setItem(FIRED_KEY, JSON.stringify(map)); } catch (e) {}
}
function snoozeList() {
  try { return JSON.parse(localStorage.getItem(SNOOZE_KEY)) || []; } catch (e) { return []; }
}
function saveSnoozes(list) {
  try { localStorage.setItem(SNOOZE_KEY, JSON.stringify(list)); } catch (e) {}
}

let audioCtx = null;
function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) {}
}
document.addEventListener('pointerdown', unlockAudio, { once: true });
document.addEventListener('keydown', unlockAudio, { once: true });

function chime() {
  if (!state.settings.sound || !audioCtx) return;
  try {
    const t0 = audioCtx.currentTime;
    [880, 1174.66, 1567.98].forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const t = t0 + i * 0.18;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.2, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      o.connect(g).connect(audioCtx.destination);
      o.start(t);
      o.stop(t + 0.65);
    });
  } catch (e) {}
}

function buzz(pattern = [180, 90, 180, 90, 260]) {
  if (state.settings.buzz && navigator.vibrate) {
    try { navigator.vibrate(pattern); } catch (e) {}
  }
}

function systemNotify(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const opts = { body, icon: 'icons/icon-192.png', tag: 'grove-reminder' };
  const plain = () => { try { new Notification(title, opts); } catch (e) {} };
  if (!('serviceWorker' in navigator)) { plain(); return; }
  navigator.serviceWorker.getRegistration()
    .then((reg) => (reg ? reg.showNotification(title, opts) : plain()))
    .catch(plain);
}

let titleTimer = null;
function fireReminder(ev, occ) {
  const when = occ ? occ.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : 'now';
  chime();
  buzz();
  if (document.hidden) {
    systemNotify(ev.title, `Reminder · ${when}`);
    document.title = `⏰ ${ev.title} — Grove`;
    clearTimeout(titleTimer);
    titleTimer = setTimeout(() => { document.title = 'Grove — a planner for daily life'; }, 60000);
  }
  showToast(`⏰ ${ev.title} · ${when}`, 'Snooze 5', () => snooze(ev, 5));
}

function snooze(ev, mins) {
  const list = snoozeList();
  list.push({ id: ev.id, title: ev.title, cat: ev.cat, at: Date.now() + mins * 60000 });
  saveSnoozes(list);
  showToast(`Snoozed ${mins} min`);
}

function tickReminders(nowMs = Date.now()) {
  const now = new Date(nowMs);
  const key = fmtKey(now);

  const snoozes = snoozeList();
  const due = snoozes.filter((s) => s.at <= nowMs);
  if (due.length) {
    saveSnoozes(snoozes.filter((s) => s.at > nowMs));
    for (const s of due) {
      const ev = state.events.find((e) => e.id === s.id) || { id: s.id, title: s.title, cat: s.cat };
      fireReminder(ev, new Date(s.at));
    }
  }

  const fired = firedMap();
  let changed = false;
  for (const ev of state.events) {
    for (const min of occurrencesOn(ev, key)) {
      const fk = `${key}|${ev.id}|${min}`;
      if (fired[fk]) continue;
      const occ = occDate(key, min);
      const remindAt = occ.getTime() - (Number(ev.lead) || 0) * 60000;
      if (nowMs < remindAt) continue;
      fired[fk] = 1;
      changed = true;
      if (nowMs > occ.getTime() + 10 * 60000) continue;   // opened late: don't cry over old alarms
      fireReminder(ev, occ);
    }
  }
  if (changed) saveFired(fired);
}
setInterval(() => tickReminders(), 15000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) tickReminders(); });

/* ---- iPhone Clock alarm, through an Apple Shortcut named "Grove Alarm" ---- */

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function alarmURL(ev, min) {
  const at = minToHHMM(min - (Number(ev.lead) || 0));
  const text = `${at}|${String(ev.title).replace(/\|/g, '/')}`;
  return `shortcuts://run-shortcut?name=${encodeURIComponent('Grove Alarm')}&input=text&text=${encodeURIComponent(text)}`;
}

function checkPhoneAlarm(e, ev, key, min) {
  if (!isIOS) { e.preventDefault(); showToast('Clock alarms work on iPhone only'); return; }
  const ringsIn = occDate(key, min).getTime() - (Number(ev.lead) || 0) * 60000 - Date.now();
  // a Clock alarm holds a time, not a date: it rings at the next time the clock shows it
  if (ringsIn <= 0) { e.preventDefault(); showToast('That time has passed'); return; }
  if (ringsIn > 24 * 3600000) { e.preventDefault(); showToast('More than a day away — use 📅 for this one'); return; }
}

/* ---- phone calendar (.ics) ---- */

function icsEscape(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}
function icsDT(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}00`;
}

/* one VEVENT per time of day, so "every 2 hours" rings every time, not once a day */
function eventBlock(ev) {
  const repeat = ev.repeat || 'once';
  let day = ev.date || todayKey();
  if (repeat === 'weekdays') {                     // a series must not start on a weekend
    while ([0, 6].includes(parseKey(day).getDay())) day = addDays(day, 1);
  }
  const rrule = {
    daily: 'FREQ=DAILY',
    weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    weekly: `FREQ=WEEKLY;BYDAY=${['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][parseKey(day).getDay()]}`,
    interval: 'FREQ=DAILY',
  }[repeat];
  const lead = Number(ev.lead) || 0;

  return occurrencesOn({ ...ev, date: day }, day).flatMap((min) => {
    const start = occDate(day, min);
    const end = new Date(start.getTime() + (repeat === 'interval' ? 5 : 30) * 60000);
    return [
      'BEGIN:VEVENT',
      `UID:${ev.id}${repeat === 'interval' ? '-' + min : ''}@grove`,
      `DTSTAMP:${icsDT(new Date())}`,
      `DTSTART:${icsDT(start)}`,
      `DTEND:${icsDT(end)}`,
      `SUMMARY:${icsEscape(ev.title)}`,
      ...(rrule ? [`RRULE:${rrule}`] : []),
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${icsEscape(ev.title)}`,
      `TRIGGER:${lead ? `-PT${lead}M` : 'PT0M'}`,
      'END:VALARM',
      'END:VEVENT',
    ];
  });
}

function calendarICS(events) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Grove//Planner//EN', 'CALSCALE:GREGORIAN']
    .concat(events.flatMap((ev) => eventBlock(ev)))
    .concat('END:VCALENDAR')
    .join('\r\n');
}

function downloadFile(name, text, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportEventICS(ev) {
  downloadFile(`${(ev.title || 'event').replace(/[^\w-]+/g, '-').toLowerCase()}.ics`, calendarICS([ev]), 'text/calendar');
  showToast(isIOS ? 'Tap Download, open the file, then Add All' : 'Calendar file ready — open it to add the alert');
}

$('#calExportBtn').addEventListener('click', () => {
  if (!state.events.length) { showToast('No events yet'); return; }
  downloadFile(`grove-calendar-${todayKey()}.ics`, calendarICS(state.events), 'text/calendar');
  showToast(isIOS ? 'Tap Download, open the file, then Add All' : `Saved ${state.events.length} events to a calendar file`);
});

/* ---------------- steps ---------------- */

function stepsHabit() {
  return state.h.find((h) => !h.archived && h.type === 'count' &&
    /step/i.test(`${h.unit || ''} ${h.name || ''}`));
}

function stepsToday(k = todayKey()) {
  const d = state.days[k];
  if (d && Number.isFinite(d.steps)) return d.steps;
  const h = stepsHabit();                        // fall back to the Steps habit's own value
  return h ? val(k, h) : 0;
}

function setSteps(k, n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  ensureDay(k).steps = n;
  const h = stepsHabit();
  if (h && (h.createdAt || '') <= k) ensureDay(k).habits[h.id] = n;
  return n;
}

function parseSteps(text, fallbackKey = todayKey()) {
  const out = {};
  const t = String(text || '').trim();
  if (!t) return out;
  const put = (k, v) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(k || '') && Number.isFinite(v) && v >= 0) out[k] = Math.round(v);
  };

  try {
    const j = JSON.parse(t);
    if (Array.isArray(j)) {
      for (const row of j) put(row.date || row.day || row.startDate, Number(row.steps ?? row.value ?? row.count));
    } else if (j && typeof j === 'object' && j.steps == null && j.value == null) {
      for (const [k, v] of Object.entries(j)) put(k, Number(v));
    } else if (j && typeof j === 'object') {
      put(j.date || fallbackKey, Number(j.steps ?? j.value));
    }
    if (Object.keys(out).length) return out;
  } catch (e) { /* not JSON, keep going */ }

  for (const line of t.split(/\r?\n/)) {
    const m = line.match(/(\d{4}-\d{2}-\d{2})([^\d]*)([\d.,\s]+)/);
    if (!m) continue;
    const num = Number(m[3].replace(/[\s,]/g, ''));
    if (Number.isFinite(num)) put(m[1], num);
  }
  if (Object.keys(out).length) return out;

  const plain = t.replace(/[,\s]/g, '').match(/^(\d+(\.\d+)?)(steps?)?$/i);
  if (plain) put(fallbackKey, Number(plain[1]));
  return out;
}

function renderSteps() {
  const k = todayKey();
  const n = stepsToday(k);
  const h = stepsHabit();
  const goal = h && h.target ? h.target : 7500;
  $('#stepsToday').textContent = Number(n || 0).toLocaleString();
  $('#stepsFill').style.width = `${Math.min(100, Math.round(((n || 0) / goal) * 100))}%`;
  $('#stepsGoalNote').textContent = `goal ${goal.toLocaleString()} steps`;
  $('#stepsAgo').textContent = n >= goal ? 'goal reached 🎉' : n ? `${(goal - n).toLocaleString()} to go` : '';
  $('#stepsMeta').textContent = h ? `synced with “${h.name}”` : '';
}

const stepsDialog = $('#stepsDialog');

function openStepsDialog(manual = false) {
  $('#stepsInput').value = stepsToday() || '';
  $('#stepsPaste').value = '';
  $('#shortcutUrl').textContent = `${location.origin}${location.pathname}?steps=`;
  stepsDialog.showModal();
  if (manual) $('#stepsInput').focus(); else $('#stepsPaste').focus();
}

$('#stepsImportBtn').addEventListener('click', () => openStepsDialog(false));
$('#stepsManualBtn').addEventListener('click', () => openStepsDialog(true));

$('#stepsFileBtn').addEventListener('click', () => $('#stepsFile').click());
$('#stepsFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = () => { $('#stepsPaste').value = r.result; };
  r.readAsText(f);
  e.target.value = '';
});

$('#stepsForm').addEventListener('submit', (e) => {
  e.preventDefault();
  let applied = 0;
  const manual = $('#stepsInput').value.trim();
  if (manual !== '') { setSteps(todayKey(), Number(manual)); applied++; }
  const parsed = parseSteps($('#stepsPaste').value);
  for (const [k, v] of Object.entries(parsed)) { setSteps(k, v); applied++; }
  save();
  stepsDialog.close();
  render();
  showToast(applied ? `Steps saved for ${applied} day${applied === 1 ? '' : 's'}` : 'Nothing to save');
});



/* ---------------- misc ---------------- */

document.addEventListener('keydown', (e) => {
  if (e.key !== 'n' && e.key !== 'N') return;
  const tag = (document.activeElement.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (document.querySelector('dialog[open]')) return;
  e.preventDefault();
  $('#taskInput').focus();
});

// another tab changed the data — follow along
window.addEventListener('storage', (e) => {
  if (e.key !== KEY) return;
  state = loadState();
  prevBloomIds = null;
  gardenSig = '';
  render();
});

// midnight rollover — an app left open past midnight must start the new day
let lastSeenDay = todayKey();
function checkRollover(dayKey = todayKey()) {
  if (dayKey === lastSeenDay) return false;
  lastSeenDay = dayKey;
  prevBloomIds = null;
  gardenSig = '';
  render();
  showToast(`A fresh day — ${parseKey(dayKey).toLocaleDateString(undefined, { weekday: 'long' })} begins`);
  return true;
}
setInterval(() => checkRollover(), 30000);

/* ---------------- test hooks ---------------- */

window.__grove = {
  state: () => state,
  streak, bestStreak, completionRatio, xpTotal, levelInfo,
  todayKey, addDays, fmtKey, parseKey, seedDemo,
  events: {
    occursOn: eventOccursOn, occurrencesOn, occDate, tick: tickReminders,
    ics: () => calendarICS(state.events), next: () => nextOccurrences(5),
    open: (id) => { const ev = state.events.find((x) => x.id === id); if (ev) openEventDialog(ev); },
  },
  steps: { today: stepsToday, set: setSteps, parse: parseSteps, habit: stepsHabit, open: openStepsDialog },
  exportJSON: () => JSON.stringify(state),
  importJSON: (json) => {
    const s = JSON.parse(json);
    if (!s || !Array.isArray(s.h) || typeof s.days !== 'object') throw new Error('bad shape');
    state = s;
    state.settings = Object.assign({ grace: 1, name: '', sound: true, buzz: true }, state.settings || {});
    state.tasks = state.tasks || {};
    state.events = Array.isArray(state.events) ? state.events : [];
    save(); prevBloomIds = null; gardenSig = ''; render();
  },
  render,
  checkRollover,
};

/* ---------------- go ---------------- */

/* steps handed over by an iPhone Shortcut: index.html?steps=8972 (or ?steps=8972&date=2026-12-20) */
(function applyStepsFromUrl() {
  const p = new URLSearchParams(location.search);
  if (!p.has('steps')) return;
  const n = Number(p.get('steps'));
  const k = p.get('date') || todayKey();
  if (Number.isFinite(n) && n >= 0) {
    setSteps(k, n);
    save();
    showToast(`👟 ${Math.round(n).toLocaleString()} steps saved${k === todayKey() ? '' : ` for ${k}`}`);
  }
  const url = new URL(location.href);
  url.searchParams.delete('steps');
  url.searchParams.delete('date');
  history.replaceState(null, '', url.pathname + url.search + url.hash);
})();

render();

/* ask iOS not to evict Grove's data under storage pressure */
try {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
} catch (e) { /* not supported: backups are the safety net */ }

setTimeout(() => ghSync(true), 1200);           // sync every time Grove opens

/* offline support — only on http(s); file:// and old browsers just run normally */
if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) =>
      console.info('Grove: offline mode unavailable', e));
  });
}

/* ---- goals ---- */
function renderGoals() {
  const box = document.getElementById('goalList');
  if (!box) return;
  const list = state.goals || [];
  box.innerHTML = list.length ? list.map((g) => {
    const pct = Math.min(100, Math.round((g.now / g.target) * 100));
    return `<div class="goal" data-id="${escapeHtml(g.id)}"><div><strong>${escapeHtml(g.title)}</strong><span>${g.now} of ${g.target} ${escapeHtml(g.unit)} · ${pct}%</span></div>
      <progress max="100" value="${pct}" aria-label="${escapeHtml(g.title)} progress"></progress>
      <div class="goal-row"><input type="number" step="any" inputmode="decimal" placeholder="1" aria-label="Amount to add"><button type="button" class="chip" data-goal="add">+ Log</button><button type="button" class="chip" data-goal="del">✕ Delete</button></div></div>`;
  }).join('') : '<p>No goals yet. Add one below.</p>';
}

document.getElementById('goalList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-goal]');
  if (!btn) return;
  const card = btn.closest('.goal');
  const g = (state.goals || []).find((x) => x.id === card.dataset.id);
  if (!g) return;
  if (btn.dataset.goal === 'del') {
    if (!confirm(`Delete the goal “${g.title}”?`)) return;
    state.goals = state.goals.filter((x) => x !== g);
  } else {
    const n = Number(card.querySelector('input').value || 1);
    g.now = Math.max(0, Math.round((g.now + n) * 100) / 100);
  }
  save(); renderGoals();
});

document.getElementById('goalForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const title = f.title.value.trim(), target = Number(f.target.value);
  if (!title || !(target > 0)) return;
  state.goals = [...(state.goals || []), { id: 'g' + Date.now(), title, target, unit: f.unit.value.trim(), now: 0 }];
  save(); renderGoals(); e.target.reset();
});

renderGoals();
