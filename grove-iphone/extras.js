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

function renderExtras() {
  const box = document.getElementById('extras');
  if (!box) return;
  const x = X();
  const field = (key, label, type = 'text', extra = '') =>
    `<label>${label}<input type="${type}" ${extra} data-key="${key}" value="${escapeHtml(String(x[key] ?? ''))}"></label>`;
  box.innerHTML = `
  <h3>📖 Reading</h3>
  ${(x.books || []).map((b, i) => `<p>${escapeHtml(b.t)}: page ${b.p} <button type="button" class="chip" data-x="page" data-i="${i}" data-n="5">+5</button> <button type="button" class="chip" data-x="page" data-i="${i}" data-n="10">+10</button> <button type="button" class="chip" data-x="dropbook" data-i="${i}" aria-label="Remove book">✕</button></p>`).join('')}
  <div class="goal-row"><input id="newBook" placeholder="Book title"><button type="button" class="chip" data-x="book">+ Add book</button></div>
  ${isSunday() ? '<h3>🗓️ Sunday review</h3><button type="button" class="chip" data-x="review">Open review</button>' : ''}
  <h3>✨ The life you’re building</h3>
  ${field('vision', 'Your vision')}
  <h3>🎨 Colour theme</h3>
  <div class="goal-row">${[['Rose', 0], ['Meadow', 120], ['Reef', 210], ['Night', 270]].map(([n, h]) => `<button type="button" class="chip" data-x="theme" data-n="${h}">${n}</button>`).join('')}</div>`;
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
  if (act === 'review') openReview();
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
