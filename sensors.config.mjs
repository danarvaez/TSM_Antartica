// ─────────────────────────────────────────────────────────────
//  COPAS TSM Antártica – configuración de fuentes
//  Área: Paso Drake, Shetland del Sur y Península Antártica, 56–72°S, 50–90°W
//  (sector del Territorio Chileno Antártico).
//  Los secretos (token de Sofar, números de serie de las boyas) van en
//  los Secrets de GitHub, NUNCA en este archivo (el repositorio es público).
// ─────────────────────────────────────────────────────────────

export default {
  // Área del mapa y recuadro general. [sur, oeste, norte, este]
  region: {
    name: "Antártica · 56°S a 72°S",
    bbox: [-72, -90, -56, -50],
  },

  // Macrozonas (por latitud) para el resumen y para agrupar la lista.
  // north/south en grados (negativos = sur). Se evalúan en orden.
  // west/east (opcional): recuadro que muestra el mapa al tocar la zona.
  zones: [
    { key: "drake",     name: "Paso Drake",          north: -56, south: -61, west: -72, east: -54 },   // Cabo de Hornos – Shetland del Sur
    { key: "shetland",  name: "Shetland del Sur",    north: -61, south: -64, west: -64, east: -54 },   // islas Rey Jorge, Greenwich, Decepción; estrecho de Bransfield
    { key: "peninsula", name: "Península Antártica", north: -64, south: -72, west: -78, east: -56 },   // costa oeste de la Península, bahía Margarita
  ],
  // El promedio de cada zona usa solo sensores al este de esta longitud (−180 = todos).
  zoneAverageMinLon: -180,

  // Modo "Anomalía" en la página (selector Temperatura | Anomalía).
  anomalyEnabled: true,
  // Climatología de referencia para la anomalía:
  //   "oisst" = climatología mensual OISST v2.1 1982–2025, solo meses neutros (sin El Niño ni La Niña)
  anomalyReference: "oisst",

  // ── Climatología OISST (años neutros) ───────────────────────────────────
  // Se genera UNA vez con scripts/oisst-antartica-climatology.py (descarga OISST diario de NOAA
  // en AWS, medias mensuales, meses neutros según RONI del CPC) y luego convert-oisst-climatology.py.
  // Grilla 0,25° en 56–72°S, 50–90°W. Bajo hielo marino OISST usa la temperatura de congelamiento,
  // así que cerca del hielo la anomalía es solo aproximada.
  oisst: {
    file: "climatology/oisst_neutros_antartica_1982_2025.json",
  },

  // Horas de historia para las líneas de tendencia.
  historyHours: 72,

  // Una lectura más antigua que esto se muestra en gris (si la fuente no define otro límite).
  staleAfterHours: 6,

  // ── Boyas COPAS (Sofar Spotters) ───────────────────────────
  // Token: secret SOFAR_TOKEN. Boyas: secret SOFAR_SPOTTERS con el formato
  //   Nombre1=SPOT-XXXXXX;Nombre2=SPOT-YYYYYY
  // No hay boyas COPAS en la Antártica: desactivado. Si se instala una, enabled: true y
  // agregarla al secret SOFAR_SPOTTERS de este repositorio.
  sofar: {
    enabled: false,
    autoDiscover: false,
    spotters: [],
  },

  // ── SHOA – Red Mareográfica Nacional (sensor de temperatura del agua) ──
  // Se toman TODAS las estaciones de la lista oficial del visualizador del SHOA
  // (tsm_estaciones.json) que estén dentro de `bbox`, salvo las de `exclude`.
  shoa: {
    enabled: true,
    bbox: [-72, -90, -56, -50],     // bases antárticas: PRAT (Base Prat) y OHIG (Base O'Higgins)
    exclude: [],
    historyHours: 48,
    staleAfterHours: 6,
    validRange: [-2.5, 10],         // °C – descarta valores imposibles (el agua de mar se congela a ~−1,9 °C)
    zeroNear: 0.5,                  // DATO = 0 es lectura real si las vecinas están a ±0,5 °C (ver lib/sources.mjs)
    concurrency: 3,                 // consultas simultáneas al servidor del SHOA (no sobrecargarlo)
  },

  // ── ERDDAP ────────────────────────────────────────────────
  erddap: [
    // GTS vía el ERDDAP de NOAA OSMC: último valor de TSM de cada plataforma en 56–72°S, 50–90°W.
    // Los tipos son los valores exactos de platform_type en OSMC_30day (verificados dic-2026;
    // existen variantes "(GENERIC)" además de los nombres de siempre).
    {
      name: "GTS",
      failLabel: "GTS (NOAA OSMC)",
      server: "https://osmc.noaa.gov/erddap",
      datasetId: "OSMC_30day",
      mode: "latestByPlatform",
      tempVar: "sst",
      groupVar: "platform_code",
      typeVar: "platform_type",
      orderByMax: true,               // el servidor entrega solo la última fila de cada plataforma
      types: {
        "DRIFTING BUOYS":                      { category: "gdp",    label: "Boya de deriva", source: "Global Drifter Program (GTS · NOAA OSMC)", staleAfterHours: 24 },
        "DRIFTING BUOYS (GENERIC)":            { category: "gdp",    label: "Boya de deriva", source: "Boya de deriva (GTS · NOAA OSMC)",         staleAfterHours: 24 },
        "PROFILING FLOATS AND GLIDERS":        { category: "argo",   label: "Flotador Argo",  source: "Argo (GTS · NOAA OSMC)",                   staleAfterHours: 24 * 11 },
        "VOLUNTEER OBSERVING SHIPS":           { category: "buques", label: "Buque VOS",      source: "Buque de observación voluntaria (GTS)",    staleAfterHours: 48 },
        "VOLUNTEER OBSERVING SHIPS (GENERIC)": { category: "buques", label: "Buque VOS",      source: "Buque de observación voluntaria (GTS)",    staleAfterHours: 48 },
        "SHIPS":                               { category: "buques", label: "Buque",          source: "Buque (GTS · NOAA OSMC)",                  staleAfterHours: 48 },
        "SHIPS (GENERIC)":                     { category: "buques", label: "Buque",          source: "Buque (GTS · NOAA OSMC)",                  staleAfterHours: 48 },
        "MOORED BUOYS":                        { category: "otros",  label: "Boya fondeada",  source: "Boya fondeada (GTS · NOAA OSMC)",          staleAfterHours: 24 },
        "MOORED BUOYS (GENERIC)":              { category: "otros",  label: "Boya fondeada",  source: "Boya fondeada (GTS · NOAA OSMC)",          staleAfterHours: 24 },
      },
      bbox: [-72, -90, -56, -50],
      validRange: [-2.5, 15],         // °C
      historyHours: 24 * 10,          // Argo perfila cada ~10 días
    },
    // FVON (embarcaciones pesqueras del Biobío) no opera en la Antártica: no se incluye.
  ],
};
