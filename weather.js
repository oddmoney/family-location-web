// 가족이 있는 곳의 지금 날씨 (Open-Meteo: 키 없음, 비상업 무료, 출처 표시 필요).
// 칸 크기와 날씨 이름은 앱(data/Weather.kt)과 같게 유지한다.
'use strict';

const weather = (() => {
  const REFRESH_MS = 15 * 60000; // 다시 받아올 때
  const EXPIRE_MS = 60 * 60000;  // 이보다 오래되면 보여주지 않음
  const RETRY_MS = 60000;        // 실패/요청 중일 때 다시 시도하기까지
  const cache = new Map();       // "751,2540" -> { temp, feels, code, isDay, at }
  const tried = new Map();       // 칸 -> 마지막으로 요청한 시각

  // 0.05도(약 5km) 단위로 뭉갠다: 외부 서비스에 정확한 위치를 보내지 않는다.
  // Open-Meteo 자료의 칸이 이 크기라 더 자세히 보내도 결과가 같다.
  const STEPS_PER_DEGREE = 20;
  const cellOf = (lat, lng) => `${Math.round(lat * STEPS_PER_DEGREE)},${Math.round(lng * STEPS_PER_DEGREE)}`;

  function icon({ code, isDay }) {
    if (code === 0) return isDay ? '☀️' : '🌙';
    if (code === 1) return isDay ? '🌤️' : '🌙';
    if (code === 2) return isDay ? '⛅' : '☁️';
    if (code === 3) return '☁️';
    if (code === 45 || code === 48) return '🌫️';
    if (code >= 51 && code <= 67) return '🌧️';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '🌨️';
    if (code >= 80 && code <= 82) return '🌦️';
    if (code >= 95 && code <= 99) return '⛈️';
    return '🌡️';
  }

  const LABELS = {
    0: '맑음', 1: '대체로 맑음', 2: '구름 조금', 3: '흐림', 45: '안개', 48: '안개',
    51: '이슬비', 53: '이슬비', 55: '이슬비', 56: '어는 비', 57: '어는 비', 66: '어는 비', 67: '어는 비',
    61: '약한 비', 63: '비', 65: '강한 비', 71: '약한 눈', 73: '눈', 75: '많은 눈', 77: '싸락눈',
    80: '소나기', 81: '소나기', 82: '소나기', 85: '소낙눈', 86: '소낙눈', 95: '뇌우', 96: '뇌우', 99: '뇌우',
  };

  /** "☀️ 맑음 5° (체감 3°)". 아직 모르면 빈 문자열 */
  function text(lat, lng) {
    const w = cache.get(cellOf(lat, lng));
    if (!w || Date.now() - w.at > EXPIRE_MS) return '';
    return [icon(w), LABELS[w.code], `${w.temp}°`, `(체감 ${w.feels}°)`].filter(Boolean).join(' ');
  }

  /** 접힌 목록용 짧은 표시 "☀️ 5°". 아직 모르면 빈 문자열 */
  function short(lat, lng) {
    const w = cache.get(cellOf(lat, lng));
    if (!w || Date.now() - w.at > EXPIRE_MS) return '';
    return `${icon(w)} ${w.temp}°`;
  }

  async function fetchCell(cell) {
    const [lat, lng] = cell.split(',').map((n) => Number(n) / STEPS_PER_DEGREE);
    // elevation=nan: 뭉갠 좌표가 우연히 산꼭대기여도 기온이 그 높이로 보정되지 않게 한다
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}`
      + '&current=temperature_2m,apparent_temperature,weather_code,is_day&elevation=nan';
    const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(`weather HTTP ${res.status}`);
    const { current } = await res.json();
    cache.set(cell, {
      // Math.round(-0.4) 는 -0 이지만 글자로는 "0" 이 된다
      temp: Math.round(current.temperature_2m),
      feels: Math.round(current.apparent_temperature),
      code: current.weather_code,
      isDay: current.is_day === 1,
      at: Date.now(),
    });
  }

  /** 위치들의 날씨 중 오래된 것만 받아온다. 새로 받은 것이 있으면 onUpdate 호출. */
  async function refresh(locations, onUpdate) {
    if (document.hidden) return;
    const now = Date.now();
    const cells = [...new Set(locations.map((l) => cellOf(l.latitude, l.longitude)))].filter((c) =>
      now - (cache.get(c)?.at ?? 0) > REFRESH_MS && now - (tried.get(c) ?? 0) > RETRY_MS);
    if (!cells.length) return;
    for (const c of cells) tried.set(c, now);
    const results = await Promise.allSettled(cells.map(fetchCell));
    for (const r of results) if (r.status === 'rejected') console.warn('weather', r.reason);
    if (results.some((r) => r.status === 'fulfilled')) onUpdate();
  }

  return { text, short, refresh };
})();
