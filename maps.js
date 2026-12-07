// 지도 두 가지를 같은 방식으로 다루기 위한 층.
// 한국 안은 카카오맵(최신 국내 지도), 한국 밖은 세계 지도(OpenStreetMap, Leaflet).
// 줌은 일반 지도 기준(클수록 확대, 16 ≈ 동네)으로 통일하고, 카카오맵 레벨로는 여기서 바꾼다.
'use strict';

/** 카카오맵이 지도를 보여주는 범위(대한민국). 대마도·규슈 쪽은 뺀다. 앱 isInKorea 와 같은 기준. */
const inKorea = (lat, lng) =>
  lat >= 33 && lat <= 38.7 && lng >= 124.5 && lng <= 132 && !(lat < 34.8 && lng > 128.9);

const kakaoLevel = (zoom) => Math.min(14, Math.max(1, Math.round(19 - zoom)));

class KakaoBackend {
  constructor(el, onZoom) {
    this.map = new kakao.maps.Map(el, { center: this.ll(37.5665, 126.978), level: 8 });
    this.map.addControl(new kakao.maps.ZoomControl(), kakao.maps.ControlPosition.RIGHT);
    kakao.maps.event.addListener(this.map, 'zoom_changed', onZoom);
  }
  ll(lat, lng) { return new kakao.maps.LatLng(lat, lng); }
  center(lat, lng, zoom) { this.map.setLevel(kakaoLevel(zoom)); this.map.setCenter(this.ll(lat, lng)); }
  fit(pts) {
    const b = new kakao.maps.LatLngBounds();
    for (const [lat, lng] of pts) b.extend(this.ll(lat, lng));
    this.map.setBounds(b, 60, 60, 60, 60);
  }
  view() { const c = this.map.getCenter(); return { lat: c.getLat(), lng: c.getLng(), zoom: 19 - this.map.getLevel() }; }
  point(lat, lng) { const p = this.map.getProjection().containerPointFromCoords(this.ll(lat, lng)); return { x: p.x, y: p.y }; }
  marker(lat, lng, el) {
    const o = new kakao.maps.CustomOverlay({ position: this.ll(lat, lng), content: el, xAnchor: 0.5, yAnchor: 0.5, clickable: true });
    o.setMap(this.map);
    return {
      setPos: (a, b) => o.setPosition(this.ll(a, b)),
      setEl: (e) => o.setContent(e),
      show: (v) => o.setMap(v ? this.map : null),
      remove: () => o.setMap(null),
    };
  }
  line(latlngs, color) {
    const l = new kakao.maps.Polyline({
      path: latlngs.map(([a, b]) => this.ll(a, b)), strokeWeight: 5, strokeColor: color, strokeOpacity: 0.85,
    });
    l.setMap(this.map);
    return { remove: () => l.setMap(null) };
  }
  relayout() { this.map.relayout(); }
}

class WorldBackend {
  constructor(el, onZoom) {
    this.map = L.map(el, { zoomControl: false }).setView([37.5665, 126.978], 11);
    L.control.zoom({ position: 'bottomright' }).addTo(this.map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(this.map);
    this.map.on('zoomend', onZoom);
  }
  center(lat, lng, zoom) { this.map.setView([lat, lng], zoom); }
  fit(pts) { this.map.fitBounds(pts, { padding: [60, 60] }); }
  view() { const c = this.map.getCenter(); return { lat: c.lat, lng: c.lng, zoom: this.map.getZoom() }; }
  point(lat, lng) { const p = this.map.latLngToContainerPoint([lat, lng]); return { x: p.x, y: p.y }; }
  marker(lat, lng, el) {
    const icon = (e) => {
      const size = parseFloat(e.style.width) || 56;
      return L.divIcon({ className: 'member-icon', html: e, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
    };
    const m = L.marker([lat, lng], { icon: icon(el) }).addTo(this.map);
    return {
      setPos: (a, b) => m.setLatLng([a, b]),
      setEl: (e) => m.setIcon(icon(e)),
      show: (v) => (v ? m.addTo(this.map) : m.remove()),
      remove: () => m.remove(),
    };
  }
  line(latlngs, color) {
    const l = L.polyline(latlngs, { color, weight: 5, opacity: 0.85 }).addTo(this.map);
    return { remove: () => l.remove() };
  }
  relayout() { this.map.invalidateSize(); }
}

/**
 * 지금 쓰는 지도를 관리한다.
 * - hooks.beforeSwitch(): 바꾸기 전, 이전 지도의 아이콘/선을 지운다
 * - hooks.afterSwitch(): 바꾼 뒤, 새 지도에 다시 그린다
 * - hooks.onZoom(): 확대/축소 후
 */
const maps = {
  mode: 'kakao',
  kakao: null,
  world: null,
  kakaoFailed: false,
  pending: null, // 지도가 준비되기 전에 들어온 카메라 요청
  hooks: { beforeSwitch() {}, afterSwitch() {}, onZoom() {} },

  active() { return this.mode === 'kakao' ? this.kakao : this.world; },

  /** 지도가 있으면 바로, 아직 없으면 준비되면 실행 */
  withMap(fn) {
    const m = this.active();
    if (m) fn(m); else this.pending = fn;
  },

  /** 'kakao' | 'world' 로 바꾼다. keepView 면 지금 보던 곳을 새 지도에서도 본다. */
  setMode(mode, keepView = true) {
    if (mode === 'kakao' && this.kakaoFailed) mode = 'world';
    if (mode === this.mode) return;
    const prev = this.active();
    const view = keepView && prev ? prev.view() : null;
    if (prev) this.hooks.beforeSwitch();
    this.mode = mode;
    document.getElementById('map-kakao').hidden = mode !== 'kakao';
    document.getElementById('map-world').hidden = mode !== 'world';
    if (mode === 'world' && !this.world) {
      this.world = new WorldBackend(document.getElementById('map-world'), () => this.hooks.onZoom());
    }
    const toggle = document.getElementById('map-toggle');
    if (toggle) toggle.textContent = mode === 'kakao' ? '세계 지도' : '국내 지도';
    const cur = this.active();
    if (!cur) return; // 카카오맵이 아직 로딩 중: 준비되면 ready() 에서 그린다
    cur.relayout();
    if (view) cur.center(view.lat, view.lng, view.zoom);
    this.ready();
  },

  /** 지금 지도가 막 쓸 수 있게 되었을 때 */
  ready() {
    const cur = this.active();
    if (!cur) return;
    if (this.pending) { const fn = this.pending; this.pending = null; fn(cur); }
    this.hooks.afterSwitch();
  },
};

// 카카오맵 SDK 는 키를 주소에 넣어 불러와야 해서 config.js 의 키로 스크립트를 붙인다.
// 불러오지 못하면 세계 지도로 대신한다.
(function loadKakao() {
  const fail = () => {
    maps.kakaoFailed = true;
    maps.setMode('world', false);
  };
  const key = window.FAMILY_LOCATION_CONFIG?.kakaoJsKey;
  if (!key) { fail(); return; }
  const s = document.createElement('script');
  s.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(key)}&autoload=false`;
  s.onload = () => kakao.maps.load(() => {
    maps.kakao = new KakaoBackend(document.getElementById('map-kakao'), () => maps.hooks.onZoom());
    if (maps.mode === 'kakao') maps.ready();
  });
  s.onerror = fail;
  document.head.appendChild(s);
})();
