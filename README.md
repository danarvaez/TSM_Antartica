# COPAS TSM Antártica

Sitio web para celular que muestra la **última temperatura superficial del mar (TSM) medida in situ** en el Paso Drake, las islas Shetland del Sur y la Península Antártica (56–72°S, 50–90°W): estaciones del SHOA en las bases Prat y O'Higgins, boyas de deriva, flotadores Argo y buques (GTS). Incluye un promedio por zona (Paso Drake, Shetland del Sur, Península Antártica), un mapa con batimetría GEBCO, una lista por fuente o por zona con la tendencia reciente y el modo **Anomalía** respecto de una climatología OISST de meses neutros (sin El Niño ni La Niña). Se publica con GitHub Pages y se actualiza con GitHub Actions.

Es una copia adaptada de COPAS TSM Chile (mismo código y misma estructura).

```
public/                                 la página (index.html con los estilos, app.js, logos, icono)
lib/sources.mjs                         descarga y normaliza cada fuente
lib/climatology.mjs                     anomalías respecto de la climatología
scripts/build-data.mjs                  genera public/data/sst.json
scripts/oisst-antartica-climatology.py  calcula la climatología OISST de meses neutros (una vez)
scripts/convert-oisst-climatology.py    la convierte al JSON que usa el sitio
climatology/                            climatología (NetCDF y JSON)
sensors.config.mjs                      configuración: área, zonas, fuentes
.github/workflows/pages.yml             actualiza los datos y publica el sitio
server.mjs                              para probar en el computador
```

## Publicarlo (una sola vez)

1. Crea en GitHub un repositorio **público** llamado `COPAS_TSM_Antartica` y sube todos los archivos (incluida la carpeta `climatology/`). Si el explorador oculta la carpeta `.github`, créala con "Add file → Create new file" escribiendo `.github/workflows/pages.yml`.
2. **Settings → Pages → Source: GitHub Actions**.
3. **Actions → "Actualizar y publicar TSM Antartica" → Run workflow**. El sitio queda en `https://danarvaez.github.io/COPAS_TSM_Antartica/`.
4. (Recomendado) En cron-job.org, igual que en TSM Chile, un disparo cada 30 min con POST a
   `https://api.github.com/repos/danarvaez/COPAS_TSM_Antartica/actions/workflows/pages.yml/dispatches`
   con cuerpo `{"ref":"main"}` y un token fine-grained de este repositorio (permiso Actions: Read and write).

No necesita Secrets: no hay boyas COPAS en la Antártica (`sofar.enabled: false`). Si algún día se instala una, se activa en `sensors.config.mjs` y se agregan `SOFAR_TOKEN` y `SOFAR_SPOTTERS` como en TSM Chile.

## Fuentes (verificadas el 18-dic-2026)

| Categoría | Fuente | Gris después de |
|---|---|---|
| Estaciones SHOA | Lista `tsm_estaciones.json` + servicio del visualizador www.shoa.cl/temp/. En el área hay dos: Base Naval Capitán Arturo Prat (`PRAT`, isla Greenwich) y Base General Bernardo O'Higgins (`OHIG`). `DATO` en milésimas de °C, `FECHA` en UTC. | 6 h |
| Deriva, Argo, buques, boyas fondeadas | ERDDAP NOAA OSMC `OSMC_30day`, 56–72°S, 50–90°W, último dato de cada plataforma (`orderByMax`) | 1 día / 11 días / 2 días / 1 día |

Notas:
- **Ceros del SHOA:** en el servicio del SHOA `DATO = 0` significa "sin dato", pero en la Antártica 0,000 °C es una lectura real (la estación Prat pasa por −0,1, 0, +0,1 °C). Con `shoa.zeroNear: 0.5` un tramo de ceros se conserva cuando las lecturas que lo rodean están entre −0,5 y +0,5 °C; si no, se descarta como "sin dato".
- El 18-dic-2026 la estación O'Higgins devolvía un error del servidor del SHOA; la página muestra "Sin datos del SHOA en este momento" para esa estación.
- Rango válido: SHOA −2,5 a 10 °C, GTS −2,5 a 15 °C (el agua de mar se congela a ~−1,9 °C).
- OSMC también tiene `ICE BUOYS` (boyas sobre el hielo); no se incluyen porque su "sst" no siempre es agua de mar.
- Si una fuente no responde, la página muestra un aviso simple y los últimos datos publicados de esa fuente.
- Los números de serie e IDs de plataforma no se publican: los sensores se llaman "Boya de deriva 1", "Buque VOS 2", etc.

## Zonas

Definidas en `sensors.config.mjs` (`zones`): Paso Drake 56–61°S, Shetland del Sur 61–64°S, Península Antártica 64–72°S. El promedio usa todos los sensores con dato reciente de cada zona.

## Modo Anomalía (climatología OISST, meses neutros)

- `scripts/oisst-antartica-climatology.py` descarga OISST v2.1 diario (NOAA, copia en AWS Open Data) para 56–72°S, 50–90°W, calcula la media de cada mes de 1982 a 2025 y promedia solo los meses neutros: |RONI| < 0,5 en la temporada de 3 meses centrada en ese mes (RONI del CPC). Escribe `climatology/climatologia_mensual_OISST_neutros_Antartica_1982_2025.nc` con las mismas variables que el NetCDF de Chile.
- `scripts/convert-oisst-climatology.py` lo convierte a `climatology/oisst_neutros_antartica_1982_2025.json` (media + 3 armónicos por celda, con corrección por promediar un mes), igual que en TSM Chile.
- Anomalía = medición in situ − climatología de la celda de océano más cercana, para la fecha de la medición.
- Bajo hielo marino OISST usa una temperatura cercana a la de congelamiento, así que en zonas con hielo estacional (bahía Margarita, sur de la Península en invierno) la anomalía es solo aproximada.

## Probar en el computador

Node.js 22.9 o superior:

```bash
npm start                 # http://localhost:8080
```
