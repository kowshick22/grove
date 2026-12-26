'use strict';
/* type-to-add, daily trackers, books, Sunday review, vision list, colour themes */
const X = () => state.x || (state.x = {});
const xset = (k, v) => { X()[k] = v; save(); renderExtras(); };
const monday = () => addDays(todayKey(), -((parseKey(todayKey()).getDay() + 6) % 7));

function parseQuick(text) {
  let t = ` ${text} `, date = todayKey(), time = null;
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  t = t.replace(/\s(today|tomorrow|(sun|mon|tue|wed|thu|fri|sat)(day|sday|nesday|rsday|urday)?)(?=\s)/i, (m, w, d) => {
    if (d) date = addDays(date, (days.indexOf(d.toLowerCase()) - parseKey(date).getDay() + 7) % 7);
    else if (w.toLowerCase() === 'tomorrow') date = addDays(date, 1);
    return '';
  });
  t = t.replace(/\s(?:at )?(\d{1,2})(?::(\d\d))?\s?(am|pm)?(?=\s)/i, (m, h, min, ap) => {
    if ((!ap && !min) || +h > 23 || +min > 59) return m;
    let n = +h;
    if (ap) n = (n % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
    time = `${String(n).padStart(2, '0')}:${min || '00'}`;
    return '';
  });
  return { title: t.trim(), date, time };
}

const mins = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

const isSunday = () => parseKey(todayKey()).getDay() === 0;
const QUESTIONS = [['proud', 'What are you proud of?'], ['heavy', 'What felt heavy?'], ['change', 'What will you do differently?']];
const reviewBox = document.createElement('dialog');
reviewBox.id = 'reviewBox';
document.body.appendChild(reviewBox);

function openReview() {
  if (reviewBox.open) return;
  const w = monday();
  reviewBox.innerHTML = `<form method="dialog"><h3>🗓️ Sunday review</h3>${QUESTIONS.map(([k, q]) =>
    `<label>${q}<textarea name="${k}" rows="2">${escapeHtml(X()[k + ':' + w] || '')}</textarea></label>`).join('')}
    <div class="goal-row"><button class="chip" value="close">Later</button><button class="chip" value="save">Save</button></div></form>`;
  reviewBox.returnValue = '';
  reviewBox.showModal();
}

reviewBox.addEventListener('close', () => {
  if (reviewBox.returnValue !== 'save') return;
  const w = monday();
  reviewBox.querySelectorAll('textarea').forEach((t) => { X()[t.name + ':' + w] = t.value.trim(); });
  X()['reviewed:' + w] = true;
  save();
  showToast('Review saved');
});

function sundayPopup() {
  renderExtras();
  if (isSunday() && !X()['reviewed:' + monday()] && !document.querySelector('dialog[open]')) openReview();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) sundayPopup(); });

const TABS = ['Today','Week','Month','Year','Goals','Study & Work','Vision board','Letters','Review','Budget','Self-care','Reminders','Body','Home','Books','Travel','Wishlist','Habit Tracker'];
const LISTS = ['Study & Work','Letters','Budget','Self-care','Reminders','Body','Home','Travel','Wishlist'];
const SHOW = {                                   // existing Grove sections shown on each tab
  Today: ['#garden', '.titleblock', '#todaySection', '.two-col', '#typeForm'], Month: ['#typeForm', '#calendarSection'],
  Goals: ['#goalsSection'], Reminders: ['#typeForm'], Body: ['#stepsSection'], 'Habit Tracker': ['#todaySection', '[aria-labelledby="historyHeading"]'],
};
let tab = 'Today';
const tabBar = document.createElement('nav');
tabBar.id = 'tabBar';
tabBar.setAttribute('aria-label', 'Planner sections');
document.querySelector('main').prepend(tabBar);
tabBar.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  render();
  window.scrollTo(0, 0);
});

function showTab() {
  tabBar.innerHTML = TABS.map((t) => `<button type="button" class="chip" data-tab="${t}"${t === tab ? ' aria-current="page"' : ''}>${t}</button>`).join('');
  const on = (SHOW[tab] || []).map((q) => document.querySelector(q)).filter(Boolean);
  const keep = new Set();
  on.forEach((el) => keep.add(el.closest('main > *')));
  [...document.querySelector('main').children].forEach((el) => {
    if (el !== tabBar && el.id !== 'extras') el.classList.toggle('tab-off', !keep.has(el));
  });
}

function eventLines(k) {
  const out = [];
  for (const ev of state.events) for (const min of occurrencesOn(ev, k)) out.push({ min, title: ev.title });
  return out.sort((a, b) => a.min - b.min);
}

const HOUR = 52;                                 // pixel height of one hour
let day = todayKey();
let lastTop = 0, lastLeft = 0;

function timeline() {
  const start = addDays(day, -((parseKey(day).getDay() + 6) % 7));
  const keys = [...Array(7).keys()].map((n) => addDays(start, n));
  const pad = (h) => String(h).padStart(2, '0');
  const head = keys.map((k) => {
    const d = parseKey(k);
    return `<div class="dayhead${k === todayKey() ? ' now' : ''}">${d.toLocaleDateString(undefined, { weekday: 'short' })} ${d.getDate()}</div>`;
  }).join('');
  const columns = keys.map((k) => {
    const items = [];
    for (const ev of state.events) for (const min of occurrencesOn(ev, k)) items.push({ ev, min });
    items.sort((a, b) => a.min - b.min);
    const ends = [];                              // overlapping events sit side by side
    items.forEach((it) => {
      let c = ends.findIndex((end) => end <= it.min);
      if (c < 0) c = ends.length;
      ends[c] = it.min + 60; it.col = c;
    });
    const cols = ends.length || 1;
    const slots = [...Array(24).keys()].map((h) =>
      `<button type="button" class="slot" data-x="slot" data-k="${k}" data-n="${h}" aria-label="Add event ${k} at ${h}:00"></button>`).join('');
    const blocks = items.map(({ ev, min, col }) =>
      `<div class="block" style="top:${min / 60 * HOUR}px;left:${100 * col / cols}%;width:${100 / cols}%">
        <button type="button" data-x="edit" data-k="${k}" data-i="${escapeHtml(ev.id)}">${minToHHMM(min)} ${escapeHtml(ev.title)}</button>
        <a href="${escapeHtml(alarmURL(ev, min, k))}" data-x="ring" data-k="${k}" data-i="${escapeHtml(ev.id)}" data-n="${min}" aria-label="Set alarm">⏰</a></div>`).join('');
    return `<div class="daycol">${slots}${blocks}</div>`;
  }).join('');
  const hours = [...Array(24).keys()].map((h) => `<div class="hour">${pad(h)}:00</div>`).join('');
  const month = parseKey(start).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  return `<div class="goal-row"><button type="button" class="chip" data-x="day" data-n="${addDays(day, -7)}" aria-label="Previous week">‹</button><button type="button" class="chip" data-x="day" data-n="${todayKey()}">Today</button><button type="button" class="chip" data-x="day" data-n="${addDays(day, 7)}" aria-label="Next week">›</button><button type="button" class="chip" data-x="new">+ Event</button></div>
    <h3>${month}</h3>
    <div class="week"><div class="weekgrid"><div></div>${head}<div>${hours}</div>${columns}</div></div>`;
}

function renderExtras() {
  const box = document.getElementById('extras');
  if (!box) return;
  showTab();
  const x = X();
  let html = '';
  if (tab === 'Week') {
    html = timeline();
  } else if (tab === 'Year') {
    const y = parseKey(todayKey()).getFullYear();
    html = [y, y + 1].map((yr) => `<h3>${yr}</h3><div class="goal-row">${[...Array(12).keys()].map((m) =>
      `<button type="button" class="chip" data-x="month" data-n="${yr}-${String(m + 1).padStart(2, '0')}">${new Date(yr, m, 1).toLocaleDateString(undefined, { month: 'short' })}</button>`).join('')}</div>`).join('');
  } else if (LISTS.includes(tab)) {
    const list = x['list:' + tab] || [], money = tab === 'Budget';
    html = `<h3>${tab}</h3>${list.map((o, i) => `<p><label class="row"><input type="checkbox" data-x="tick" data-i="${i}"${o.done ? ' checked' : ''}> <span>${escapeHtml(o.t)}${o.a ? ` · ₹${o.a}` : ''}</span></label> <button type="button" class="chip" data-x="drop" data-i="${i}" aria-label="Delete">✕</button></p>`).join('') || '<p>Nothing here yet.</p>'}
      ${money ? `<p><strong>Total: ₹${list.reduce((n, o) => n + (o.a || 0), 0)}</strong></p>` : ''}
      <div class="goal-row"><input id="newItem" placeholder="${tab === 'Letters' ? 'Write a note to yourself' : 'Add an item'}">${money ? '<input id="newAmt" type="number" inputmode="decimal" placeholder="Amount">' : ''}<button type="button" class="chip" data-x="add">+ Add</button></div>`;
  } else if (tab === 'Books') {
    html = `<h3>📖 Reading</h3>${(x.books || []).map((b, i) => `<p>${escapeHtml(b.t)}: page ${b.p} <button type="button" class="chip" data-x="page" data-i="${i}" data-n="5">+5</button> <button type="button" class="chip" data-x="page" data-i="${i}" data-n="10">+10</button> <button type="button" class="chip" data-x="dropbook" data-i="${i}" aria-label="Remove book">✕</button></p>`).join('')}
      <div class="goal-row"><input id="newBook" placeholder="Book title"><button type="button" class="chip" data-x="book">+ Add book</button></div>`;
  } else if (tab === 'Vision board') {
    html = `<h3>✨ The life you’re building</h3><label>Your vision<input data-key="vision" value="${escapeHtml(x.vision || '')}"></label>`;
  } else if (tab === 'Review') {
    const past = Object.keys(x).filter((k) => k.startsWith('reviewed:')).map((k) => k.slice(9)).sort().reverse();
    html = `<h3>🗓️ Sunday review</h3>${isSunday() ? '<button type="button" class="chip" data-x="review">Open review</button>' : '<p>Opens on Sundays.</p>'}
      ${past.map((w) => `<h3>Week of ${w}</h3>${QUESTIONS.map(([k, q]) => `<p>${q}<br>${escapeHtml(x[k + ':' + w] || '—')}</p>`).join('')}`).join('')}`;
  } else if (tab === 'Today') {
    html = `<h3>🎨 Colour theme</h3><div class="goal-row">${[['Rose', 0], ['Meadow', 120], ['Reef', 210], ['Night', 270]].map(([n, h]) => `<button type="button" class="chip" data-x="theme" data-n="${h}">${n}</button>`).join('')}</div>`;
  }
  box.innerHTML = html;
  box.classList.toggle('tab-off', !html);
  const grid = box.querySelector('.week');
  if (grid) {                                     // keep the scroll position between redraws
    const fresh = box.dataset.day !== day;
    grid.scrollTop = fresh ? 7 * HOUR : lastTop;
    grid.scrollLeft = fresh ? Math.max(0, ((parseKey(day).getDay() + 6) % 7) * 96) : lastLeft;
    lastTop = grid.scrollTop; lastLeft = grid.scrollLeft;
    grid.addEventListener('scroll', () => { lastTop = grid.scrollTop; lastLeft = grid.scrollLeft; });
  }
  box.dataset.day = tab === 'Week' ? day : '';
}

function setTheme(h) {
  document.documentElement.style.filter = +h ? `hue-rotate(${+h}deg)` : '';
  try { localStorage.setItem('grove.theme', h); } catch (e) {}
}

document.getElementById('extras').addEventListener('change', (e) => {
  if (e.target.dataset.key) { X()[e.target.dataset.key] = e.target.value; save(); }
});

document.getElementById('extras').addEventListener('click', (e) => {
  const b = e.target.closest('[data-x]');
  if (!b) return;
  const { x: act, n, i } = b.dataset, books = (X().books || []).map((o) => ({ ...o }));
if (act === 'day') { day = n; renderExtras(); return; }
  const k = b.dataset.k;
  if (act === 'new') { calSelected = day; openEventDialog(null, { date: day }); return; }
  if (act === 'slot') { calSelected = k; openEventDialog(null, { date: k, time: `${n.padStart(2, '0')}:00` }); return; }
  if (act === 'edit') { calSelected = k; openEventDialog(state.events.find((v) => v.id === i)); return; }
  if (act === 'ring') { checkPhoneAlarm(e, state.events.find((v) => v.id === i), k, Number(n)); return; }
  const key = 'list:' + tab, list = (X()[key] || []).map((o) => ({ ...o }));
  if (act === 'add') {
    const t = document.getElementById('newItem').value.trim(), amt = Number(document.getElementById('newAmt')?.value || 0);
    if (t) xset(key, [...list, { t, a: amt, done: false }]);
  } else if (act === 'tick') { list[i].done = b.checked; xset(key, list); }
  else if (act === 'drop') { list.splice(Number(i), 1); xset(key, list); }
  else if (act === 'month') { tab = 'Month'; calMonth = n; calSelected = n + '-01'; render(); renderCalendar(); }
  else if (act === 'review') openReview();
  else if (act === 'theme') setTheme(n);
  else if (act === 'page') { books[i].p += Number(n); xset('books', books); }
  else if (act === 'dropbook') { books.splice(Number(i), 1); xset('books', books); }
  else if (act === 'book') { const t = document.getElementById('newBook').value.trim(); if (t) xset('books', [...books, { t, p: 0 }]); }
});

document.getElementById('typeForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = parseQuick(e.target.elements.q.value);
  if (!q.title) return;
  const clash = q.time && (state.events || []).find((v) => v.date === q.date && v.time && Math.abs(mins(v.time) - mins(q.time)) < 60);
  openEventDialog(null, Object.assign({ title: q.title, date: q.date, cat: 'other' }, q.time && { time: q.time }));
  if (clash) showToast(`Overlaps with ${clash.title} at ${clash.time}`);
  e.target.reset();
});

try { setTheme(localStorage.getItem('grove.theme') || 0); } catch (e) {}
sundayPopup();
