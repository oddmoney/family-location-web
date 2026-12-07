// 가족 공유 일정(달력). app.js 의 sb, state, $, must, toast, memberColor 를 함께 쓴다.
// 같은 가족이면 누구나 보고/등록/수정/삭제할 수 있다(서버 RLS). 작성자/수정자는 서버 트리거가 기록한다.
// 종일 일정: starts_at / ends_at 은 시작일·마지막 날의 현지 0시(마지막 날 포함) — 앱과 같은 규칙.
'use strict';

const cal = {
  open: false,
  month: null,      // 그 달 1일 (Date, 현지)
  selected: null,   // 'YYYY-MM-DD'
  events: [],
  channel: null,
  editing: null,    // 수정 중인 일정 (새 일정이면 null)
  loadSeq: 0,
};

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function atTime(dateStr, timeStr) {
  const d = parseYmd(dateStr);
  const [h, m] = (timeStr || '00:00').split(':').map(Number);
  d.setHours(h, m, 0, 0);
  return d;
}
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayTitleFmt = new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });

/** 달력에 보이는 6주(42일)의 첫날 (일요일) */
const gridStart = (month) => addDays(month, -month.getDay());

/** 일정이 걸친 현지 날짜 [시작, 마지막] ('YYYY-MM-DD') */
function eventDates(e) {
  const s = new Date(e.starts_at);
  let t = new Date(e.ends_at);
  if (!e.all_day && t > s) t = new Date(t.getTime() - 1); // 자정에 딱 끝나면 그 날은 제외
  const sd = ymd(s);
  const ed = ymd(t);
  return [sd, ed < sd ? sd : ed];
}

function eventsOn(dateStr) {
  return cal.events
    .filter((e) => { const [s, t] = eventDates(e); return s <= dateStr && dateStr <= t; })
    .sort((a, b) => (b.all_day - a.all_day) || (new Date(a.starts_at) - new Date(b.starts_at)));
}

function timeLabel(e) {
  const s = new Date(e.starts_at);
  const t = new Date(e.ends_at);
  const [sd, ed] = eventDates(e);
  if (e.all_day) return sd === ed ? '종일' : `${md(parseYmd(sd))} – ${md(parseYmd(ed))} 종일`;
  if (sd === ed) return `${hm(s)} – ${hm(t)}`;
  return `${md(s)} ${hm(s)} – ${md(t)} ${hm(t)}`;
}

// 음력(한국 단기력). 브라우저가 단기력을 모르면 중국 음력(거의 같음), 그것도 없으면 표시하지 않는다.
const lunarFmt = (() => {
  for (const c of ['dangi', 'chinese']) {
    try {
      const f = new Intl.DateTimeFormat(`ko-KR-u-ca-${c}`, { month: 'numeric', day: 'numeric', timeZone: 'Asia/Seoul' });
      if (f.resolvedOptions().calendar === c) return f;
    } catch (_) { /* 지원 안 함 */ }
  }
  return null;
})();

/** 예: "10월 28일", 윤달이면 "윤6월 1일" */
function lunarLabel(date) {
  if (!lunarFmt) return '';
  // 정오로 맞춰 날짜 경계 문제를 피한다 (서울 기준 정오 = UTC 03시)
  const noon = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), 3));
  const parts = lunarFmt.formatToParts(noon);
  const month = parts.find((p) => p.type === 'month')?.value ?? '';
  const day = parts.find((p) => p.type === 'day')?.value ?? '';
  if (!month || !day) return '';
  const m = month.replace(/월$/, '');
  return `${m}월 ${day.replace(/일$/, '')}일`;
}

const nameOf = (id) => (id && state.profiles.get(id)?.display_name) || '알 수 없음';

// ───────────── 열기 / 닫기 / 불러오기 ─────────────

function openCalendar() {
  if (cal.open || !state.family) return;
  cal.open = true;
  const today = new Date();
  cal.month = new Date(today.getFullYear(), today.getMonth(), 1);
  cal.selected = ymd(today);
  cal.events = [];
  $('#calendar').hidden = false;
  history.pushState({ calendar: true }, ''); // 휴대폰 뒤로가기로 달력만 닫히게
  renderCalendar();
  subscribeEvents();
  loadEvents();
}

function closeCalendar(fromPopState = false) {
  if (!cal.open) return;
  cal.open = false;
  closeEditor();
  $('#calendar').hidden = true;
  if (cal.channel) { sb.removeChannel(cal.channel); cal.channel = null; }
  if (!fromPopState && history.state?.calendar) history.back();
}

function subscribeEvents() {
  if (cal.channel) sb.removeChannel(cal.channel);
  cal.channel = sb.channel('web-events')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'events' }, () => loadEvents())
    .subscribe();
}

async function loadEvents() {
  if (!cal.open) return;
  const seq = ++cal.loadSeq;
  const from = gridStart(cal.month);
  const to = addDays(from, 42);
  try {
    const rows = await must(sb.from('events').select('*')
      .eq('family_id', state.family.id)
      .lt('starts_at', to.toISOString())
      .gte('ends_at', from.toISOString())
      .order('starts_at')
      .limit(1000));
    if (seq !== cal.loadSeq) return; // 그 사이 다른 달로 넘어감
    cal.events = rows;
    renderCalendar();
  } catch (e) {
    console.error(e);
    toast('일정을 불러오지 못했습니다.');
  }
}

function goToMonth(month, selected) {
  $('#cal-jump').hidden = true;
  cal.month = new Date(month.getFullYear(), month.getMonth(), 1);
  const today = new Date();
  const isThisMonth = cal.month.getFullYear() === today.getFullYear() && cal.month.getMonth() === today.getMonth();
  cal.selected = selected || ymd(isThisMonth ? today : cal.month);
  renderCalendar();
  loadEvents();
}

const shiftMonth = (n) => goToMonth(new Date(cal.month.getFullYear(), cal.month.getMonth() + n, 1));

// ───────────── 그리기 ─────────────

function renderCalendar() {
  $('#cal-title').textContent = `${cal.month.getFullYear()}년 ${cal.month.getMonth() + 1}월 ▾`;
  const grid = $('#cal-grid');
  grid.replaceChildren();
  WEEKDAYS.forEach((w, i) => {
    const el = document.createElement('div');
    el.className = 'wd' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '');
    el.textContent = w;
    grid.appendChild(el);
  });
  const todayStr = ymd(new Date());
  const start = gridStart(cal.month);
  for (let i = 0; i < 42; i++) {
    const d = addDays(start, i);
    const ds = ymd(d);
    const cell = document.createElement('div');
    cell.className = 'day';
    if (d.getMonth() !== cal.month.getMonth()) cell.classList.add('other');
    if (d.getDay() === 0) cell.classList.add('sun');
    if (d.getDay() === 6) cell.classList.add('sat');
    if (ds === todayStr) cell.classList.add('today');
    if (ds === cal.selected) cell.classList.add('selected');

    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = d.getDate();
    cell.appendChild(num);

    const list = eventsOn(ds);
    for (const e of list.slice(0, 2)) {
      const label = document.createElement('div');
      label.className = 'label';
      label.style.background = memberColor(e.created_by || e.id);
      label.textContent = e.title;
      cell.appendChild(label);
    }
    if (list.length > 2) {
      const more = document.createElement('div');
      more.className = 'more';
      more.textContent = `+${list.length - 2}`;
      cell.appendChild(more);
    }
    cell.addEventListener('click', () => {
      if (d.getMonth() !== cal.month.getMonth()) goToMonth(d, ds);
      else { cal.selected = ds; renderCalendar(); }
    });
    grid.appendChild(cell);
  }
  renderDayEvents();
}

function renderDayEvents() {
  const day = parseYmd(cal.selected);
  const lunar = lunarLabel(day);
  $('#cal-day-title').textContent = dayTitleFmt.format(day) + (lunar ? `  ·  음력 ${lunar}` : '');
  const ul = $('#cal-day-events');
  ul.replaceChildren();
  const list = eventsOn(cal.selected);
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = "일정이 없습니다. '+ 일정 추가'를 눌러 등록하세요.";
    ul.appendChild(li);
    return;
  }
  for (const e of list) {
    const li = document.createElement('li');
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.background = memberColor(e.created_by || e.id);
    const info = document.createElement('div');
    info.className = 'grow';

    const time = document.createElement('div');
    time.className = 'muted';
    time.textContent = timeLabel(e);
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = e.title;
    info.append(time, title);
    if (e.note) {
      const note = document.createElement('div');
      note.className = 'note';
      note.textContent = e.note;
      info.appendChild(note);
    }
    const by = document.createElement('div');
    by.className = 'muted';
    by.textContent = e.updated_by && e.updated_by !== e.created_by
      ? `등록 ${nameOf(e.created_by)} · 수정 ${nameOf(e.updated_by)}`
      : `등록 ${nameOf(e.created_by)}`;
    info.appendChild(by);

    li.append(bar, info);
    li.addEventListener('click', () => openEditor(e));
    ul.appendChild(li);
  }
}

// ───────────── 등록 / 수정 / 삭제 ─────────────

const ed = {
  title: () => $('#ev-title'),
  allDay: () => $('#ev-allday'),
  sd: () => $('#ev-start-date'),
  st: () => $('#ev-start-time'),
  edate: () => $('#ev-end-date'),
  et: () => $('#ev-end-time'),
  note: () => $('#ev-note'),
};
let lastStart = null; // 시작을 옮길 때 일정 길이를 유지하기 위한 이전 시작

function editorStart() { return atTime(ed.sd().value, ed.allDay().checked ? '00:00' : ed.st().value); }
function editorEnd() { return atTime(ed.edate().value, ed.allDay().checked ? '00:00' : ed.et().value); }

function setEditorRange(start, end) {
  ed.sd().value = ymd(start); ed.st().value = hm(start);
  ed.edate().value = ymd(end); ed.et().value = hm(end);
  lastStart = editorStart();
}

function openEditor(event) {
  cal.editing = event;
  $('#ev-heading').textContent = event ? '일정 수정' : '새 일정';
  ed.title().value = event?.title || '';
  ed.note().value = event?.note || '';
  ed.allDay().checked = !!event?.all_day;
  if (event) {
    if (event.all_day) {
      const [sd, edStr] = eventDates(event);
      setEditorRange(atTime(sd, '09:00'), atTime(edStr, '10:00'));
    } else {
      setEditorRange(new Date(event.starts_at), new Date(event.ends_at));
    }
  } else {
    // 새 일정: 오늘이면 다음 정각, 다른 날이면 오전 9시부터 1시간
    const now = new Date();
    let start;
    if (cal.selected === ymd(now) && now.getHours() < 23) {
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1);
    } else {
      start = atTime(cal.selected, '09:00');
    }
    setEditorRange(start, new Date(start.getTime() + 3600_000));
  }
  $('#ev-delete').hidden = !event;
  updateEditor();
  $('#event-editor').hidden = false;
  if (!event) ed.title().focus();
}

function closeEditor() {
  $('#event-editor').hidden = true;
  cal.editing = null;
}

/** 입력이 바뀔 때마다: 종일이면 시간 숨김, 저장 버튼 활성/오류 표시 */
function updateEditor() {
  const allDay = ed.allDay().checked;
  ed.st().hidden = allDay;
  ed.et().hidden = allDay;
  const start = editorStart();
  const end = editorEnd();
  const badRange = !(start <= end) || isNaN(start) || isNaN(end);
  const err = $('#ev-error');
  err.hidden = !badRange;
  err.textContent = badRange ? '종료가 시작보다 빠릅니다.' : '';
  $('#ev-save').disabled = badRange || !ed.title().value.trim();
}

/** 시작을 옮기면 일정 길이를 유지한 채 종료도 같이 옮긴다 */
function onStartChanged() {
  const newStart = editorStart();
  if (lastStart && !isNaN(newStart)) {
    const length = Math.max(0, editorEnd() - lastStart);
    const newEnd = new Date(newStart.getTime() + length);
    ed.edate().value = ymd(newEnd);
    if (!ed.allDay().checked) ed.et().value = hm(newEnd);
  }
  lastStart = newStart;
  updateEditor();
}

async function saveEvent() {
  const title = ed.title().value.trim().slice(0, 100);
  const note = ed.note().value.trim().slice(0, 1000) || null;
  const allDay = ed.allDay().checked;
  const start = editorStart();
  const end = editorEnd();
  if (!title || !(start <= end)) { updateEditor(); return; }
  const row = {
    family_id: state.family.id, title, note,
    starts_at: start.toISOString(), ends_at: end.toISOString(), all_day: allDay,
  };
  const btn = $('#ev-save');
  btn.disabled = true;
  try {
    if (cal.editing) await must(sb.from('events').update(row).eq('id', cal.editing.id));
    else await must(sb.from('events').insert(row));
    closeEditor();
    await loadEvents();
  } catch (e) {
    console.error(e);
    toast(`저장하지 못했습니다: ${e.message || e}`);
    updateEditor();
  }
}

async function deleteEvent() {
  const e = cal.editing;
  if (!e) return;
  if (!confirm(`'${e.title}' 일정을 삭제할까요?\n가족 모두의 달력에서 지워집니다.`)) return;
  try {
    await must(sb.from('events').delete().eq('id', e.id));
    closeEditor();
    await loadEvents();
  } catch (err) {
    console.error(err);
    toast(`삭제하지 못했습니다: ${err.message || err}`);
  }
}

// ───────────── 이벤트 연결 ─────────────

$('#cal-open').addEventListener('click', openCalendar);
$('#cal-close').addEventListener('click', () => closeCalendar());
$('#cal-today').addEventListener('click', () => goToMonth(new Date()));
$('#cal-prev').addEventListener('click', () => shiftMonth(-1));
$('#cal-next').addEventListener('click', () => shiftMonth(1));
$('#cal-add').addEventListener('click', () => openEditor(null));

// 연월 콤보박스로 한 번에 이동
$('#cal-title').addEventListener('click', () => {
  const box = $('#cal-jump');
  if (!box.hidden) { box.hidden = true; return; }
  const y = cal.month.getFullYear();
  const thisYear = new Date().getFullYear();
  const ys = $('#cal-year');
  ys.replaceChildren();
  for (let i = Math.min(y, thisYear) - 10; i <= Math.max(y, thisYear) + 10; i++) ys.add(new Option(`${i}년`, i));
  ys.value = y;
  const ms = $('#cal-month');
  ms.replaceChildren();
  for (let i = 1; i <= 12; i++) ms.add(new Option(`${i}월`, i));
  ms.value = cal.month.getMonth() + 1;
  box.hidden = false;
});
$('#cal-jump-go').addEventListener('click', () => {
  $('#cal-jump').hidden = true;
  goToMonth(new Date(Number($('#cal-year').value), Number($('#cal-month').value) - 1, 1));
});
$('#cal-jump-cancel').addEventListener('click', () => { $('#cal-jump').hidden = true; });
window.addEventListener('popstate', () => { if (cal.open) closeCalendar(true); });

// 달력을 좌우로 밀어 달 바꾸기
{
  let x0 = null;
  let y0 = null;
  const grid = $('#cal-grid');
  grid.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  grid.addEventListener('touchend', (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0;
    const dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) shiftMonth(dx < 0 ? 1 : -1);
  }, { passive: true });
}

$('#ev-cancel').addEventListener('click', closeEditor);
$('#ev-save').addEventListener('click', saveEvent);
$('#ev-delete').addEventListener('click', deleteEvent);
$('#ev-title').addEventListener('input', updateEditor);
$('#ev-allday').addEventListener('change', updateEditor);
$('#ev-start-date').addEventListener('change', onStartChanged);
$('#ev-start-time').addEventListener('change', onStartChanged);
$('#ev-end-date').addEventListener('change', updateEditor);
$('#ev-end-time').addEventListener('change', updateEditor);

// 화면에 다시 돌아오면 최신 일정으로
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && cal.open) loadEvents();
});
