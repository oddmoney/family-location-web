// 가족 공유 일정(달력). app.js 의 sb, state, $, must, toast, memberColor 를 함께 쓴다.
// 같은 가족이면 누구나 보고/등록/수정/삭제할 수 있다(서버 RLS). 작성자/수정자는 서버 트리거가 기록한다.
// 종일 일정: starts_at / ends_at 은 시작일·마지막 날의 현지 0시(마지막 날 포함) — 앱과 같은 규칙.
// 반복/음력 규칙도 앱(EventOccurrences.kt, Lunar.kt)과 같다.
'use strict';

const cal = {
  open: false,
  month: null,      // 그 달 1일 (Date, 현지)
  selected: null,   // 'YYYY-MM-DD'
  events: [],       // 서버에서 받은 일정 (반복 일정은 첫 회차)
  occ: [],          // 화면에 그릴 회차들 { event, start, end, key }
  channel: null,
  editing: null,    // 수정 중인 일정 (새 일정이면 null)
  repeat: 'none',   // 편집 중 반복 선택
  loadSeq: 0,
  count: 1,         // 한 번에 보이는 달 수 (화면 폭에 따라 1~3)
};

/** 화면 폭에 맞는 달 수: 태블릿/모니터에서는 2~3달을 나란히 */
const monthCountFor = (width) => (width >= 1400 ? 3 : width >= 900 ? 2 : 1);
const monthAt = (n) => new Date(cal.month.getFullYear(), cal.month.getMonth() + n, 1);
const lastMonth = () => monthAt(cal.count - 1);
/** d 가 보이는 달들 중 몇 번째 달인지 (-1: 안 보임) */
function visibleIndex(d) {
  const diff = (d.getFullYear() - cal.month.getFullYear()) * 12 + d.getMonth() - cal.month.getMonth();
  return diff >= 0 && diff < cal.count ? diff : -1;
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const DAY_MS = 86400000;
const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function atTime(dateStr, timeStr) {
  if (!dateStr) return new Date(NaN);
  const d = parseYmd(dateStr);
  const [h, m] = (timeStr || '00:00').split(':').map(Number);
  d.setHours(h, m, 0, 0);
  return d;
}
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const daysBetween = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / DAY_MS);
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const daysInMonth = (d) => new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
const dayTitleFmt = new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });

/** 달력에 보이는 6주(42일)의 첫날 (일요일) */
const gridStart = (month) => addDays(month, -month.getDay());

// ───────────── 음력 ─────────────
// 한국 단기력(dangi). 브라우저가 모르면 중국 음력(거의 같음), 그것도 없으면 음력 기능을 숨긴다.

const lunarFmt = (() => {
  for (const c of ['dangi', 'chinese']) {
    try {
      const f = new Intl.DateTimeFormat(`ko-KR-u-ca-${c}`, { month: 'numeric', day: 'numeric', timeZone: 'Asia/Seoul' });
      if (f.resolvedOptions().calendar === c) return f;
    } catch (_) { /* 지원 안 함 */ }
  }
  return null;
})();
const lunarCache = new Map();

/** 양력 날짜 → { month, day, leap } (지원 안 하면 null) */
function lunarOf(date) {
  if (!lunarFmt) return null;
  const key = ymd(date);
  let v = lunarCache.get(key);
  if (!v) {
    // 서울 정오(UTC 03시)로 맞춰 날짜 경계 문제를 피한다
    const noon = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate(), 3));
    const parts = lunarFmt.formatToParts(noon);
    const mRaw = (parts.find((p) => p.type === 'month')?.value ?? '').replace(/월$/, '');
    const dRaw = parts.find((p) => p.type === 'day')?.value ?? '';
    const month = parseInt(mRaw.replace(/\D/g, ''), 10);
    const day = parseInt(dRaw.replace(/\D/g, ''), 10);
    if (!month || !day) return null;
    v = { month, day, leap: /\D/.test(mRaw) }; // 윤달은 "윤6" 처럼 숫자 외 글자가 붙는다
    lunarCache.set(key, v);
  }
  return v;
}

const lunarText = (l) => `${l.leap ? '윤' : ''}${l.month}월 ${l.day}일`;

/** 그 날이 음력 달의 마지막 날인지 */
const isLunarLastDay = (d) => lunarOf(addDays(d, 1))?.day === 1;

/** [date] 가 속한 음력 해 (양력 연도로). 설 전의 1~2월은 전년도. */
function lunarYearOf(date) {
  const l = lunarOf(date);
  return date.getMonth() <= 1 && l && l.month >= 10 ? date.getFullYear() - 1 : date.getFullYear();
}

/** 음력 → 양력 Date. 30일이 없는 달이면 마지막 날, 그런 윤달이 없으면 null */
function lunarToSolar(year, month, day, leap) {
  let d = new Date(year, 0, 15);
  let found = false;
  for (let i = 0; i < 45; i++, d = addDays(d, 1)) {
    const l = lunarOf(d);
    if (l && l.month === 1 && l.day === 1 && !l.leap) { found = true; break; }
  }
  if (!found) return null;
  for (let i = 0; i < 390; i++, d = addDays(d, 1)) {
    const l = lunarOf(d);
    if (!l) return null;
    if (i > 0 && l.month === 1 && l.day === 1 && !l.leap) return null;
    if (l.month === month && l.leap === leap && (l.day === day || (l.day < day && isLunarLastDay(d)))) return d;
  }
  return null;
}

// ───────────── 공휴일 ─────────────
// 앱 Holidays.kt 와 같은 규칙. 양력·음력 공휴일 + 대체공휴일 + 아래 임시공휴일.

const EXTRA_HOLIDAYS = { '2026-06-03': '지방선거', '2028-04-12': '국회의원 선거' };
const holidayCache = new Map();

function holidaysOf(year) {
  let map = holidayCache.get(year);
  if (map) return map;
  const names = new Map(); // 'YYYY-MM-DD' -> [이름]
  const add = (d, n) => { const k = ymd(d); if (!names.has(k)) names.set(k, []); names.get(k).push(n); };
  const fixed = (m, day, n) => { const d = new Date(year, m - 1, day); add(d, n); return d; };
  const isHol = (d) => names.has(ymd(d));

  fixed(1, 1, '신정');
  const samil = fixed(3, 1, '삼일절');
  const children = fixed(5, 5, '어린이날');
  fixed(6, 6, '현충일');
  const liberation = fixed(8, 15, '광복절');
  const foundation = fixed(10, 3, '개천절');
  const hangul = fixed(10, 9, '한글날');
  const christmas = fixed(12, 25, '성탄절');

  const around = (d) => (d ? [addDays(d, -1), d, addDays(d, 1)] : null);
  const seol = around(lunarToSolar(year, 1, 1, false));
  seol?.forEach((d) => add(d, '설날'));
  const buddha = lunarToSolar(year, 4, 8, false);
  if (buddha) add(buddha, '부처님오신날');
  const chuseok = around(lunarToSolar(year, 8, 15, false));
  chuseok?.forEach((d) => add(d, '추석'));
  for (const [k, n] of Object.entries(EXTRA_HOLIDAYS)) if (k.startsWith(`${year}-`)) add(parseYmd(k), n);

  // 대체공휴일: 설·추석 연휴가 일요일이나 다른 공휴일과 겹치면 연휴 다음 첫 비공휴일
  if (year >= 2014) {
    for (const group of [seol, chuseok]) {
      if (!group) continue;
      if (group.some((d) => d.getDay() === 0 || names.get(ymd(d)).length > 1)) {
        let d = addDays(group[2], 1);
        while (isHol(d) || d.getDay() === 0) d = addDays(d, 1);
        add(d, '대체공휴일');
      }
    }
  }
  // 대체공휴일: 아래 공휴일이 토·일요일이나 다른 공휴일과 겹치면 다음 첫 평일 (같은 날 겹치면 하루만)
  const rule = [];
  if (year >= 2014) rule.push(children);
  if (year >= 2021) rule.push(liberation, foundation, hangul);
  if (year >= 2022) rule.push(samil);
  if (year >= 2023) { if (buddha) rule.push(buddha); rule.push(christmas); }
  const lunarDays = new Set([...(seol || []), ...(chuseok || [])].map(ymd));
  const targets = [...new Set(rule.map(ymd))].sort();
  for (const k of targets) {
    const t = parseYmd(k);
    const weekend = t.getDay() === 0 || t.getDay() === 6;
    const overlaps = names.get(k).length > 1 && !lunarDays.has(k); // 설·추석과 겹친 건 위에서 처리
    if (weekend || overlaps) {
      let d = addDays(t, 1);
      while (isHol(d) || d.getDay() === 0 || d.getDay() === 6) d = addDays(d, 1);
      add(d, '대체공휴일');
    }
  }

  map = new Map([...names].map(([k, v]) => [k, [...new Set(v)].join(' · ')]));
  holidayCache.set(year, map);
  return map;
}

const holidayName = (d) => holidaysOf(d.getFullYear()).get(ymd(d)) || null;

// ───────────── 반복 펼치기 ─────────────

/** 회차가 걸친 현지 날짜 [시작, 마지막] ('YYYY-MM-DD') */
function occDates(start, end, allDay) {
  let t = end;
  if (!allDay && end > start) t = new Date(end.getTime() - 1); // 자정에 딱 끝나면 그 날은 제외
  const sd = ymd(start);
  const edStr = ymd(t);
  return [sd, edStr < sd ? sd : edStr];
}

function lunarDayMatches(day, d) {
  const l = lunarOf(d);
  return !!l && (l.day === day || (l.day < day && isLunarLastDay(d)));
}

function repeatMatches(e, base, baseLunar, d) {
  if (ymd(d) === ymd(base)) return true;
  switch (e.repeat) {
    case 'weekly': return d.getDay() === base.getDay();
    case 'monthly':
      if (baseLunar) return lunarDayMatches(baseLunar.day, d);
      return d.getDate() === Math.min(base.getDate(), daysInMonth(d));
    case 'yearly':
      if (baseLunar) {
        const l = lunarOf(d);
        return !!l && l.month === baseLunar.month && !l.leap && lunarDayMatches(baseLunar.day, d);
      }
      return d.getMonth() === base.getMonth() && d.getDate() === Math.min(base.getDate(), daysInMonth(d));
    default: return false;
  }
}

/** [from, to] (Date, 날짜 단위, 둘 다 포함) 에 걸치는 모든 회차 */
function occurrencesBetween(events, from, to) {
  const out = [];
  for (const e of events) {
    const s0 = new Date(e.starts_at);
    const e0 = new Date(e.ends_at);
    const [bs, be] = occDates(s0, e0, e.all_day);
    if (!e.repeat || e.repeat === 'none') {
      if (bs <= ymd(to) && be >= ymd(from)) out.push({ event: e, start: s0, end: e0, key: e.id });
      continue;
    }
    const base = parseYmd(bs);
    const span = Math.min(366, Math.max(0, daysBetween(base, parseYmd(be))));
    const duration = e0 - s0;
    const baseLunar = e.lunar ? lunarOf(base) : null;
    let d = addDays(from, -span);
    if (d < base) d = base;
    for (; d <= to; d = addDays(d, 1)) {
      if (!repeatMatches(e, base, baseLunar, d)) continue;
      let start;
      let end;
      if (e.all_day) {
        start = startOfDay(d);
        end = addDays(d, span);
      } else {
        start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), s0.getHours(), s0.getMinutes());
        end = new Date(start.getTime() + duration);
      }
      out.push({ event: e, start, end, key: `${e.id}@${start.getTime()}` });
    }
  }
  return out;
}

function occurrencesOn(dateStr) {
  return cal.occ
    .filter((o) => { const [s, t] = occDates(o.start, o.end, o.event.all_day); return s <= dateStr && dateStr <= t; })
    .sort((a, b) => (b.event.all_day - a.event.all_day) || (a.start - b.start));
}

function timeLabel(o) {
  const [sd, edStr] = occDates(o.start, o.end, o.event.all_day);
  if (o.event.all_day) return sd === edStr ? '종일' : `${md(parseYmd(sd))} – ${md(parseYmd(edStr))} 종일`;
  if (sd === edStr) return `${hm(o.start)} – ${hm(o.end)}`;
  return `${md(o.start)} ${hm(o.start)} – ${md(o.end)} ${hm(o.end)}`;
}

/** 예: "매주 월요일", "매월 15일", "매년 음력 3월 15일". 반복 없는 음력 일정은 "음력 3월 15일" */
function repeatLabel(e) {
  const base = new Date(e.starts_at);
  const l = e.lunar ? lunarOf(base) : null;
  switch (e.repeat) {
    case 'weekly': return `매주 ${WEEKDAYS[base.getDay()]}요일`;
    case 'monthly': return l ? `매월 음력 ${l.day}일` : `매월 ${base.getDate()}일`;
    case 'yearly': return l ? `매년 음력 ${l.month}월 ${l.day}일` : `매년 ${base.getMonth() + 1}월 ${base.getDate()}일`;
    default: return l ? `음력 ${lunarText(l)}` : null;
  }
}

const nameOf = (id) => (id && state.profiles.get(id)?.display_name) || '전 구성원'; // 그룹에서 나갔거나 내보내진 사람

// ───────────── 열기 / 닫기 / 불러오기 ─────────────

function openCalendar() {
  if (cal.open || !state.family) return;
  cal.open = true;
  const today = new Date();
  cal.month = new Date(today.getFullYear(), today.getMonth(), 1);
  cal.selected = ymd(today);
  cal.count = monthCountFor(window.innerWidth);
  cal.events = [];
  cal.occ = [];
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
  const to = addDays(gridStart(lastMonth()), 42);
  try {
    // 반복 일정은 첫 회차가 기간보다 앞서도 필요하므로 따로 가져온다
    const [oneOff, recurring] = await Promise.all([
      must(sb.from('events').select('*')
        .eq('family_id', state.family.id)
        .eq('repeat', 'none')
        .lt('starts_at', to.toISOString())
        .gte('ends_at', from.toISOString())
        .limit(1000)),
      must(sb.from('events').select('*')
        .eq('family_id', state.family.id)
        .neq('repeat', 'none')
        .lt('starts_at', to.toISOString())
        .limit(1000)),
    ]);
    if (seq !== cal.loadSeq) return; // 그 사이 다른 달로 넘어감
    cal.events = [...oneOff, ...recurring];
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
  // 오늘이 보이는 달 안에 있으면 오늘, 아니면 첫 달 1일
  cal.selected = selected || ymd(visibleIndex(today) >= 0 ? today : cal.month);
  renderCalendar();
  loadEvents();
}

const shiftMonth = (n) => goToMonth(new Date(cal.month.getFullYear(), cal.month.getMonth() + n, 1));

// ───────────── 그리기 ─────────────

function renderCalendar() {
  const ym = (d) => `${d.getFullYear()}년 ${d.getMonth() + 1}월`;
  const last = lastMonth();
  const lastLabel = last.getFullYear() === cal.month.getFullYear() ? (last.getMonth() + 1) + '월' : ym(last);
  $('#cal-title').textContent = cal.count === 1 ? ym(cal.month) + ' ▾' : ym(cal.month) + ' ~ ' + lastLabel + ' ▾';
  // 한 달이면 720px, 여러 달이면 나란히 놓을 만큼 넓게
  document.querySelector('.cal-wrap').style.maxWidth = cal.count === 1 ? '' : `${cal.count * 520}px`;
  cal.occ = occurrencesBetween(cal.events, gridStart(cal.month), addDays(gridStart(last), 41));

  const container = $('#cal-grid');
  container.replaceChildren();
  for (let m = 0; m < cal.count; m++) container.appendChild(renderMonth(monthAt(m)));
  renderDayEvents();
}

/** 한 달 칸 (여러 달이면 위에 "12월" 같은 제목) */
function renderMonth(month) {
  const box = document.createElement('div');
  box.className = 'month';
  if (cal.count > 1) {
    const title = document.createElement('div');
    title.className = 'mtitle';
    title.textContent = `${month.getFullYear()}년 ${month.getMonth() + 1}월`;
    box.appendChild(title);
  }
  const grid = document.createElement('div');
  grid.className = 'mgrid';
  box.appendChild(grid);
  WEEKDAYS.forEach((w, i) => {
    const el = document.createElement('div');
    el.className = 'wd' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '');
    el.textContent = w;
    grid.appendChild(el);
  });
  const first = gridStart(month);
  const todayStr = ymd(new Date());
  for (let i = 0; i < 42; i++) {
    const d = addDays(first, i);
    const ds = ymd(d);
    const cell = document.createElement('div');
    cell.className = 'day';
    const inMonth = d.getMonth() === month.getMonth();
    if (!inMonth) cell.classList.add('other');
    if (d.getDay() === 0) cell.classList.add('sun');
    if (d.getDay() === 6) cell.classList.add('sat');
    if (ds === todayStr) cell.classList.add('today');
    if (holidayName(d)) cell.classList.add('holiday');
    if (ds === cal.selected) cell.classList.add('selected');

    const num = document.createElement('div');
    num.className = 'num';
    num.textContent = d.getDate();
    cell.appendChild(num);

    const list = occurrencesOn(ds);
    for (const o of list.slice(0, 2)) {
      const label = document.createElement('div');
      label.className = 'label';
      label.style.background = memberColor(o.event.created_by || o.event.id);
      label.textContent = o.event.title;
      cell.appendChild(label);
    }
    if (list.length > 2) {
      const more = document.createElement('div');
      more.className = 'more';
      more.textContent = `+${list.length - 2}`;
      cell.appendChild(more);
    }
    cell.addEventListener('click', () => {
      const idx = visibleIndex(d);
      if (idx >= 0) { cal.selected = ds; renderCalendar(); return; }
      // 보이는 달 밖이면: 앞쪽이면 그 달부터, 뒤쪽이면 그 달이 마지막이 되게
      const before = d < cal.month;
      goToMonth(before ? d : new Date(d.getFullYear(), d.getMonth() - (cal.count - 1), 1), ds);
    });
    grid.appendChild(cell);
  }
  return box;
}

// 화면 크기가 바뀌면(태블릿 회전, 창 크기) 보이는 달 수를 다시 정한다
window.addEventListener('resize', () => {
  if (!cal.open) return;
  const n = monthCountFor(window.innerWidth);
  if (n === cal.count) return;
  cal.count = n;
  renderCalendar();
  loadEvents();
});

function renderDayEvents() {
  const day = parseYmd(cal.selected);
  const l = lunarOf(day);
  const title = $('#cal-day-title');
  title.replaceChildren(document.createTextNode(dayTitleFmt.format(day)));
  const hol = holidayName(day);
  if (hol) {
    const h = document.createElement('span');
    h.className = 'holiday-name';
    h.textContent = hol;
    title.appendChild(h);
  }
  if (l) {
    const lunar = document.createElement('span');
    lunar.className = 'lunar';
    lunar.textContent = `음력 ${lunarText(l)}`;
    title.appendChild(lunar);
  }

  const ul = $('#cal-day-events');
  ul.replaceChildren();
  const list = occurrencesOn(cal.selected);
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = "일정이 없습니다. '+ 일정 추가'를 눌러 등록하세요.";
    ul.appendChild(li);
    return;
  }
  for (const o of list) {
    const e = o.event;
    const li = document.createElement('li');
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.background = memberColor(e.created_by || e.id);
    const info = document.createElement('div');
    info.className = 'grow';

    const time = document.createElement('div');
    time.className = 'muted';
    time.textContent = timeLabel(o);
    const titleEl = document.createElement('div');
    titleEl.className = 'title';
    titleEl.textContent = e.title;
    info.append(time, titleEl);
    const rl = repeatLabel(e);
    if (rl) {
      const r = document.createElement('div');
      r.className = 'repeat-label';
      r.textContent = e.repeat && e.repeat !== 'none' ? `↻ ${rl}` : rl;
      info.appendChild(r);
    }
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
  lunar: () => $('#ev-lunar'),
  ly: () => $('#ev-ly'),
  lm: () => $('#ev-lm'),
  ld: () => $('#ev-ld'),
  lleap: () => $('#ev-lleap'),
  sd: () => $('#ev-start-date'),
  st: () => $('#ev-start-time'),
  edate: () => $('#ev-end-date'),
  et: () => $('#ev-end-time'),
  note: () => $('#ev-note'),
};
let lastStart = null; // 시작을 옮길 때 일정 길이를 유지하기 위한 이전 시작

/** 음력 입력에서 고른 날짜의 양력 Date (없으면 null) */
function editorLunarSolar() {
  return lunarToSolar(Number(ed.ly().value), Number(ed.lm().value), Number(ed.ld().value), ed.lleap().checked);
}

function editorStart() {
  const time = ed.allDay().checked ? '00:00' : ed.st().value;
  if (ed.lunar().checked) { const d = editorLunarSolar(); return d ? atTime(ymd(d), time) : new Date(NaN); }
  return atTime(ed.sd().value, time);
}
function editorEnd() {
  const time = ed.allDay().checked ? '00:00' : ed.et().value;
  if (ed.lunar().checked) { const d = editorLunarSolar(); return d ? atTime(ymd(d), time) : new Date(NaN); } // 음력 일정은 하루짜리
  return atTime(ed.edate().value, time);
}

function setEditorRange(start, end) {
  ed.sd().value = ymd(start); ed.st().value = hm(start);
  ed.edate().value = ymd(end); ed.et().value = hm(end);
  lastStart = editorStart();
}

function fillSelect(sel, values, label, value) {
  sel.replaceChildren();
  for (const v of values) sel.add(new Option(label(v), v));
  sel.value = value;
}

// 안드로이드 브라우저의 시간 칸은 시계판이 떠서 불편하다 → 시/분 목록 두 개로 바꾼다.
// 실제 값은 원래 시간 칸에 그대로 두고, 목록은 그 값을 보여주고 바꾸기만 한다. (아이폰/PC 는 원래 칸 사용)
const timeSelects = [];
if (/Android/i.test(navigator.userAgent)) {
  for (const [input, name] of [[ed.st(), '시작'], [ed.et(), '종료']]) {
    const box = document.createElement('div');
    box.className = 'time-pick';
    const hour = document.createElement('select');
    const minute = document.createElement('select');
    hour.setAttribute('aria-label', `${name} 시`);
    minute.setAttribute('aria-label', `${name} 분`);
    box.append(hour, minute);
    input.after(box);
    input.classList.add('replaced');
    const changed = () => {
      input.value = `${pad2(hour.value)}:${pad2(minute.value)}`;
      input.dispatchEvent(new Event('change'));
    };
    hour.addEventListener('change', changed);
    minute.addEventListener('change', changed);
    timeSelects.push({ input, box, hour, minute });
  }
}

/** 시/분 목록을 시간 칸의 값에 맞춘다. 분은 5분 단위, 기존 값이 어중간하면(10:07) 그 값도 넣는다. */
function syncTimeSelects(hidden) {
  for (const { input, box, hour, minute } of timeSelects) {
    box.hidden = hidden;
    if (!input.value) continue;
    const [h, m] = input.value.split(':').map(Number);
    const minutes = [...new Set([...Array(12).keys()].map((i) => i * 5).concat(m))].sort((a, b) => a - b);
    fillSelect(hour, [...Array(24).keys()], (v) => `${pad2(v)}시`, h);
    fillSelect(minute, minutes, (v) => `${pad2(v)}분`, m);
  }
}

/** 음력 입력칸을 양력 날짜 [date] 에 맞춘다 */
function setLunarInputs(date) {
  const l = lunarOf(date);
  if (!l) return;
  const y = lunarYearOf(date);
  const thisYear = new Date().getFullYear();
  const years = [];
  for (let i = Math.min(y, thisYear) - 10; i <= Math.max(y, thisYear) + 10; i++) years.push(i);
  fillSelect(ed.ly(), years, (v) => `${v}년`, y);
  fillSelect(ed.lm(), [...Array(12).keys()].map((i) => i + 1), (v) => `${v}월`, l.month);
  fillSelect(ed.ld(), [...Array(30).keys()].map((i) => i + 1), (v) => `${v}일`, l.day);
  ed.lleap().checked = l.leap;
}

function setRepeat(value) {
  cal.repeat = value;
  for (const b of document.querySelectorAll('#ev-repeat button')) b.classList.toggle('selected', b.dataset.repeat === value);
  updateEditor();
}

function openEditor(event) {
  cal.editing = event;
  $('#ev-heading').textContent = event ? '일정 수정' : '새 일정';
  ed.title().value = event?.title || '';
  ed.note().value = event?.note || '';
  ed.allDay().checked = !!event?.all_day;
  ed.lunar().checked = false; // 날짜를 먼저 채우고 아래에서 켠다
  if (event) {
    if (event.all_day) {
      const [sd, edStr] = occDates(new Date(event.starts_at), new Date(event.ends_at), true);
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
  setLunarInputs(parseYmd(ed.sd().value));
  ed.lunar().checked = !!event?.lunar && !!lunarFmt;
  $('#ev-lunar-row').hidden = !lunarFmt;
  lastStart = editorStart();
  $('#ev-delete').hidden = !event;
  setRepeat(event?.repeat || 'none');
  $('#event-editor').hidden = false;
  if (!event) ed.title().focus();
}

function closeEditor() {
  $('#event-editor').hidden = true;
  cal.editing = null;
}

function onLunarToggle() {
  if (ed.lunar().checked) {
    setLunarInputs(parseYmd(ed.sd().value));
  } else {
    // 끌 때: 음력으로 고른 날짜를 양력 칸에 옮겨 둔다
    const d = editorLunarSolar();
    if (d) { ed.sd().value = ymd(d); ed.edate().value = ymd(d); }
  }
  lastStart = editorStart();
  updateEditor();
}

/** 입력이 바뀔 때마다: 보이는 칸 정리, 저장 버튼 활성/오류 표시, 반복 미리보기 */
function updateEditor() {
  const allDay = ed.allDay().checked;
  const lunar = ed.lunar().checked;
  ed.st().hidden = allDay;
  ed.et().hidden = allDay;
  syncTimeSelects(allDay);
  ed.sd().hidden = lunar;
  ed.edate().hidden = lunar;
  for (const row of document.querySelectorAll('#event-editor .when')) row.hidden = lunar && allDay;
  $('#ev-lunar-box').hidden = !lunar;

  const solar = lunar ? editorLunarSolar() : null;
  const solarEl = $('#ev-lunar-solar');
  solarEl.classList.toggle('error', lunar && !solar);
  solarEl.textContent = !lunar ? '' : solar
    ? `양력 ${solar.getFullYear()}. ${solar.getMonth() + 1}. ${solar.getDate()}. (${WEEKDAYS[solar.getDay()]})`
    : `그 해에는 윤${ed.lm().value}월이 없습니다.`;

  const start = editorStart();
  const end = editorEnd();
  const invalidDate = isNaN(start) || isNaN(end);
  const badRange = !invalidDate && !(start <= end);
  const err = $('#ev-error');
  err.hidden = !badRange;
  err.textContent = badRange ? '종료가 시작보다 빠릅니다.' : '';
  $('#ev-save').disabled = invalidDate || badRange || !ed.title().value.trim();

  const preview = $('#ev-repeat-preview');
  const label = cal.repeat !== 'none' && !invalidDate
    ? repeatLabel({ starts_at: start.toISOString(), repeat: cal.repeat, lunar })
    : null;
  preview.textContent = label ? `↻ ${label}` : '';
}

/** 시작을 옮기면 일정 길이를 유지한 채 종료도 같이 옮긴다 */
function onStartChanged() {
  const newStart = editorStart();
  if (lastStart && !isNaN(newStart) && !isNaN(lastStart)) {
    const length = Math.max(0, editorEnd() - lastStart);
    const newEnd = new Date(newStart.getTime() + (isNaN(length) ? 3600_000 : length));
    if (!ed.lunar().checked) ed.edate().value = ymd(newEnd);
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
  if (!title || isNaN(start) || isNaN(end) || !(start <= end)) { updateEditor(); return; }
  const row = {
    family_id: state.family.id, title, note,
    starts_at: start.toISOString(), ends_at: end.toISOString(), all_day: allDay,
    repeat: cal.repeat, lunar: ed.lunar().checked,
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
  const what = e.repeat && e.repeat !== 'none' ? `'${e.title}' 반복 일정 전체를` : `'${e.title}' 일정을`;
  if (!confirm(`${what} 삭제할까요?\n가족 모두의 달력에서 지워집니다.`)) return;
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
  const years = [];
  for (let i = Math.min(y, thisYear) - 10; i <= Math.max(y, thisYear) + 10; i++) years.push(i);
  fillSelect($('#cal-year'), years, (v) => `${v}년`, y);
  fillSelect($('#cal-month'), [...Array(12).keys()].map((i) => i + 1), (v) => `${v}월`, cal.month.getMonth() + 1);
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
$('#ev-lunar').addEventListener('change', onLunarToggle);
// 음력 날짜를 바꾸면 시간은 그대로, 날짜만 바뀐다 (음력 일정은 하루짜리)
for (const id of ['#ev-ly', '#ev-lm', '#ev-ld', '#ev-lleap']) {
  $(id).addEventListener('change', () => { lastStart = editorStart(); updateEditor(); });
}
$('#ev-start-date').addEventListener('change', onStartChanged);
$('#ev-start-time').addEventListener('change', onStartChanged);
$('#ev-end-date').addEventListener('change', updateEditor);
$('#ev-end-time').addEventListener('change', updateEditor);
for (const b of document.querySelectorAll('#ev-repeat button')) {
  b.addEventListener('click', () => setRepeat(b.dataset.repeat));
}

// 화면에 다시 돌아오면 최신 일정으로
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && cal.open) loadEvents();
});
