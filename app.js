// 가족 위치 웹 (보기 전용). 데이터 접근 제한은 Supabase RLS 정책이 담당한다.
'use strict';

const cfg = window.FAMILY_LOCATION_CONFIG;
const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
  auth: { flowType: 'pkce', persistSession: true, detectSessionInUrl: true },
});

const $ = (sel) => document.querySelector(sel);
const HISTORY_LIMIT = 50000; // 7일치를 넉넉히 담을 수 있게
const HISTORY_PAGE = 1000;   // 서버가 한 번에 주는 최대 건수

const state = {
  me: null,            // auth user
  family: null,        // 보고 있는 가족 그룹
  families: [],        // 내가 속한 모든 그룹
  outsiders: new Set(),// 다른 그룹에서만 같이 있는 사람 (실시간 위치 무시)
  profiles: new Map(), // id -> profile
  locations: new Map(),// user_id -> location
  avatarUrls: new Map(), // avatar_path -> signed url
  markers: new Map(),  // user_id -> { handle, el } (maps.js 의 지도 아이콘)
  history: null,       // { member, hours, points }
  historyLayers: [],   // remove() 로 지울 수 있는 지도 객체들
  channel: null,
  centered: false,
};

// ───────────── 지도 ─────────────

// 지도 종류(카카오맵/세계 지도) 전환은 maps.js 가 맡는다. 줌은 일반 지도 기준(16 ≈ 동네).
const MEMBER_ZOOM = 16;

/** 그 위치로 이동. 한국 안이면 카카오맵, 밖이면 세계 지도로 바꾼다. */
function focusOn(lat, lng, zoom = MEMBER_ZOOM) {
  maps.setMode(inKorea(lat, lng) ? 'kakao' : 'world', false);
  maps.withMap((m) => m.center(lat, lng, zoom));
}

/** [[lat, lng], ...] 가 모두 화면에 들어오게. 한국 밖 지점이 있으면 세계 지도. */
function fitPoints(pts) {
  if (!pts.length) return;
  if (pts.length === 1) { focusOn(pts[0][0], pts[0][1]); return; }
  maps.setMode(pts.every(([lat, lng]) => inKorea(lat, lng)) ? 'kakao' : 'world', false);
  maps.withMap((m) => m.fit(pts));
}

/** 두 지점 사이 거리 (m) */
function distanceMeters([lat1, lng1], [lat2, lng2]) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ───────────── 공통 ─────────────

/** 앱(Kotlin String.hashCode)과 같은 색이 나오도록 Java hashCode 를 그대로 계산 */
function memberHue(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (Math.imul(31, h) + id.charCodeAt(i)) | 0;
  return (h & 0x7fffffff) % 360;
}
const memberColor = (id) => `hsl(${memberHue(id)}, 52%, 58%)`;

/** 지도 선 색 (#rrggbb) */
function memberHex(id) {
  const h = memberHue(id) / 360;
  const sat = 0.52;
  const l = 0.58;
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const c = l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

function avatarEl(profile, size) {
  const el = document.createElement('span');
  el.className = 'avatar';
  el.style.width = el.style.height = `${size}px`;
  el.style.background = memberColor(profile.id);
  const url = profile.avatar_path && state.avatarUrls.get(profile.avatar_path);
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = profile.display_name;
    el.appendChild(img);
  } else if (profile.avatar_emoji) {
    el.textContent = profile.avatar_emoji;
    el.style.fontSize = `${Math.round(size * 0.55)}px`;
  } else {
    el.textContent = (profile.display_name || '?').slice(0, 1);
    el.style.fontSize = `${Math.round(size * 0.42)}px`;
  }
  return el;
}

function timeAgo(iso) {
  if (!iso) return '위치 없음';
  const min = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return '방금 전';
  if (min < 60) return `${min}분 전`;
  if (min < 1440) return `${Math.floor(min / 60)}시간 전`;
  return `${Math.floor(min / 1440)}일 전`;
}

const timeFmt = new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const formatTime = (iso) => timeFmt.format(new Date(iso));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
}

function show(id) {
  for (const s of ['#signin', '#nofamily']) $(s).hidden = s !== id;
  const ready = id === null;
  $('#topbar').hidden = !ready;
  $('#map-toggle').hidden = !ready;
  $('#panel').hidden = !ready;
}

// ───────────── 데이터 ─────────────

async function must(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

async function loadFamily() {
  state.families = await must(sb.from('families').select('*').order('created_at'));
  const saved = localStorage.getItem('familyId');
  state.family = state.families.find((f) => f.id === (state.family?.id || saved)) || state.families[0] || null;
  if (!state.family) return;

  const members = await must(sb.from('family_members').select('user_id').eq('family_id', state.family.id));
  const ids = members.map((m) => m.user_id);
  const [profiles, locations] = await Promise.all([
    must(sb.from('profiles').select('*').in('id', ids)),
    must(sb.from('locations').select('*').in('user_id', ids)),
  ]);
  state.profiles = new Map(profiles.map((p) => [p.id, p]));
  state.locations = new Map(locations.map((l) => [l.user_id, l]));
  await loadAvatarUrls();
}

async function loadAvatarUrls() {
  const paths = [...state.profiles.values()].map((p) => p.avatar_path).filter((p) => p && !state.avatarUrls.has(p));
  if (!paths.length) return;
  const { data, error } = await sb.storage.from('avatars').createSignedUrls(paths, 60 * 60 * 12);
  if (error) { console.warn('avatar urls', error); return; }
  for (const d of data) if (d.signedUrl) state.avatarUrls.set(d.path, d.signedUrl);
}

function subscribeRealtime() {
  if (state.channel) sb.removeChannel(state.channel);
  state.channel = sb.channel('web-locations')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'locations' }, async (payload) => {
      const loc = payload.new;
      if (!loc || !loc.user_id) return;
      if (state.outsiders.has(loc.user_id)) return; // 다른 그룹에서만 같이 있는 사람
      if (!state.profiles.has(loc.user_id)) {
        await loadFamily(); // 새로 들어온 가족일 수 있으니 한 번 확인
        if (!state.profiles.has(loc.user_id)) { state.outsiders.add(loc.user_id); return; }
      } else {
        state.locations.set(loc.user_id, loc);
      }
      render();
    })
    .subscribe();
}

// ───────────── 화면 ─────────────

function sortedMembers() {
  const meId = state.me?.id;
  return [...state.profiles.values()].sort((a, b) =>
    (b.id === meId) - (a.id === meId) || a.display_name.localeCompare(b.display_name, 'ko'));
}

function render() {
  $('#family-name').textContent = state.family.name;
  // 그룹이 둘 이상이면 이름 대신 고르는 칸
  const sel = $('#family-select');
  const multi = state.families.length > 1;
  sel.hidden = !multi;
  $('#family-name').hidden = multi;
  if (multi) {
    sel.replaceChildren(...state.families.map((f) => new Option(f.name, f.id)));
    sel.value = state.family.id;
  }
  const me = state.profiles.get(state.me.id);
  $('#me-name').textContent = me ? `${me.display_name}님` : '';
  renderMembers();
  weather.refresh([...state.locations.values()], renderMembers); // 오래된 것만 받아오고, 받으면 목록만 다시 그린다
  if (!state.history) renderMarkers();
}

// 가족 목록 접기: 처음엔 휴대폰(좁은 화면)이면 접고 PC 면 펼친다. 바꾸면 기억한다.
let membersCollapsed = localStorage.getItem('membersCollapsed') != null
  ? localStorage.getItem('membersCollapsed') === '1'
  : !window.matchMedia('(min-width: 800px)').matches;

$('#members-toggle').addEventListener('click', () => {
  membersCollapsed = !membersCollapsed;
  localStorage.setItem('membersCollapsed', membersCollapsed ? '1' : '0');
  renderMembers();
});

/** 접힌 목록: 아이콘 + 이름 + 날씨 + (1시간 안의) 배터리 */
function renderMemberStrip() {
  const strip = $('#members-strip');
  strip.replaceChildren();
  for (const p of sortedMembers()) {
    const loc = state.locations.get(p.id);
    const chip = document.createElement('div');
    chip.className = 'chip';
    chip.appendChild(avatarEl(p, 32));
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = p.display_name;
    chip.appendChild(name);
    const wx = loc ? weather.short(loc.latitude, loc.longitude) : '';
    if (wx) {
      const w = document.createElement('span');
      w.textContent = wx;
      chip.appendChild(w);
    }
    // 시각이 안 보이므로 오래된 잔량은 지금 값으로 오해하지 않게 숨긴다 (앱과 같은 기준)
    const fresh = loc?.updated_at && Date.now() - new Date(loc.updated_at).getTime() < 3600_000;
    if (fresh && loc.battery != null) {
      const bat = document.createElement('span');
      bat.className = loc.battery <= 20 && !loc.charging ? 'battery low' : 'battery';
      bat.textContent = `${loc.charging ? '⚡' : '🔋'} ${loc.battery}%`;
      chip.appendChild(bat);
    }
    if (loc) chip.addEventListener('click', () => focusOn(loc.latitude, loc.longitude));
    strip.appendChild(chip);
  }
}

function renderMembers() {
  $('#members-toggle').textContent = membersCollapsed ? '▲ 목록' : '▼ 접기';
  $('#members-strip').hidden = !membersCollapsed;
  $('#members-title').hidden = membersCollapsed;
  $('#members').hidden = membersCollapsed;
  $('#members-credit').hidden = membersCollapsed;
  if (membersCollapsed) {
    $('#members').replaceChildren();
    renderMemberStrip();
    return;
  }
  const ul = $('#members');
  ul.replaceChildren();
  for (const p of sortedMembers()) {
    const loc = state.locations.get(p.id);
    const li = document.createElement('li');
    li.appendChild(avatarEl(p, 36));

    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = p.id === state.me.id ? `${p.display_name} (나)` : p.display_name;
    const when = document.createElement('div');
    when.className = 'muted';
    when.textContent = timeAgo(loc?.updated_at);
    // 배터리: 충전 중이면 ⚡, 20% 이하면 빨간색 (앱과 같은 기준). 예전 버전 앱이면 값이 없다.
    if (loc?.battery != null) {
      const bat = document.createElement('span');
      bat.className = loc.battery <= 20 && !loc.charging ? 'battery low' : 'battery';
      bat.textContent = `${loc.charging ? '⚡' : '🔋'} ${loc.battery}%`;
      when.append(bat);
    }
    info.append(name, when);
    const wx = loc ? weather.text(loc.latitude, loc.longitude) : '';
    if (wx) {
      const w = document.createElement('div');
      w.className = 'muted';
      w.textContent = wx;
      info.append(w);
    }
    li.appendChild(info);

    const btn = document.createElement('button');
    btn.textContent = '기록';
    btn.addEventListener('click', (e) => { e.stopPropagation(); openHistory(p, 6); });
    li.appendChild(btn);

    li.addEventListener('click', () => { if (loc) focusOn(loc.latitude, loc.longitude); });
    ul.appendChild(li);
  }
}

const ICON = 56;

/** 지도 위 아이콘: 동그란 아바타. 가운데가 위치. */
function markerEl(profile, title, onClick) {
  const el = document.createElement('div');
  el.className = 'member-marker';
  el.style.width = el.style.height = `${ICON}px`;
  el.title = title;
  el.appendChild(avatarEl(profile, ICON));
  if (onClick) el.addEventListener('click', onClick);
  return el;
}

// 현재 줌에서 아이콘 크기보다 가까운 마커끼리 묶어 원 모양으로 조금씩 벌린다 (앱과 같은 방식).
// 아이콘 크기의 12~18%만 비켜서 거의 겹치되 가장자리가 살짝 보이게 한다.
function spreadOffsets(m) {
  const ids = [...state.markers.keys()].sort();
  const pts = ids.map((id) => {
    const l = state.locations.get(id);
    return m.point(l.latitude, l.longitude);
  });
  const parent = ids.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i]; return i; };
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < ICON) parent[find(i)] = find(j);
    }
  }
  const groups = new Map();
  ids.forEach((_, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });
  const result = new Map();
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const radius = ICON * Math.min(0.18, 0.08 + 0.02 * g.length);
    g.forEach((idx, k) => {
      const a = -Math.PI / 2 + (2 * Math.PI * k) / g.length;
      result.set(ids[idx], [radius * Math.cos(a), radius * Math.sin(a)]);
    });
  }
  return result;
}

function applySpread() {
  const m0 = maps.active();
  if (!m0 || state.history) return;
  const spread = spreadOffsets(m0);
  for (const [id, m] of state.markers) {
    const [dx, dy] = spread.get(id) || [0, 0];
    m.el.style.transform = `translate(${dx}px, ${dy}px)`;
  }
}

function renderMarkers() {
  const map = maps.active();
  if (!map) return;
  const seen = new Set();
  for (const p of state.profiles.values()) {
    const loc = state.locations.get(p.id);
    if (!loc) continue;
    seen.add(p.id);
    const el = markerEl(p, `${p.display_name} · ${timeAgo(loc.updated_at)}`, () => focusOn(loc.latitude, loc.longitude));
    let m = state.markers.get(p.id);
    if (!m) {
      state.markers.set(p.id, { handle: map.marker(loc.latitude, loc.longitude, el), el });
    } else {
      m.handle.setPos(loc.latitude, loc.longitude);
      m.handle.setEl(el);
      m.el = el;
    }
  }
  for (const [id, m] of state.markers) {
    if (!seen.has(id)) { m.handle.remove(); state.markers.delete(id); }
  }
  if (!state.centered && seen.size) {
    // 처음 한 번: 내 위치(없으면 가족 모두)가 보이게
    state.centered = true;
    const mine = state.locations.get(state.me?.id);
    if (mine) focusOn(mine.latitude, mine.longitude, 15);
    else fitPoints([...seen].map((id) => { const l = state.locations.get(id); return [l.latitude, l.longitude]; }));
  }
  applySpread();
}

function setMarkersVisible(visible) {
  for (const m of state.markers.values()) m.handle.show(visible);
}

/** 지도 종류를 바꿀 때: 이전 지도의 아이콘/선을 지우고 새 지도에 다시 그린다 */
maps.hooks.beforeSwitch = () => {
  for (const m of state.markers.values()) m.handle.remove();
  state.markers.clear();
  clearHistoryLayers();
};
maps.hooks.afterSwitch = () => {
  if (!state.family) return;
  if (state.history?.points) renderHistory(false);
  else render();
};
maps.hooks.onZoom = () => applySpread();

// ───────────── 이동 기록 ─────────────

async function openHistory(profile, hours) {
  state.history = { member: profile, hours, points: null };
  $('#members-view').hidden = true;
  $('#history-view').hidden = false;
  const av = $('#history-avatar');
  av.replaceChildren(avatarEl(profile, 28));
  $('#history-title').textContent = `${profile.display_name}의 이동 기록`;
  for (const b of document.querySelectorAll('.ranges button')) {
    b.classList.toggle('selected', Number(b.dataset.hours) === hours);
  }
  $('#history-body').textContent = '불러오는 중…';
  setMarkersVisible(false);
  clearHistoryLayers();

  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const request = state.history;
  try {
    // 서버는 한 번에 최대 1000건만 주므로 나눠 받는다
    const points = [];
    while (points.length < HISTORY_LIMIT) {
      const page = await must(sb.from('location_history')
        .select('latitude, longitude, accuracy, recorded_at')
        .eq('user_id', profile.id)
        .gte('recorded_at', since)
        .order('recorded_at')
        .range(points.length, points.length + HISTORY_PAGE - 1));
      points.push(...page);
      if (page.length < HISTORY_PAGE) break;
    }
    if (state.history !== request) return; // 그 사이 다른 기록을 열었음
    request.points = points;
    renderHistory();
  } catch (e) {
    console.error(e);
    toast('이동 기록을 불러오지 못했습니다.');
    closeHistory();
  }
}

function clearHistoryLayers() {
  for (const l of state.historyLayers) l.remove();
  state.historyLayers = [];
}

/** fit: 경로가 화면에 들어오게 카메라도 옮길지 (지도 종류만 바꿀 때는 그대로 둔다) */
function renderHistory(fit = true) {
  const { member, points } = state.history;
  const body = $('#history-body');
  body.replaceChildren();
  clearHistoryLayers();
  if (!points.length) {
    body.textContent = '이 기간에는 기록이 없습니다.';
    return;
  }
  const latlngs = points.map((p) => [p.latitude, p.longitude]);
  if (fit) {
    const before = maps.mode;
    fitPoints(latlngs); // 한국 밖 기록이 있으면 여기서 세계 지도로 바뀐다
    if (maps.mode !== before) return; // 바뀐 지도에 afterSwitch 가 이미 다시 그렸다
  }
  const map = maps.active();
  if (map && latlngs.length > 1) state.historyLayers.push(map.line(latlngs, memberHex(member.id)));
  const last = latlngs[latlngs.length - 1];
  const marker = map ? map.marker(last[0], last[1], markerEl(member, member.display_name)) : null;
  if (marker) state.historyLayers.push(marker);

  const time = document.createElement('div');
  time.className = 'time';
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = 0;
  slider.max = points.length - 1;
  slider.value = points.length - 1;
  const summary = document.createElement('div');
  summary.className = 'muted';
  summary.textContent = `기록 ${points.length}개 · 이동 거리 약 ${(totalDistance(latlngs) / 1000).toFixed(1)} km`;

  const update = () => {
    const p = points[Number(slider.value)];
    time.textContent = formatTime(p.recorded_at);
    if (marker) marker.setPos(p.latitude, p.longitude);
  };
  slider.addEventListener('input', update);
  update();
  body.append(time);
  if (points.length > 1) body.append(slider);
  body.append(summary);
}

function totalDistance(latlngs) {
  let d = 0;
  for (let i = 1; i < latlngs.length; i++) d += distanceMeters(latlngs[i - 1], latlngs[i]);
  return d;
}

function closeHistory() {
  state.history = null;
  clearHistoryLayers();
  $('#history-view').hidden = true;
  $('#members-view').hidden = false;
  setMarkersVisible(true);
  render();
}

// ───────────── 시작 ─────────────

$('#signin-btn').addEventListener('click', async () => {
  const redirectTo = location.origin + location.pathname;
  const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo } });
  if (error) toast(`로그인 실패: ${error.message}`);
});

for (const b of document.querySelectorAll('.signout-btn')) {
  b.addEventListener('click', async () => {
    await sb.auth.signOut();
    location.replace(location.origin + location.pathname);
  });
}

$('#history-close').addEventListener('click', closeHistory);

// 가족 그룹 바꾸기: 구성원/위치/일정이 그 그룹 것으로 바뀐다
$('#family-select').addEventListener('change', async (e) => {
  const next = state.families.find((f) => f.id === e.target.value);
  if (!next || next.id === state.family.id) return;
  localStorage.setItem('familyId', next.id);
  if (state.history) closeHistory();
  state.family = next;
  state.outsiders.clear();
  state.centered = false; // 새 그룹 사람들 위치로 다시 맞춤
  try {
    await loadFamily();
    render();
  } catch (err) {
    console.error(err);
    toast('가족 그룹을 불러오지 못했습니다.');
  }
});
// 지금 보는 곳을 유지한 채 카카오맵 ↔ 세계 지도
$('#map-toggle').addEventListener('click', () => maps.setMode(maps.mode === 'kakao' ? 'world' : 'kakao', true));
for (const b of document.querySelectorAll('.ranges button')) {
  b.addEventListener('click', () => state.history && openHistory(state.history.member, Number(b.dataset.hours)));
}

// ───────────── 아이폰: 웹에서 위치 보내기 + 단축어 열쇠 ─────────────
// 안드로이드는 앱이, PC 는 위치가 부정확해서(인터넷 주소로 짐작) 아이폰·아이패드에서만 보인다.
// 다른 기기에서 켜면 휴대폰 앱이 보낸 정확한 위치를 덮어쓰게 된다.

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const webShare = { watch: null, last: null, lastAt: 0 };

function webShareOn() { return isIOS && localStorage.getItem('webShare') === '1'; }

/** 앱과 같은 기준: 15초 이상 지났거나 25m 이상 움직였을 때만 올린다 */
async function onWebPosition(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  const now = Date.now();
  const prev = webShare.last;
  if (prev && now - webShare.lastAt < 15000 && distanceMeters(prev, [latitude, longitude]) < 25) return;
  webShare.last = [latitude, longitude];
  webShare.lastAt = now;
  const { error } = await sb.from('locations').upsert({
    user_id: state.me.id, latitude, longitude, accuracy,
    battery: null, charging: null, // 웹은 배터리를 모른다 (예전 휴대폰 값이 남지 않게 비움)
  });
  $('#web-share-status').textContent = error
    ? `보내지 못했습니다: ${error.message}`
    : `마지막으로 보낸 시각: ${new Date().toLocaleTimeString('ko-KR')}`;
  if (error) webShare.last = null; // 다음 위치에서 바로 재시도
}

function updateWebShare() {
  const want = webShareOn() && !!state.me && document.visibilityState === 'visible';
  if (want && webShare.watch == null && navigator.geolocation) {
    webShare.watch = navigator.geolocation.watchPosition(onWebPosition, (err) => {
      $('#web-share-status').textContent = err.code === 1
        ? '위치 권한이 거부되었습니다. 설정 → 개인정보 보호 → 위치 서비스 → Safari 에서 허용해 주세요.'
        : '위치를 가져오지 못했습니다.';
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
  } else if (!want && webShare.watch != null) {
    navigator.geolocation.clearWatch(webShare.watch);
    webShare.watch = null;
  }
}

async function refreshShortcutStatus() {
  const { data, error } = await sb.rpc('my_shortcut_key_status');
  if (error) {
    $('#sc-status').textContent = /my_shortcut_key_status/.test(error.message)
      ? '서버 설정(SQL)이 아직 적용되지 않았습니다.' : `상태를 불러오지 못했습니다: ${error.message}`;
    return;
  }
  const connected = !!data;
  $('#sc-create').textContent = connected ? '열쇠 새로 만들기' : '열쇠 만들기';
  $('#sc-delete').hidden = !connected;
  $('#sc-status').textContent = !connected ? '아직 연결하지 않았습니다.'
    : data.last_used ? `연결됨 · 마지막으로 받은 위치: ${timeAgo(data.last_used)}`
      : '열쇠를 만들었습니다. 아직 단축어에서 받은 위치는 없습니다.';
}

function clearShortcutValues() {
  $('#sc-values').hidden = true;
  for (const id of ['sc-url', 'sc-apikey', 'sc-key']) $(`#${id}`).textContent = '';
}

$('#iphone-open').addEventListener('click', () => {
  $('#iphone').hidden = false;
  $('#web-share').checked = webShareOn();
  clearShortcutValues();
  refreshShortcutStatus();
});
$('#iphone-close').addEventListener('click', () => {
  $('#iphone').hidden = true;
  clearShortcutValues();
});
$('#web-share').addEventListener('change', (e) => {
  localStorage.setItem('webShare', e.target.checked ? '1' : '0');
  if (!e.target.checked) $('#web-share-status').textContent = '';
  updateWebShare();
});
$('#sc-create').addEventListener('click', async () => {
  if (!$('#sc-delete').hidden
    && !confirm('새 열쇠를 만들면 예전 열쇠로 설정한 단축어는 더 이상 동작하지 않습니다. 계속할까요?')) return;
  const { data, error } = await sb.rpc('create_shortcut_key');
  if (error) { toast(`열쇠를 만들지 못했습니다: ${error.message}`); return; }
  $('#sc-url').textContent = `${cfg.supabaseUrl}/rest/v1/rpc/report_location`;
  $('#sc-apikey').textContent = cfg.supabaseKey;
  $('#sc-key').textContent = data;
  $('#sc-values').hidden = false;
  refreshShortcutStatus();
});
$('#sc-delete').addEventListener('click', async () => {
  if (!confirm('연결을 끊으면 단축어가 더 이상 위치를 보내지 못합니다. 끊을까요?')) return;
  const { error } = await sb.rpc('delete_shortcut_key');
  if (error) { toast(`연결을 끊지 못했습니다: ${error.message}`); return; }
  clearShortcutValues();
  refreshShortcutStatus();
});
for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($(`#${b.dataset.copy}`).textContent);
      toast('복사했습니다.');
    } catch {
      toast('복사하지 못했습니다. 길게 눌러 직접 복사해 주세요.');
    }
  });
}

async function start(session) {
  if (!session) { show('#signin'); return; }
  if (state.me?.id === session.user.id && state.family) return; // 토큰 갱신
  state.me = session.user;
  try {
    await loadFamily();
  } catch (e) {
    console.error(e);
    toast('가족 정보를 불러오지 못했습니다. 새로고침해 보세요.');
    return;
  }
  if (!state.family) { show('#nofamily'); return; }
  show(null);
  $('#iphone-open').hidden = !isIOS;
  render();
  subscribeRealtime();
  updateWebShare();
}

sb.auth.onAuthStateChange((_event, session) => {
  // 콜백 안에서 Supabase 를 바로 호출하면 교착될 수 있어 다음 틱으로 미룬다.
  setTimeout(() => start(session), 0);
});

// 화면에 다시 돌아오면 최신 정보로 갱신, "n분 전" 표시는 30초마다 갱신
document.addEventListener('visibilitychange', async () => {
  updateWebShare(); // 화면을 떠나면 멈추고 돌아오면 다시
  if (document.visibilityState !== 'visible' || !state.family) return;
  try { await loadFamily(); render(); } catch (e) { console.warn(e); }
});
setInterval(() => { if (state.family && !state.history) render(); }, 30000);
