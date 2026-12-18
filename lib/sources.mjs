// COPAS TSM Antártica – descarga la TSM de boyas COPAS (Sofar), SHOA, FVON y GTS (ERDDAP) y la
// normaliza en una sola estructura para la página:
// { generatedAt, region, zones, staleAfterHours, sensors: [
//     { id, name, source, category, zone, lat, lon, latest: {t, v}, series: [{t, v}], error? } ] }

const SOFAR_API = "https://api.sofarocean.com/api";

// fetch con límite de tiempo (un servidor colgado no debe bloquear la actualización)
function fetchT(url, opts = {}, ms = 90_000) {
  return fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
}

// Macrozona según la latitud
export function zoneOf(zones, lat) {
  if (!Number.isFinite(lat)) return null;
  const z = (zones || []).find((z) => lat <= z.north && lat > z.south) ||
    (zones || []).find((z) => lat <= z.north && lat >= z.south);
  return z ? z.key : null;
}

export async function collectSST(config, env = process.env) {
  const since = new Date(Date.now() - config.historyHours * 3600e3);
  const tasks = [];

  const hasSofar = config.sofar?.enabled && env.SOFAR_TOKEN;
  const hasErddap = (config.erddap || []).length > 0 || config.shoa?.enabled;

  if (!hasSofar && !hasErddap) {
    return { ...base(config), sensors: [], errors: ["No hay fuentes de datos configuradas."], failed: [] };
  }

  // Cada fuente lleva un nombre legible y las categorías que aporta, para que si falla
  // se pueda avisar con claridad y reutilizar sus últimos datos (ver scripts/build-data.mjs).
  const meta = [];
  if (hasSofar) { tasks.push(sofarSensors(config, env.SOFAR_TOKEN, since, env)); meta.push({ label: "Boyas COPAS (Sofar)", cats: ["copas"] }); }
  if (config.shoa?.enabled) { tasks.push(shoaSensors(config.shoa)); meta.push({ label: "SHOA", cats: ["shoa"] }); }
  for (const ds of config.erddap || []) {
    tasks.push(
      ds.mode === "profiles" ? erddapProfiles(ds, config)
      : ds.mode === "latestByPlatform" ? erddapLatestByPlatform(ds, config)
      : erddapSensor(ds, since).then((s) => [s])
    );
    const cats = ds.types ? [...new Set(Object.values(ds.types).map((t) => t.category || "otros"))] : [ds.category || "otros"];
    meta.push({ label: ds.failLabel || ds.sourceLabel || ds.name || ds.datasetId, cats });
  }

  const results = await Promise.allSettled(tasks);
  const sensors = [];
  const errors = [];
  const failed = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") return sensors.push(...r.value);
    const detail = String(r.reason?.message || r.reason);
    console.log(`[${meta[i].label}] falló: ${detail}`);
    failed.push({ ...meta[i], detail });
    errors.push(`${meta[i].label} no responde en este momento.`);
  });
  // Public output: no serial numbers / platform IDs / dataset URLs
  const clean = sensors.map(({ id, link, ...s }, i) => ({ id: `s${i + 1}`, ...s, zone: zoneOf(config.zones, s.lat) }));
  return { ...base(config), sensors: clean, errors, failed };
}

function base(config) {
  return {
    generatedAt: new Date().toISOString(),
    region: config.region,
    zones: (config.zones || []).map(({ key, name, north, south, west, east }) => ({ key, name, north, south, west, east })),
    zoneAverageMinLon: config.zoneAverageMinLon,
    features: { anomaly: !!config.anomalyEnabled },
    staleAfterHours: config.staleAfterHours,
  };
}

// ── Sofar ───────────────────────────────────────────────────
async function sofarGet(path, token) {
  const res = await fetchT(`${SOFAR_API}${path}`, { headers: { token } });
  if (!res.ok) throw new Error(`Sofar ${path.split("?")[0]}: error HTTP ${res.status}`);
  return res.json();
}

// SOFAR_SPOTTERS (secret) = "Coliumo=SPOT-XXXX;POSAR=SPOT-YYYY;Coronel=SPOT-ZZZZ"
// keeps the serial numbers out of the public repository.
function spottersFromEnv(v) {
  return String(v || "").split(/[;\n,]/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const [name, id] = x.includes("=") ? x.split("=").map((y) => y.trim()) : [undefined, x];
    // Accept "32826C" as well as "SPOT-32826C"
    const full = /^spot-/i.test(id) ? id.toUpperCase() : `SPOT-${id.toUpperCase()}`;
    return { id: full, name };
  });
}
const mask = (id) => (id ? `…${String(id).slice(-3)}` : "?");

async function sofarSensors(config, token, since, env = {}) {
  const fromEnv = spottersFromEnv(env.SOFAR_SPOTTERS);
  const listed = (fromEnv.length ? fromEnv : config.sofar.spotters || [])
    .map((s) => (typeof s === "string" ? { id: s } : s));
  const auto = config.sofar.autoDiscover ?? listed.length === 0;
  const byId = new Map(listed.map((s) => [s.id, { ...s, listed: true }]));

  if (auto) {
    const j = await sofarGet("/devices", token);
    const devs = j.data?.devices || [];
    console.log(`[Sofar] /devices: ${devs.length} boyas en la cuenta: ${devs.map((d) => mask(d.spotterId)).join(", ")}`);
    for (const d of devs) if (!byId.has(d.spotterId)) byId.set(d.spotterId, { id: d.spotterId });
  }
  let n = 0;
  for (const s of byId.values()) {
    s.label = s.name || `Boya COPAS ${++n}`;
    s.tag = s.name ? s.name : mask(s.id);
  }

  const out = await Promise.all(
    [...byId.values()].map(async ({ id, label, tag, listed }) => {
      const base = { id: `sofar:${id}`, name: label, source: "Boya COPAS", category: "copas", climKey: `copas:${label}`, series: [] };
      try {
        const r = await sofarTemperature(id, token, since);
        if (!r) {
          console.log(`[Sofar] ${tag}: sin datos de temperatura → ${listed ? "se muestra con aviso" : "omitida"}`);
          return listed ? { ...base, error: "Sin datos de temperatura disponibles para esta boya" } : null;
        }
        const last = r.rows[r.rows.length - 1];
        const s = { ...base, source: `Boya COPAS${r.label ? " · " + r.label : ""}`,
          lat: last.lat, lon: last.lon, latest: { t: last.t, v: last.v },
          series: r.rows.map(({ t, v }) => ({ t, v })) };
        const inside = inBox(s, config.region.bbox);
        console.log(`[Sofar] ${tag}: ${last.v} °C @ ${last.t} (${r.label || "superficie"}), ` +
          `pos ${s.lat?.toFixed?.(3)}, ${s.lon?.toFixed?.(3)} → ${inside || listed ? "se muestra" : "omitida (fuera de la región)"}`);
        return inside || listed ? s : null;
      } catch (e) {
        console.log(`[Sofar] ${tag}: error ${e.message}`);
        return { ...base, error: e.message };
      }
    })
  );
  return out.filter(Boolean);
}

// Temperature for one Spotter, trying in order:
// 1) surface temperature sensor in the window, 2) Smart Mooring / Bristlemouth
// temperature (shallowest sensor) in the window, 3) last surface value ever reported.
async function sofarTemperature(id, token, since) {
  const end = new Date().toISOString();
  const q = new URLSearchParams({ spotterId: id, startDate: since.toISOString(), endDate: end,
    includeWaves: "false", includeSurfaceTempData: "true", limit: "500" });
  const j = await sofarGet(`/wave-data?${q}`, token);
  let rows = surfaceRows(j.data?.surfaceTemp);
  if (rows.length) return { rows };

  try {
    const q2 = new URLSearchParams({ spotterId: id, startDate: since.toISOString(), endDate: end });
    const j2 = await sofarGet(`/sensor-data?${q2}`, token);
    const temps = (j2.data || []).filter((r) =>
      /temp/i.test(String(r.unit_type || "")) || /temp/i.test(String(r.data_type_name || "")));
    const vals = temps.map((r) => ({ ...r, v: Number(r.value) })).filter((r) => Number.isFinite(r.v) && r.v > -3 && r.v < 40);
    if (vals.length) {
      const pos = Math.min(...vals.map((r) => Number(r.sensorPosition ?? 1)));
      rows = vals.filter((r) => Number(r.sensorPosition ?? 1) === pos)
        .map((r) => ({ t: r.timestamp, v: round2(r.v), lat: r.latitude, lon: r.longitude }))
        .sort((a, b) => String(a.t).localeCompare(String(b.t)));
      // Smart Mooring rows may lack position: borrow the Spotter's last track position.
      if (rows.some((r) => !Number.isFinite(r.lat))) {
        const pos2 = await lastPosition(id, token);
        rows = rows.map((r) => (Number.isFinite(r.lat) ? r : { ...r, ...pos2 }));
      }
      if (rows.length) return { rows, label: `sensor de fondeo (posición ${pos})` };
    }
  } catch (e) {
    console.log(`[Sofar] ${mask(id)}: /sensor-data no disponible (${e.message})`);
  }

  const j3 = await sofarGet(`/latest-data?${new URLSearchParams({ spotterId: id, includeSurfaceTempData: "true" })}`, token);
  rows = surfaceRows(j3.data?.surfaceTemp);
  if (rows.length) return { rows: rows.slice(-1), label: "última lectura disponible" };
  return null;
}

function surfaceRows(arr) {
  return (arr || [])
    .filter((r) => Number.isFinite(r.degrees))
    .map((r) => ({ t: r.timestamp, v: r.degrees, lat: r.latitude, lon: r.longitude }))
    .sort((a, b) => String(a.t).localeCompare(String(b.t)));
}

async function lastPosition(id, token) {
  const j = await sofarGet(`/latest-data?${new URLSearchParams({ spotterId: id })}`, token);
  const tr = j.data?.track || [];
  const w = j.data?.waves || [];
  const p = tr[tr.length - 1] || w[w.length - 1] || {};
  return { lat: p.latitude, lon: p.longitude };
}

function inBox(s, [south, west, north, east]) {
  return s.lat >= south && s.lat <= north && s.lon >= west && s.lon <= east;
}

// ── SHOA: estaciones de la Red Mareográfica con sensor de temperatura del agua ──
// Misma fuente que usa el visualizador de TSM del SHOA (www.shoa.cl/temp/):
//  - lista de estaciones: shoabucket S3 (tsm_estaciones.json)
//  - datos: provimar.mitelemetria.cl, 1 dato/minuto, DATO en milésimas de °C,
//    FECHA en UTC, DATO = 0 significa sin dato (salvo con shoa.zeroNear, ver shoaKeepZeros).
const SHOA_STATIONS = "https://shoabucket.s3.amazonaws.com/json/tsm_estaciones.json";
const SHOA_DATA = "https://provimar.mitelemetria.cl/apps/src/ws/wsgw.php";
const SHOA_NO_DATA = "Sin datos del SHOA en este momento";

function parseMaybeJsonp(text) {
  const m = text.match(/^[^(\[{]*\(([\s\S]*)\)\s*;?\s*$/);
  return JSON.parse(m ? m[1] : text);
}

// Ejecuta fn sobre items con a lo más n tareas simultáneas (para no sobrecargar el servidor)
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

// DATO = 0 es "sin dato" en el servicio del SHOA, pero en aguas frías (Antártica) 0,000 °C
// también es una lectura real. Con zeroNear (°C) se conserva un tramo de ceros cuando las
// lecturas distintas de cero que lo rodean están a menos de zeroNear de 0 (p. ej. −0,1 … 0 … +0,1).
function shoaKeepZeros(rows, zeroNear) {
  if (!Number.isFinite(zeroNear)) return rows;
  const out = rows.map((r) => ({ ...r }));
  for (let i = 0; i < out.length; ) {
    if (Number(out[i].DATO) !== 0) { i++; continue; }
    let j = i; while (j < out.length && Number(out[j].DATO) === 0) j++;
    const near = (k) => k < 0 || k >= out.length || Math.abs(Number(out[k].DATO) / 1000) <= zeroNear;
    const hasNeighbor = i > 0 || j < out.length;
    if (hasNeighbor && near(i - 1) && near(j)) for (let k = i; k < j; k++) out[k].keep = true;
    i = j;
  }
  return out;
}

async function shoaSensors(cfg) {
  const hours = cfg.historyHours || 48;
  const resEst = await fetchT(SHOA_STATIONS, {}, 30_000);
  if (!resEst.ok) throw new Error(`lista de estaciones: HTTP ${resEst.status}`);
  const est = await resEst.json();
  const [south, west, north, east] = cfg.bbox || [-90, -180, 90, 180];
  const exclude = new Set(cfg.exclude || []);
  const only = cfg.stations?.length ? new Set(cfg.stations) : null;
  const list = est.filter((e) => !exclude.has(e.cod) && (!only || only.has(e.cod)) &&
    e.lat >= south && e.lat <= north && e.long >= west && e.long <= east);
  console.log(`[SHOA] ${list.length} de ${est.length} estaciones dentro del área`);
  const [vMin, vMax] = cfg.validRange || [4, 30];

  return pool(list, cfg.concurrency || 3, async (e) => {
    const base = { id: `shoa:${e.cod}`, name: `${e.estacion} · SHOA`, source: "SHOA · estación costera", category: "shoa", climKey: `shoa:${e.cod}`,
      lat: e.lat, lon: e.long, staleAfterHours: cfg.staleAfterHours, series: [] };
    try {
      const q = new URLSearchParams({ wsname: "getData", idsensor: "tw", idestacion: e.cod,
        period: String(hours), fmt: "json", tipo: "tecmar", orden: "ASC", callback: "tsm" });
      const res = await fetchT(`${SHOA_DATA}?${q}`, {}, 60_000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      let parsed;
      try { parsed = parseMaybeJsonp(await res.text()); }
      catch { throw new Error("respuesta no válida del servidor (sin datos)"); }
      if (!Array.isArray(parsed)) throw new Error("respuesta sin datos");
      const rows = shoaKeepZeros(parsed, cfg.zeroNear)
        .filter((r) => r.keep || (r.DATO && Number.isFinite(Number(r.DATO) / 1000)))
        .map((r) => ({ t: new Date(String(r.FECHA).replace(" ", "T") + "Z").toISOString(), v: Math.round(Number(r.DATO)) / 1000 }))
        .filter((r) => r.v >= vMin && r.v <= vMax)
        .sort((a, b) => a.t.localeCompare(b.t));
      console.log(`[SHOA] ${e.cod} ${e.estacion}: ${rows.length ? `${rows.at(-1).v} °C @ ${rows.at(-1).t}` : "sin datos válidos"}`);
      if (!rows.length) return { ...base, error: SHOA_NO_DATA };
      const step = Math.max(1, Math.ceil(rows.length / 300)); // ~300 puntos para el gráfico
      const series = rows.filter((_, i) => i % step === 0);
      if (series.at(-1) !== rows.at(-1)) series.push(rows.at(-1));
      return { ...base, latest: rows.at(-1), series };
    } catch (err) {
      console.log(`[SHOA] ${e.cod}: error ${err.message}`); // el detalle queda en el registro de Actions
      return { ...base, error: SHOA_NO_DATA };
    }
  });
}

// ── ERDDAP ──────────────────────────────────────────────────
async function erddapSensor(ds, since) {
  const timeVar = ds.timeVar || "time";
  const hasPos = !(Number.isFinite(ds.lat) && Number.isFinite(ds.lon));
  const vars = [timeVar, ds.tempVar, ...(hasPos ? ["latitude", "longitude"] : [])];
  const constraints = [`${timeVar}>=${since.toISOString()}`];
  if (ds.stationVar) constraints.push(`${ds.stationVar}="${ds.stationValue}"`);
  constraints.push(`orderBy("${timeVar}")`);

  const url =
    `${ds.server.replace(/\/$/, "")}/tabledap/${encodeURIComponent(ds.datasetId)}.json?` +
    [vars.join(","), ...constraints].map(encodeURIComponent).join("&");

  const sensor = {
    id: `erddap:${ds.datasetId}${ds.stationValue ? ":" + ds.stationValue : ""}`,
    name: ds.name || ds.datasetId,
    source: ds.sourceLabel || "ERDDAP",
    category: ds.category || "otros",
    link: url.replace(".json?", ".htmlTable?"),
    series: [],
  };

  try {
    const res = await fetchT(url);
    // ERDDAP answers 404 "Your query produced no matching results" when the window is empty.
    if (res.status === 404) throw new Error("sin datos en el período consultado");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const cols = j.table.columnNames;
    const iT = cols.indexOf(timeVar), iV = cols.indexOf(ds.tempVar);
    const iLat = cols.indexOf("latitude"), iLon = cols.indexOf("longitude");
    const rows = j.table.rows
      .filter((r) => Number.isFinite(r[iV]))
      .sort((a, b) => String(a[iT]).localeCompare(String(b[iT])));
    if (!rows.length) throw new Error("sin valores válidos de TSM en el período consultado");
    sensor.series = rows.map((r) => ({ t: r[iT], v: r[iV] }));
    const last = rows[rows.length - 1];
    sensor.latest = { t: last[iT], v: last[iV] };
    sensor.lat = hasPos ? last[iLat] : ds.lat;
    sensor.lon = hasPos ? last[iLon] : ds.lon;
  } catch (e) {
    sensor.error = `ERDDAP ${ds.datasetId}: ${e.message}`;
    if (!hasPos) { sensor.lat = ds.lat; sensor.lon = ds.lon; }
  }
  return sensor;
}

// ── ERDDAP profile datasets (e.g. FVON fishing-vessel profiles) ──
// Moving platforms: for each vessel (groupVar) inside the region, returns only the
// latest surface value = shallowest reading (≤ maxDepth) of its most recent profile.
async function erddapProfiles(ds, config) {
  const lookback = ds.historyHours || config.historyHours;
  const since = new Date(Date.now() - lookback * 3600e3);
  const [south, west, north, east] = ds.bbox || config.region.bbox;
  const maxDepth = ds.maxDepth ?? 5;
  const [vMin, vMax] = ds.validRange || [-2, 35];
  const timeVar = ds.timeVar || "time";
  const profVar = ds.profileVar || "profile_id";
  const groupVar = ds.groupVar || "WMO_ID";
  const depthVar = ds.depthVar || "depth";

  const vars = [timeVar, "latitude", "longitude", depthVar, ds.tempVar, profVar, groupVar];
  const constraints = [
    `${timeVar}>=${since.toISOString()}`,
    `latitude>=${south}`, `latitude<=${north}`,
    `longitude>=${west}`, `longitude<=${east}`,
    `${depthVar}<=${maxDepth}`,
    `${ds.tempVar}>=${vMin}`, `${ds.tempVar}<=${vMax}`,
  ];
  const url =
    `${ds.server.replace(/\/$/, "")}/tabledap/${encodeURIComponent(ds.datasetId)}.json?` +
    [vars.join(","), ...constraints].map(encodeURIComponent).join("&");

  const res = await fetchT(url);
  if (res.status === 404) {
    // ERDDAP's way of saying "no rows": not an error, just nothing recent in the area.
    return [{ id: `erddap:${ds.datasetId}`, name: ds.name || ds.datasetId, source: ds.sourceLabel || "ERDDAP", category: ds.category || "otros",
      error: `Sin perfiles en la región en los últimos ${Math.round(lookback / 24)} días`, series: [] }];
  }
  if (!res.ok) throw new Error(`ERDDAP ${ds.datasetId}: HTTP ${res.status}`);
  const j = await res.json();
  const c = Object.fromEntries(j.table.columnNames.map((n, i) => [n, i]));

  // 1) group readings into profiles
  const profiles = new Map();
  for (const r of j.table.rows) {
    const v = r[c[ds.tempVar]];
    if (!Number.isFinite(v) || v < vMin || v > vMax) continue;
    const key = String(r[c[profVar]]);
    let p = profiles.get(key);
    if (!p) profiles.set(key, (p = { group: r[c[groupVar]] || "sin ID", t: r[c[timeVar]], rows: [] }));
    p.rows.push({ d: r[c[depthVar]], v, lat: r[c.latitude], lon: r[c.longitude] });
    if (r[c[timeVar]] < p.t) p.t = r[c[timeVar]];
  }

  // 2) surface value of each profile = its shallowest reading(s)
  //    (median if several readings share the minimum depth, within 0.5 m)
  // 3) keep only the most recent profile of each vessel
  const latestByVessel = new Map();
  for (const p of profiles.values()) {
    const dMin = Math.min(...p.rows.map((r) => r.d));
    const top = p.rows.filter((r) => r.d <= dMin + 0.5);
    const pt = { t: p.t, v: round2(median(top.map((r) => r.v))), d: round2(dMin),
      lat: mean(top.map((r) => r.lat)), lon: mean(top.map((r) => r.lon)) };
    const prev = latestByVessel.get(p.group);
    if (!prev || String(pt.t) > String(prev.t)) latestByVessel.set(p.group, pt);
  }

  const sortedV = [...latestByVessel.entries()].sort((a, b) => String(b[1].t).localeCompare(String(a[1].t)));
  return sortedV.map(([g, last], i) => ({
    id: `erddap:${ds.datasetId}:${g}`,
    name: `${ds.itemName || "Embarcación pesquera"} ${i + 1}`,
    source: `${ds.sourceLabel || "ERDDAP"} · último perfil, a ${last.d.toFixed(1)} m`,
    category: ds.category || "otros",
    mobile: true,
    staleAfterHours: ds.staleAfterHours,
    lat: last.lat, lon: last.lon,
    latest: { t: last.t, v: last.v },
    series: [],
  }));
}

// ── ERDDAP moving platforms reporting surface values (e.g. GDP drifters via OSMC) ──
// Returns the latest value of each platform (groupVar) seen inside ds.bbox.
async function erddapLatestByPlatform(ds, config) {
  const lookback = ds.historyHours || config.historyHours;
  const since = new Date(Date.now() - lookback * 3600e3);
  const [south, west, north, east] = ds.bbox || config.region.bbox;
  const [vMin, vMax] = ds.validRange || [-2, 35];
  const timeVar = ds.timeVar || "time";
  const groupVar = ds.groupVar || "platform_code";

  const typeVar = ds.typeVar; // e.g. platform_type: one query, several kinds of platform
  const vars = [timeVar, "latitude", "longitude", ds.tempVar, groupVar, ...(typeVar ? [typeVar] : [])];
  const constraints = [
    `${timeVar}>=${since.toISOString()}`,
    `latitude>=${south}`, `latitude<=${north}`,
    `longitude>=${west}`, `longitude<=${east}`,
    `${ds.tempVar}>=${vMin}`, `${ds.tempVar}<=${vMax}`,
    ...Object.entries(ds.filters || {}).map(([k, v]) => `${k}="${v}"`),
    // orderByMax: el servidor devuelve solo la última fila de cada plataforma (respuesta ~1000 veces más chica)
    ...(ds.orderByMax ? [`orderByMax("${[groupVar, ...(typeVar ? [typeVar] : []), timeVar].join(",")}")`] : []),
  ];
  const url =
    `${ds.server.replace(/\/$/, "")}/tabledap/${encodeURIComponent(ds.datasetId)}.json?` +
    [vars.join(","), ...constraints].map(encodeURIComponent).join("&");

  const res = await fetchT(url);
  if (res.status === 404) {
    console.log(`[${ds.name}] sin datos en ${south}..${north}°, ${west}..${east}° desde ${since.toISOString()}`);
    return [{ id: `erddap:${ds.datasetId}:${ds.name}`, name: ds.name || ds.datasetId, source: ds.sourceLabel || "ERDDAP", category: ds.category || "otros",
      error: `Sin observaciones en el área en los últimos ${Math.round(lookback / 24)} días`, series: [] }];
  }
  if (!res.ok) throw new Error(`${ds.name || ds.datasetId}: HTTP ${res.status}`);
  const j = await res.json();
  const c = Object.fromEntries(j.table.columnNames.map((n, i) => [n, i]));

  const latest = new Map();
  for (const r of j.table.rows) {
    const v = r[c[ds.tempVar]];
    if (!Number.isFinite(v) || v < vMin || v > vMax) continue;
    const type = typeVar ? String(r[c[typeVar]]) : "";
    const tm = ds.types?.[type];
    if (ds.types && !tm) continue; // only the platform types listed in the config
    const g = `${type}|${r[c[groupVar]] ?? "sin ID"}`;
    const pt = { t: r[c[timeVar]], v, lat: r[c.latitude], lon: r[c.longitude], type };
    const prev = latest.get(g);
    if (!prev || String(pt.t) > String(prev.t)) latest.set(g, pt);
  }
  console.log(`[${ds.name}] ${latest.size} plataformas: ` +
    [...latest].map(([g, p]) => `${p.type ? p.type + " " : ""}${mask(g)}=${p.v}°C@${p.t}`).join(", "));

  const sortedP = [...latest.entries()].sort((a, b) => String(b[1].t).localeCompare(String(a[1].t)));
  const counters = {};
  return sortedP.map(([g, p]) => {
    const tm = ds.types?.[p.type] || {};
    const label = tm.label || ds.itemName || "Plataforma";
    counters[label] = (counters[label] || 0) + 1;
    return {
    id: `erddap:${ds.datasetId}:${g}`,
    name: `${label} ${counters[label]}`,
    source: tm.source || ds.sourceLabel || "ERDDAP",
    category: tm.category || ds.category || "otros",
    mobile: true,
    staleAfterHours: tm.staleAfterHours ?? ds.staleAfterHours,
    lat: p.lat, lon: p.lon,
    latest: { t: p.t, v: round2(p.v) },
    series: [],
  };
  });
}

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const round2 = (x) => Math.round(x * 100) / 100;
