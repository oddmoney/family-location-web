// 가족 위치 웹 (보기 전용). 데이터 접근 제한은 Supabase RLS 정책이 담당한다.
'use strict';

const cfg = window.FAMILY_LOCATION_CONFIG;
const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
  auth: { flowType: 'pkce', persistSession: true, detectSessionInUrl: true },
});

const $ = (sel) => document.querySelector(sel);
const HISTORY_LIMIT = 5000;

const state = {
  me: null,            // auth user
  family: null,
  profiles: new Map(), // id -> profile
  locations: new Map(),// user_id -> location
  avatarUrls: new Map(), // avatar_path -> signed url
  markers: new Map(),  // user_id -> { overlay, el } (카카오맵 CustomOverlay)
  history: null,       // { member, hours, points }
  historyLayers: [],   // setMap(null) 로 지울 수 있는 지도 객체들
  channel: null,
  centered: false,
};

// ───────────── 지도 ─────────────

// 카카오맵. 레벨은 작을수록 확대 (1 = 가장 가까이).
const MEMBER_LEVEL = 3;
let map = null;

const ll = (lat, lng) => new kakao.maps.LatLng(lat, lng);

// SDK 는 키를 주소에 넣어 불러와야 해서, config.js 의 키로 스크립트를 붙인다.
(function loadKakaoMap() {
  const s = document.createElement('script');
  s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(cfg.kakaoJsKey || '')}&autoload=false`;
  s.onload = () => kakao.maps.load(() => {
    map = new kakao.maps.Map($('#map'), { center: ll(37.5665, 126.978), level: 8 });
    map.addControl(new kakao.maps.ZoomControl(), kakao.maps.ControlPosition.RIGHT);
    kakao.maps.event.addListener(map, 'zoom_changed', applySpread);
    if (state.family) render();
  });
  s.onerror = () => toast('카카오 지도를 불러오지 못했습니다. 잠시 후 새로고침해 보세요.');
  document.head.appendChild(s);
})();

function focusOn(lat, lng, level = MEMBER_LEVEL) {
  if (!map) return;
  map.setLevel(level);
  map.panTo(ll(lat, lng));
}

/** [[lat, lng], ...] 가 모두 화면에 들어오게 */
function fitPoints(pts) {
  if (!map || !pts.length) return;
  if (pts.length === 1) { focusOn(pts[0][0], pts[0][1]); return; }
  const b = new kakao.maps.LatLngBounds();
  for (const [lat, lng] of pts) b.extend(ll(lat, lng));
  map.setBounds(b, 60, 60, 60, 60);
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

/** 지도 선 색 (카카오맵은 #rrggbb 를 쓴다) */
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
  $('#panel').hidden = !ready;
}

// ───────────── 데이터 ─────────────

async function must(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

async function loadFamily() {
  const families = await must(sb.from('families').select('*').order('created_at').limit(1));
  state.family = families[0] || null;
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
      if (!state.profiles.has(loc.user_id)) {  // 새 가족이 들어옴
        await loadFamily();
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
  const me = state.profiles.get(state.me.id);
  $('#me-name').textContent = me ? `${me.display_name}님` : '';
  renderMembers();
  if (!state.history) renderMarkers();
}

function renderMembers() {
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
    info.append(name, when);
    li.appendChild(info);

    const btn = document.createElement('button');
    btn.textContent = '기록';
    btn.addEventListener('click', (e) => { e.stopPropagation(); openHistory(p, 24); });
    li.appendChild(btn);

    li.addEventListener('click', () => { if (loc) focusOn(loc.latitude, loc.longitude); });
    ul.appendChild(li);
  }
}

const ICON = 56;

/** 지도 위 아이콘: 동그란 아바타 + 아래 이름. 아바타 가운데가 위치. */
function markerEl(profile, caption, onClick) {
  const el = document.createElement('div');
  el.className = 'member-marker';
  el.style.width = el.style.height = `${ICON}px`;
  el.appendChild(avatarEl(profile, ICON));
  const name = document.createElement('div');
  name.className = 'marker-name';
  name.textContent = caption;
  el.appendChild(name);
  if (onClick) el.addEventListener('click', onClick);
  return el;
}

function newOverlay(lat, lng, el) {
  return new kakao.maps.CustomOverlay({ position: ll(lat, lng), content: el, xAnchor: 0.5, yAnchor: 0.5, clickable: true });
}

// 현재 줌에서 아이콘 크기보다 가까운 마커끼리 묶어 원 모양으로 조금씩 벌린다 (앱과 같은 방식).
// 아이콘은 여전히 겹치지만 모두의 얼굴이 보여 같은 곳에 있다는 걸 알 수 있다.
function spreadOffsets() {
  const proj = map.getProjection();
  const ids = [...state.markers.keys()].sort();
  const pts = ids.map((id) => {
    const l = state.locations.get(id);
    return proj.containerPointFromCoords(ll(l.latitude, l.longitude));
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
    const radius = (12 + 3 * g.length) * ICON / 44;
    g.forEach((idx, k) => {
      const a = -Math.PI / 2 + (2 * Math.PI * k) / g.length;
      result.set(ids[idx], [radius * Math.cos(a), radius * Math.sin(a)]);
    });
  }
  return result;
}

function applySpread() {
  if (!map) return;
  const spread = spreadOffsets();
  for (const [id, m] of state.markers) {
    const [dx, dy] = spread.get(id) || [0, 0];
    m.el.style.transform = `translate(${dx}px, ${dy}px)`;
  }
}

function renderMarkers() {
  if (!map) return;
  const seen = new Set();
  for (const p of state.profiles.values()) {
    const loc = state.locations.get(p.id);
    if (!loc) continue;
    seen.add(p.id);
    const el = markerEl(p, p.display_name, () => focusOn(loc.latitude, loc.longitude));
    el.title = `${p.display_name} · ${timeAgo(loc.updated_at)}`;
    let m = state.markers.get(p.id);
    if (!m) {
      m = { overlay: newOverlay(loc.latitude, loc.longitude, el), el };
      m.overlay.setMap(map);
      state.markers.set(p.id, m);
    } else {
      m.overlay.setPosition(ll(loc.latitude, loc.longitude));
      m.overlay.setContent(el);
      m.el = el;
    }
  }
  for (const [id, m] of state.markers) {
    if (!seen.has(id)) { m.overlay.setMap(null); state.markers.delete(id); }
  }
  if (!state.centered && seen.size) {
    const pts = [...seen].map((id) => { const l = state.locations.get(id); return [l.latitude, l.longitude]; });
    if (pts.length === 1) focusOn(pts[0][0], pts[0][1], 4); else fitPoints(pts);
    state.centered = true;
  }
  applySpread();
}

function setMarkersVisible(visible) {
  for (const m of state.markers.values()) m.overlay.setMap(visible ? map : null);
}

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
    const points = await must(sb.from('location_history')
      .select('latitude, longitude, accuracy, recorded_at')
      .eq('user_id', profile.id)
      .gte('recorded_at', since)
      .order('recorded_at')
      .limit(HISTORY_LIMIT));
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
  for (const l of state.historyLayers) l.setMap(null);
  state.historyLayers = [];
}

function renderHistory() {
  const { member, points } = state.history;
  const body = $('#history-body');
  body.replaceChildren();
  clearHistoryLayers();
  if (!points.length) {
    body.textContent = '이 기간에는 기록이 없습니다.';
    return;
  }
  const latlngs = points.map((p) => [p.latitude, p.longitude]);
  if (map && latlngs.length > 1) {
    const line = new kakao.maps.Polyline({
      path: latlngs.map(([lat, lng]) => ll(lat, lng)),
      strokeWeight: 5, strokeColor: memberHex(member.id), strokeOpacity: 0.85,
    });
    line.setMap(map);
    state.historyLayers.push(line);
  }
  fitPoints(latlngs);
  const last = latlngs[latlngs.length - 1];
  const markerElement = markerEl(member, member.display_name);
  const marker = map ? newOverlay(last[0], last[1], markerElement) : null;
  if (marker) { marker.setMap(map); state.historyLayers.push(marker); }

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
    if (marker) marker.setPosition(ll(p.latitude, p.longitude));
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
for (const b of document.querySelectorAll('.ranges button')) {
  b.addEventListener('click', () => state.history && openHistory(state.history.member, Number(b.dataset.hours)));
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
  render();
  subscribeRealtime();
}

sb.auth.onAuthStateChange((_event, session) => {
  // 콜백 안에서 Supabase 를 바로 호출하면 교착될 수 있어 다음 틱으로 미룬다.
  setTimeout(() => start(session), 0);
});

// 화면에 다시 돌아오면 최신 정보로 갱신, "n분 전" 표시는 30초마다 갱신
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !state.family) return;
  try { await loadFamily(); render(); } catch (e) { console.warn(e); }
});
setInterval(() => { if (state.family && !state.history) render(); }, 30000);
