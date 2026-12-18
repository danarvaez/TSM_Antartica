// Climatología de TSM a partir de MUR SST v4.1 mensual (NOAA CoastWatch ERDDAP, jplMURSST41mday)
// y cálculo de anomalías.
//
// Método: para cada punto se ajusta por mínimos cuadrados una media + 3 armónicos
// (anual, semestral y de 4 meses) a las medias mensuales 2003–2025. Como cada valor es un
// promedio de ~1 mes, los armónicos quedan levemente atenuados; se corrigen dividiendo
// por sinc(π·k/12) (k = 1, 2, 3). El resultado es una climatología diaria suave:
//   clim(t) = a0 + Σ_k [a_k·cos(k·x) + b_k·sin(k·x)],  x = 2π · fracción del año de t
//
// - Sitios fijos (boyas COPAS, estaciones SHOA): píxel de océano MUR más cercano (0,01°).
// - Plataformas móviles (deriva, Argo, buques, barcos pesqueros): grilla de 0,25° (aproximada).

const K = 3; // número de armónicos
const SINC = [1, ...[1, 2, 3].map((k) => Math.sin((Math.PI * k) / 12) / ((Math.PI * k) / 12))];

export function yearFrac(t) {
  const d = new Date(t);
  const y = d.getUTCFullYear();
  const start = Date.UTC(y, 0, 1), end = Date.UTC(y + 1, 0, 1);
  return (d.getTime() - start) / (end - start);
}

function basis(t) {
  const x = 2 * Math.PI * yearFrac(t);
  const b = [1];
  for (let k = 1; k <= K; k++) b.push(Math.cos(k * x), Math.sin(k * x));
  return b;
}

// Least squares fit; returns coefficients [a0, a1, b1, a2, b2, a3, b3] (corrected) and stats.
export function fitHarmonics(points) {
  const m = 1 + 2 * K;
  const A = Array.from({ length: m }, () => new Array(m).fill(0));
  const r = new Array(m).fill(0);
  for (const { t, v } of points) {
    const b = basis(t);
    for (let i = 0; i < m; i++) {
      r[i] += b[i] * v;
      for (let j = 0; j < m; j++) A[i][j] += b[i] * b[j];
    }
  }
  const c = solve(A, r);
  if (!c) return null;
  let ss = 0;
  for (const { t, v } of points) {
    const b = basis(t);
    const f = b.reduce((s, bi, i) => s + bi * c[i], 0);
    ss += (v - f) ** 2;
  }
  // correct monthly-mean attenuation of each harmonic
  for (let k = 1; k <= K; k++) { c[2 * k - 1] /= SINC[k]; c[2 * k] /= SINC[k]; }
  return { coef: c.map((x) => Math.round(x * 1000) / 1000), n: points.length, rmse: Math.sqrt(ss / points.length) };
}

function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k;
    if (Math.abs(M[p][i]) < 1e-12) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let k = i + 1; k < n; k++) {
      const f = M[k][i] / M[i][i];
      for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let j = i + 1; j < n; j++) s -= M[i][j] * x[j];
    x[i] = s / M[i][i];
  }
  return x;
}

export function evalClim(coef, t) {
  const b = basis(t);
  return b.reduce((s, bi, i) => s + bi * coef[i], 0);
}

// ── Anomalías para los datos publicados ────────────────────────────────
export function gridCoef(grid, lat, lon) {
  if (!grid) return null;
  const i0 = Math.round((lat - grid.lat0) / grid.dLat), j0 = Math.round((lon - grid.lon0) / grid.dLon);
  let best = null, bestD = Infinity;
  for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) {
    const i = i0 + di, j = j0 + dj;
    if (i < 0 || j < 0 || i >= grid.nLat || j >= grid.nLon) continue;
    const c = grid.coef[i * grid.nLon + j];
    if (!c) continue;
    const d = (grid.lat0 + i * grid.dLat - lat) ** 2 + (grid.lon0 + j * grid.dLon - lon) ** 2;
    if (d < bestD) { bestD = d; best = c; }
  }
  return best;
}

const r2 = (x) => Math.round(x * 100) / 100;

// Celda de una grilla in situ (lib/insitu.mjs) que contiene el punto
function cellCoefOf(g, lat, lon) {
  if (!g) return null;
  const i = Math.floor((lat - (g.lat0 - g.d / 2)) / g.d), j = Math.floor((lon - (g.lon0 - g.d / 2)) / g.d);
  if (i < 0 || j < 0 || i >= g.nLat || j >= g.nLon) return null;
  return g.cells[i * g.nLon + j]?.coef || null;
}

// clim: climatología MUR u OISST (mismo formato: sites + grid de coeficientes); insitu (opcional): sesgo in situ − MUR por celda (Argo + GDP).
// Para los sitios fijos con climatología propia (p. ej. series del SHOA) no se aplica el sesgo de celda.
export function applyAnomalies(data, clim, insitu = null) {
  if (!clim) return data;
  for (const s of data.sensors) {
    if (!s.latest) continue;
    let coef = s.climKey && clim.sites?.[s.climKey]?.coef;
    let ref = coef ? "site" : null;
    if (!coef && Number.isFinite(s.lat) && Number.isFinite(s.lon)) {
      coef = gridCoef(clim.grid, s.lat, s.lon);
      if (coef) ref = "grid";
    }
    if (!coef) continue;
    const bias = insitu?.sst ? cellCoefOf(insitu.sst, s.lat, s.lon) : null;
    const climAt = (t) => evalClim(coef, t) + (bias ? evalClim(bias, t) : 0);
    s.anomRef = ref;
    if (bias) s.anomBias = true;
    s.latest.a = r2(s.latest.v - climAt(s.latest.t));
    for (const p of s.series || []) p.a = r2(p.v - climAt(p.t));
  }
  data.climatology = {
    name: clim.shortName || "MUR",
    period: `${clim.startYear}–${clim.endYear}`,
    source: clim.source,
    gridOnly: !Object.keys(clim.sites || {}).length || undefined, // todos los sensores usan la grilla
    createdAt: clim.createdAt,
    insitu: insitu ? insitu.source : undefined,
  };
  return data;
}

// Lee la climatología elegida en sensors.config.mjs (anomalyReference) y calcula las anomalías.
// La usan scripts/build-data.mjs (GitHub Actions) y server.mjs (prueba local). Devuelve un texto para el registro.
export async function addAnomalies(data, config, baseUrl) {
  if (!config.anomalyEnabled) return "Anomalías: desactivadas (anomalyEnabled: false)";
  const { readFile } = await import("node:fs/promises");
  const readJson = async (f) => JSON.parse(await readFile(new URL(f, baseUrl), "utf8"));
  if ((config.anomalyReference || "mur") === "oisst") {
    try {
      const clim = await readJson(config.oisst.file);
      applyAnomalies(data, clim, null); // OISST ya es una grilla de 0,25°: sin sesgo in situ
      return `Anomalías: climatología ${clim.shortName} ${clim.startYear}–${clim.endYear}`;
    } catch (e) {
      return `Anomalías: no se pudo leer ${config.oisst.file} (${e.message})`;
    }
  }
  try {
    const clim = await readJson(config.climatology.file);
    let insitu = null;
    try { insitu = await readJson(config.insitu.file); } catch {}
    applyAnomalies(data, clim, insitu);
    return `Anomalías: climatología MUR ${clim.startYear}–${clim.endYear}${insitu ? " + sesgo in situ (Argo + GDP)" : ""}`;
  } catch {
    return "Anomalías: aún no hay climatología MUR (correr el workflow 'Calcular climatologia MUR 2003-2025')";
  }
}

// ── Descarga desde ERDDAP (usado por scripts/build-climatology.mjs) ─────────
async function getJson(url, tries = 4) {
  for (let k = 1; k <= tries; k++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (res.ok) return await res.json();
      if (res.status === 404) return null; // ERDDAP: sin datos en ese recorte
      throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (k === tries) throw e;
      console.log(`   reintento ${k} (${e.message})`);
      await new Promise((r) => setTimeout(r, 5000 * k));
    }
  }
}

const q = (s) => encodeURIComponent(s);
const months = (y0, y1) => `[(${y0}-01-16T00:00:00Z):1:(${y1}-12-16T00:00:00Z)]`;

// Nearest MUR ocean pixel to (lat, lon)
export async function nearestOceanPixel(cfg, lat, lon) {
  for (const [w, stride] of [[0.08, 1], [0.3, 3], [0.8, 8]]) {
    const sel = `sst[(${cfg.endYear}-01-16T00:00:00Z)]` +
      `[(${(lat - w).toFixed(2)}):${stride}:(${(lat + w).toFixed(2)})]` +
      `[(${(lon - w).toFixed(2)}):${stride}:(${(lon + w).toFixed(2)})]`;
    const j = await getJson(`${cfg.server}/griddap/${cfg.dataset}.json?${q(sel)}`);
    const rows = (j?.table?.rows || []).filter((r) => Number.isFinite(r[3]));
    if (!rows.length) continue;
    let best = rows[0], bestD = Infinity;
    for (const r of rows) {
      const d = (r[1] - lat) ** 2 + ((r[2] - lon) * Math.cos((lat * Math.PI) / 180)) ** 2;
      if (d < bestD) { bestD = d; best = r; }
    }
    return { lat: best[1], lon: best[2], km: Math.sqrt(bestD) * 111.2 };
  }
  return null;
}

export async function siteSeries(cfg, lat, lon) {
  const sel = `sst${months(cfg.startYear, cfg.endYear)}[(${lat})][(${lon})]`;
  const j = await getJson(`${cfg.server}/griddap/${cfg.dataset}.json?${q(sel)}`);
  return (j?.table?.rows || []).filter((r) => Number.isFinite(r[3])).map((r) => ({ t: r[0], v: r[3] }));
}

export async function gridSeries(cfg) {
  const [south, west, north, east] = cfg.grid.bbox, st = cfg.grid.stride;
  const cells = new Map(); // "lat,lon" -> points
  for (let y = cfg.startYear; y <= cfg.endYear; y++) {
    const sel = `sst${months(y, y)}[(${south}):${st}:(${north})][(${west}):${st}:(${east})]`;
    const j = await getJson(`${cfg.server}/griddap/${cfg.dataset}.json?${q(sel)}`);
    let n = 0;
    for (const r of j?.table?.rows || []) {
      const key = `${r[1]},${r[2]}`;
      if (!cells.has(key)) cells.set(key, []);
      if (Number.isFinite(r[3])) { cells.get(key).push({ t: r[0], v: r[3] }); n++; }
    }
    console.log(`   grilla ${y}: ${n} valores`);
  }
  return cells;
}
