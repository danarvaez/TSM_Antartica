// COPAS TSM Antártica – página. Lee data/sst.json y dibuja resumen por zona, mapa y lista.
// Modo "Temperatura" o "Anomalía" (respecto de la climatología indicada en data.climatology).
// Lista agrupada por fuente o por zona.
(() => {
  const API = "data/sst.json"; // generado por la GitHub Action
  const REFRESH_MS = 5 * 60e3;
  const T_MIN = -2, T_MAX = 8;  // escala de temperatura, °C (hielo marino a Paso Drake)
  const A_MAX = 3;              // escala de anomalía: −3 … +3 °C
  const LABEL_ZOOM = 7;         // desde este zoom los círculos muestran el valor

  const $ = (id) => document.getElementById(id);
  let map, layer, markers = {}, lastData = null;

  // ── preferencias guardadas ──
  let mode = "temp", groupBy = "source";
  try {
    if (localStorage.getItem("tsmantartica-mode") === "anom") mode = "anom";
    if (localStorage.getItem("tsmantartica-group") === "zone") groupBy = "zone";
  } catch {}
  // El modo Anomalía solo aparece si está activado (anomalyEnabled en sensors.config.mjs) y hay climatología
  const anomOn = () => !!lastData?.features?.anomaly && !!lastData?.climatology;
  const isAnom = () => mode === "anom" && anomOn();
  // "(aprox.)" solo tiene sentido cuando hay sitios con climatología propia y otros con grilla
  const approx = (s) => s.anomRef === "grid" && !lastData?.climatology?.gridOnly;

  // ── escalas de color ──
  const tempStops = [[0, [49, 54, 149]], [0.2, [37, 99, 175]], [0.4, [20, 150, 170]], [0.6, [120, 190, 90]], [0.8, [234, 179, 8]], [1, [200, 50, 40]]];
  const anomStops = [[0, [33, 82, 160]], [0.25, [94, 150, 205]], [0.5, [238, 238, 234]], [0.75, [235, 130, 90]], [1, [178, 34, 34]]];
  function ramp(stops, x) {
    x = Math.max(0, Math.min(1, x));
    for (let i = 1; i < stops.length; i++) {
      if (x <= stops[i][0]) {
        const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (x - a) / (b - a);
        return `rgb(${ca.map((c, k) => Math.round(c + f * (cb[k] - c))).join(",")})`;
      }
    }
    return `rgb(${stops.at(-1)[1].join(",")})`;
  }
  const colorTemp = (v) => ramp(tempStops, (v - T_MIN) / (T_MAX - T_MIN));
  const colorAnom = (a) => ramp(anomStops, (a + A_MAX) / (2 * A_MAX));
  const color = (v) => (isAnom() ? colorAnom(v) : colorTemp(v));
  const ink = (v) => {
    if (isAnom()) return Math.abs(v) < 1.2 ? "#10222e" : "#fff";
    const x = (v - T_MIN) / (T_MAX - T_MIN);
    return x > 0.5 && x < 0.9 ? "#10222e" : "#fff"; // texto oscuro sobre verde/amarillo
  };

  const val = (p) => (isAnom() ? p?.a : p?.v);
  const has = (p) => Number.isFinite(val(p));
  const fmt = (v) => (isAnom() ? (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v).toFixed(1) : v.toFixed(1));

  function ago(iso) {
    const m = Math.round((Date.now() - new Date(iso)) / 60e3);
    if (m < 1) return "recién";
    if (m < 60) return `hace ${m} min`;
    const h = Math.round(m / 60);
    return h < 48 ? `hace ${h} h` : `hace ${Math.round(h / 24)} días`;
  }
  const localTime = (iso) =>
    new Date(iso).toLocaleString("es-CL", { timeZone: "America/Santiago", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  const isStale = (s, h) => !s.latest || Date.now() - new Date(s.latest.t) > (s.staleAfterHours ?? h) * 3600e3;

  // ── mapa ──
  // Puertos y localidades (dibujados aquí, sin servicios externos). [nombre, lat, lon, zoom mínimo]
  const PLACES = [
    ["Puerto Williams", -54.93, -67.61, 5], ["Cabo de Hornos", -55.98, -67.27, 4], ["Islas Diego Ramírez", -56.49, -68.72, 6],
    ["Base Frei · Villa Las Estrellas", -62.20, -58.96, 5], ["Isla Rey Jorge", -62.05, -58.40, 7],
    ["Base Prat", -62.48, -59.66, 6], ["Isla Decepción", -62.97, -60.65, 6], ["Base O'Higgins", -63.32, -57.90, 5],
    ["Estrecho de Bransfield", -62.90, -59.30, 4], ["Base Yelcho", -64.88, -63.58, 6], ["Estación Palmer", -64.77, -64.05, 7],
    ["Base Carvajal", -67.76, -68.91, 5], ["Bahía Margarita", -68.10, -68.00, 6], ["Isla Alejandro I", -71.00, -70.00, 5],
    ["Paso Drake", -58.80, -63.50, 3], ["Mar de Bellingshausen", -68.50, -80.00, 4],
  ];
  let placeLayer;

  function initMap(region) {
    if (map) return;
    const [s, w, n, e] = region.bbox;
    map = L.map("map", { zoomControl: false, attributionControl: false, minZoom: 3 });
    map.fitBounds([[s, w], [n, e]]);
    // Batimetría GEBCO (WMS público, sin clave)
    L.tileLayer.wms("https://wms.gebco.net/mapserv?", {
      layers: "gebco_latest", format: "image/png", maxZoom: 13,
    }).addTo(map);
    placeLayer = L.layerGroup().addTo(map);
    L.control.zoom({ position: "bottomright" }).addTo(map);
    layer = L.layerGroup().addTo(map);
    map.on("zoomend", () => { drawPlaces(); if (lastData) drawMap(lastData.sensors, lastData.staleAfterHours); });
    drawPlaces();
  }

  function drawPlaces() {
    placeLayer.clearLayers();
    const z = map.getZoom();
    for (const [nm, la, lo, minZ] of PLACES) {
      if (z < minZ) continue;
      L.marker([la, lo], {
        interactive: false, keyboard: false,
        icon: L.divIcon({ className: "place", html: `<span>${nm}</span>`, iconSize: null }),
      }).addTo(placeLayer);
    }
  }

  // Leyenda en bloques de 0,5 °C, con números cada 2 °C (cada 1 °C en anomalía)
  function drawLegend() {
    const [lo, hi, step, every] = isAnom() ? [-A_MAX, A_MAX, 0.5, 1] : [T_MIN, T_MAX, 0.5, 2];
    const n = Math.round((hi - lo) / step);
    let blocks = "", ticks = "";
    for (let i = 0; i < n; i++) {
      const v0 = lo + i * step;
      blocks += `<span style="background:${color(v0 + step / 2)}" title="${fmt(v0)} a ${fmt(v0 + step)} °C"></span>`;
    }
    for (let v = lo; v <= hi + 1e-9; v += every) {
      const x = ((v - lo) / (hi - lo)) * 100;
      ticks += `<span style="left:${x}%">${isAnom() ? fmt(v) : v}</span>`;
    }
    $("legend").innerHTML = `<div class="blocks">${blocks}</div><div class="ticks">${ticks}</div><div class="unit">°C</div>`;
  }

  function drawMap(sensors, staleH) {
    layer.clearLayers(); markers = {};
    const big = map.getZoom() >= LABEL_ZOOM;
    const size = big ? 34 : 16;
    const list = sensors.filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && s.latest);
    for (const s of list) {
      const stale = isStale(s, staleH);
      const v = val(s.latest), ok = has(s.latest);
      const bg = stale || !ok ? "var(--stale)" : color(v);
      const icon = L.divIcon({
        className: "", iconSize: [size, size],
        html: `<div class="dot${big ? "" : " small"}" style="width:${size}px;height:${size}px;background:${bg};color:${stale || !ok ? "#fff" : ink(v)}">${big ? (ok ? fmt(v) : "—") : ""}</div>`,
      });
      // los recientes quedan encima de los grises
      const m = L.marker([s.lat, s.lon], { icon, zIndexOffset: stale ? 0 : 500 }).addTo(layer);
      const popup = document.createElement("div");
      const b = document.createElement("b"); b.textContent = s.name;
      const lines = [`${s.latest.v.toFixed(1)} °C · ${ago(s.latest.t)}`, localTime(s.latest.t)];
      if (Number.isFinite(s.latest.a)) lines.push(`Anomalía ${(s.latest.a > 0 ? "+" : "") + s.latest.a.toFixed(1)} °C${approx(s) ? " (aprox.)" : ""}`);
      if (showCoords(s)) lines.push(`Posición: ${coord(s.lat, s.lon)}`);
      popup.append(b);
      for (const l of [...lines, s.source]) popup.append(document.createElement("br"), l);
      m.bindPopup(popup);
      markers[s.id] = m;
    }
  }

  // ── línea de tendencia ──
  function spark(series) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "spark");
    const pts = series.filter(has).map((p) => ({ t: p.t, v: val(p) }));
    if (pts.length < 2) return svg;
    const W = 300, H = 44, P = 4;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("preserveAspectRatio", "none");
    const ts = pts.map((d) => +new Date(d.t)), vs = pts.map((d) => d.v);
    const t0 = Math.min(...ts), t1 = Math.max(...ts);
    let v0 = Math.min(...vs), v1 = Math.max(...vs);
    if (v1 - v0 < 0.5) { const c = (v0 + v1) / 2; v0 = c - 0.25; v1 = c + 0.25; }
    const x = (t) => P + ((t - t0) / (t1 - t0 || 1)) * (W - 2 * P);
    const y = (v) => H - P - ((v - v0) / (v1 - v0)) * (H - 2 * P);
    if (isAnom() && v0 < 0 && v1 > 0) {
      const z = document.createElementNS(NS, "line");
      z.setAttribute("x1", P); z.setAttribute("x2", W - P); z.setAttribute("y1", y(0)); z.setAttribute("y2", y(0));
      z.setAttribute("stroke", "var(--line)"); z.setAttribute("stroke-width", "1"); z.setAttribute("vector-effect", "non-scaling-stroke");
      svg.append(z);
    }
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", pts.map((p, i) => `${i ? "L" : "M"}${x(ts[i]).toFixed(1)},${y(p.v).toFixed(1)}`).join(""));
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "var(--accent)");
    path.setAttribute("stroke-width", "2");
    path.setAttribute("vector-effect", "non-scaling-stroke");
    svg.append(path);
    svg.addEventListener("pointermove", (ev) => showTip(ev, svg, pts, ts, x));
    svg.addEventListener("pointerdown", (ev) => showTip(ev, svg, pts, ts, x));
    svg.addEventListener("pointerleave", hideTip);
    return svg;
  }

  let tip;
  function showTip(ev, svg, pts, ts, x) {
    ev.stopPropagation();
    const r = svg.getBoundingClientRect();
    const tx = ((ev.clientX - r.left) / r.width) * 300;
    let best = 0;
    for (let i = 1; i < ts.length; i++) if (Math.abs(x(ts[i]) - tx) < Math.abs(x(ts[best]) - tx)) best = i;
    tip ??= Object.assign(document.createElement("div"), { className: "tip" });
    document.body.append(tip);
    tip.textContent = `${fmt(pts[best].v)} °C · ${localTime(pts[best].t)}`;
    tip.style.left = Math.min(ev.clientX + 8, innerWidth - 150) + "px";
    tip.style.top = r.top - 28 + "px";
    clearTimeout(showTip.t); showTip.t = setTimeout(hideTip, 2500);
  }
  function hideTip() { tip?.remove(); }

  // ── lista agrupada ──
  const CATEGORIES = [
    ["shoa", "Estaciones SHOA (Red Mareográfica)"],
    ["copas", "Boyas COPAS"],
    ["fvon", "Embarcaciones pesqueras (Asoc. Pescadores/Armadores del Biobío - FONDEF - FVON-COPAS)"],
    ["gdp", "Boyas de deriva (GDP)"],
    ["buques", "Buques VOS y otros buques"],
    ["argo", "Flotadores Argo"],
    ["otros", "Boyas fondeadas y otras fuentes"],
  ];
  const CAT_SHORT = { shoa: "SHOA", copas: "Boya COPAS", fvon: "Emb. pesquera", gdp: "Deriva", buques: "Buque", argo: "Argo", otros: "Otra fuente" };
  const openGroups = new Set();

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const CHEVRON = '<svg class="g-chev" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="m9 6 6 6-6 6"/></svg>';

  const SHOW_COORDS = new Set(["gdp", "buques", "argo"]);
  const coord = (lat, lon) =>
    `${Math.abs(lat).toFixed(2)}°${lat < 0 ? "S" : "N"} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? "W" : "E"}`;
  const showCoords = (s) => SHOW_COORDS.has(s.category) && Number.isFinite(s.lat) && Number.isFinite(s.lon);

  const zoneName = (key) => lastData?.zones?.find((z) => z.key === key)?.name || "";

  function row(s, staleH) {
    const li = el("li", "row");
    const pill = el("div", "pill");
    const text = el("div", "r-text");
    const sub = el("div", "r-sub");
    text.append(el("div", "r-name", s.name), sub);
    if (showCoords(s)) text.append(el("div", "r-coord", `Posición: ${coord(s.lat, s.lon)}`));
    const detail = s.source.includes(" · ") ? s.source.split(" · ").slice(1).join(" · ") : "";
    // contexto: la zona si la lista va por fuente; el tipo de fuente si va por zona
    const ctx = groupBy === "zone" ? CAT_SHORT[s.category] || "" : zoneName(s.zone);
    if (s.latest) {
      const stale = isStale(s, staleH);
      const extra = [];
      if (isAnom()) extra.push(has(s.latest) ? `${s.latest.v.toFixed(1)} °C${approx(s) ? " · anomalía aprox." : ""}` : "sin climatología");
      if (has(s.latest)) {
        pill.textContent = fmt(val(s.latest));
        pill.style.background = color(val(s.latest));
        pill.style.color = ink(val(s.latest));
      } else { pill.textContent = "—"; pill.classList.add("stale"); }
      if (stale) { pill.classList.add("stale"); pill.style.color = "#fff"; sub.classList.add("stale"); }
      sub.textContent = [ago(s.latest.t), ...extra, localTime(s.latest.t), ctx, detail].filter(Boolean).join(" · ");
      sub.title = `${s.source} · ${localTime(s.latest.t)}`;
    } else { pill.textContent = "—"; pill.classList.add("stale"); sub.textContent = [ctx, detail].filter(Boolean).join(" · ") || "sin datos"; }
    const hasSpark = s.series?.length > 1;
    if (!hasSpark) li.classList.add("nospark");
    li.append(pill, text, hasSpark ? spark(s.series) : el("span"));
    if (s.error) li.append(el("div", "r-err", s.error));
    li.addEventListener("click", () => {
      if (!markers[s.id]) return;
      // al cambiar el zoom se redibujan los marcadores: abrir el globo después
      const ll = markers[s.id].getLatLng(), open = () => markers[s.id]?.openPopup();
      if (map.getZoom() !== 9) { map.once("zoomend", () => setTimeout(open, 0)); map.setView(ll, 9); }
      else { map.setView(ll, 9); open(); }
      $("map").scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return li;
  }

  function groupsFor(sensors) {
    if (groupBy === "zone") {
      const zones = lastData?.zones || [];
      const known = new Set(zones.map((z) => z.key));
      const g = zones.map((z) => [`z:${z.key}`, `${z.name} (${Math.abs(z.north)}°–${Math.abs(z.south)}°S)`,
        sensors.filter((s) => s.zone === z.key)]);
      const rest = sensors.filter((s) => !known.has(s.zone));
      if (rest.length) g.push(["z:otros", "Sin posición", rest]);
      return g;
    }
    const known = new Set(CATEGORIES.map(([k]) => k));
    return CATEGORIES.map(([key, label]) => [`c:${key}`, label,
      sensors.filter((s) => (known.has(s.category) ? s.category : "otros") === key)]);
  }

  function drawList(sensors, staleH) {
    const root = $("list"); root.replaceChildren();
    for (const [key, label, items] of groupsFor(sensors)) {
      if (!items.length) continue;
      // de norte a sur; los sin datos al final
      items.sort((a, b) => (a.latest ? 0 : 1) - (b.latest ? 0 : 1) || (b.lat ?? -99) - (a.lat ?? -99) || a.name.localeCompare(b.name, "es", { numeric: true }));
      const recent = items.filter((s) => s.latest && !isStale(s, staleH));
      const live = recent.filter((s) => has(s.latest));

      const det = el("details", "group"); det.open = openGroups.has(key);
      det.addEventListener("toggle", () => (det.open ? openGroups.add(key) : openGroups.delete(key)));

      const sum = el("summary");
      const bar = el("span", "g-bar");
      const text = el("span", "g-text");
      const n = items.length;
      const m = label.match(/^(.*?)\s*\((.{13,})\)$/);
      text.append(el("span", "g-title", m ? m[1] : label));
      if (m) text.append(el("span", "g-sub", m[2]));
      text.append(
        el("span", "g-meta", `${n} ${n === 1 ? "sensor" : "sensores"} · ${recent.length} ${recent.length === 1 ? "reciente" : "recientes"}`));
      const range = el("span", "g-range");
      if (live.length) {
        const vs = live.map((s) => val(s.latest));
        const lo = Math.min(...vs), hi = Math.max(...vs);
        range.textContent = lo === hi ? `${fmt(lo)} °C` : `${fmt(lo)} a ${fmt(hi)} °C`;
        if (!isAnom()) range.textContent = range.textContent.replace(" a ", "–");
        bar.style.background = `linear-gradient(180deg, ${color(hi)}, ${color(lo)})`;
      } else { range.textContent = "—"; range.classList.add("none"); }
      sum.append(bar, text, range);
      sum.insertAdjacentHTML("beforeend", CHEVRON);

      const ul = el("ul", "rows");
      for (const s of items) ul.append(row(s, staleH));
      det.append(sum, ul);
      root.append(det);
    }
  }

  // ── resumen por macrozona ──
  function drawSummary(d) {
    const minLon = Number.isFinite(d.zoneAverageMinLon) ? d.zoneAverageMinLon : -180;
    const recent = d.sensors.filter((s) => s.latest && !isStale(s, d.staleAfterHours));
    const root = $("zones"); root.replaceChildren();
    for (const z of d.zones || []) {
      const live = recent.filter((s) => s.zone === z.key && has(s.latest) && s.lon >= minLon);
      const tile = el("button", "zone");
      tile.type = "button";
      const big = el("div", "z-val");
      const meta = el("div", "z-meta");
      if (live.length) {
        const vs = live.map((s) => val(s.latest));
        const avg = vs.reduce((a, b) => a + b, 0) / vs.length;
        big.textContent = fmt(avg);
        big.append(el("small", null, "°C"));
        tile.style.setProperty("--zc", color(avg));
        const lo = Math.min(...vs), hi = Math.max(...vs);
        meta.textContent = `${live.length} ${live.length === 1 ? "sensor" : "sensores"}` + (live.length > 1 ? ` · ${fmt(lo)} a ${fmt(hi)}` : "");
      } else {
        big.textContent = "—"; meta.textContent = "sin lecturas recientes"; tile.classList.add("empty");
      }
      tile.append(el("div", "z-name", z.name), big, meta);
      tile.addEventListener("click", () => {
        map.fitBounds([[z.south, z.west ?? -77], [z.north, z.east ?? -69]]);
        $("map").scrollIntoView({ behavior: "smooth", block: "center" });
      });
      root.append(tile);
    }
    $("lbl").textContent = isAnom() ? "Anomalía media por zona" : "Promedio por zona";
    $("zonenote").textContent = minLon > -180
      ? `Promedio de los sensores con lectura reciente al este de ${Math.abs(minLon)}°W. Toca una zona para verla en el mapa.`
      : "Promedio de los sensores con lectura reciente en cada zona. Toca una zona para verla en el mapa.";
    $("climnote").hidden = !isAnom();
    if (isAnom()) $("climnote").textContent = d.climatology.gridOnly
      ? `Anomalía = última medición − climatología ${d.climatology.name} ${d.climatology.period} para esa fecha (celda de 0,25° más cercana). En bahías y fiordos la diferencia incluye efectos locales que la grilla no resuelve.`
      : `Anomalía respecto de la climatología ${d.climatology.name} ${d.climatology.period}. Plataformas móviles: anomalía aproximada (grilla 0,25°).`;
    $("updated").textContent = `Actualizado ${localTime(d.generatedAt)} (hora de Chile)`;
    $("count").textContent = `${recent.length} de ${d.sensors.length} sensores reportando`;
    const errs = d.errors || [];
    $("errors").hidden = !errs.length;
    $("errors").textContent = errs.join(" · ");
  }

  // ── selectores ──
  function drawToggles() {
    const avail = anomOn();
    $("modes").hidden = !lastData?.features?.anomaly;
    for (const b of document.querySelectorAll(".modes button")) {
      b.setAttribute("aria-pressed", b.dataset.mode === (isAnom() ? "anom" : "temp"));
      if (b.dataset.mode === "anom") {
        b.disabled = !avail;
        b.title = avail ? "" : "La climatología aún no está disponible";
      }
    }
    for (const b of document.querySelectorAll(".groupby button")) b.setAttribute("aria-pressed", b.dataset.group === groupBy);
  }
  for (const b of document.querySelectorAll(".modes button")) {
    b.addEventListener("click", () => {
      mode = b.dataset.mode;
      try { localStorage.setItem("tsmantartica-mode", mode); } catch {}
      render();
    });
  }
  for (const b of document.querySelectorAll(".groupby button")) {
    b.addEventListener("click", () => {
      groupBy = b.dataset.group;
      try { localStorage.setItem("tsmantartica-group", groupBy); } catch {}
      render();
    });
  }

  function render() {
    const d = lastData; if (!d) return;
    initMap(d.region);
    drawToggles();
    drawLegend();
    drawSummary(d);
    drawMap(d.sensors, d.staleAfterHours);
    drawList(d.sensors, d.staleAfterHours);
  }

  async function load() {
    $("refresh").classList.add("spin");
    try {
      const res = await fetch(`${API}?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      lastData = await res.json();
      render();
    } catch (e) {
      console.log("No se pudieron cargar los datos:", e);
      $("errors").hidden = false;
      $("errors").textContent = lastData
        ? "No se pudo actualizar en este momento; se muestran los últimos datos cargados."
        : "Los datos no están disponibles en este momento. Intenta de nuevo en unos minutos.";
    } finally {
      $("refresh").classList.remove("spin");
    }
  }

  $("refresh").addEventListener("click", load);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  setInterval(() => { if (!document.hidden) load(); }, REFRESH_MS);
  load();
})();
