# Climatología mensual OISST v2.1 de meses neutros (sin El Niño ni La Niña) para la Antártica.
#
# Uso (una vez, en el computador; requiere numpy, netCDF4 y numcodecs; ~15 min y ~1,5 GB de descarga):
#   python scripts/oisst-antartica-climatology.py
#   python scripts/convert-oisst-climatology.py climatology/climatologia_mensual_OISST_neutros_Antartica_1982_2025.nc \
#          climatology/oisst_neutros_antartica_1982_2025.json
#
# Datos:
#   - OISST v2.1 diario (NOAA NCEI), copia oficial en AWS Open Data, formato Zarr:
#     https://noaa-cdr-sea-surface-temp-optimum-interpolation-pds.s3.amazonaws.com/data/v2.1/avhrr-zarr/
#     Cada día está en bloques de 180x180 celdas (45°x45°); 56-72°S, 50-90°W cae en un solo bloque.
#     Desde mayo de 2025 el Zarr no tiene datos y se usan los NetCDF diarios de la misma carpeta.
#   - RONI (Relative Oceanic Niño Index) del CPC/NOAA:
#     https://www.cpc.ncep.noaa.gov/data/indices/RONI.ascii.txt
#
# Método:
#   1. Media mensual de cada año 1982-2025 a partir de los datos diarios (celda 0,25°).
#   2. Un mes es "neutro" si el RONI de la temporada de 3 meses centrada en ese mes
#      (p. ej. enero -> DJF) cumple |RONI| < 0,5.
#   3. Climatología de cada mes = promedio de ese mes en los años neutros.
#   Bajo hielo marino OISST entrega la temperatura de congelamiento (~ -1,8 °C).
# Escribe climatology/climatologia_mensual_OISST_neutros_Antartica_1982_2025.nc
# (mismas variables que el NetCDF de Chile: sst_clim(mes, latitude, longitude), n_anios(mes)).
import calendar, os, sys, threading, urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np
import netCDF4
import numcodecs

BBOX = (-72.0, -90.0, -56.0, -50.0)          # sur, oeste, norte, este
YEARS = range(1982, 2026)
THRESHOLD = 0.5
ZARR = "https://noaa-cdr-sea-surface-temp-optimum-interpolation-pds.s3.amazonaws.com/data/v2.1/avhrr-zarr"
NC = "https://noaa-cdr-sea-surface-temp-optimum-interpolation-pds.s3.amazonaws.com/data/v2.1/avhrr"   # NetCDF diario (el Zarr termina en abr-2025)
RONI = "https://www.cpc.ncep.noaa.gov/data/indices/RONI.ascii.txt"
ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "climatology" / "cache"
OUT = ROOT / "climatology" / "climatologia_mensual_OISST_neutros_Antartica_1982_2025.nc"
CHUNK = 180

# grilla OISST: lat -89.875..89.875, lon 0.125..359.875 (0,25°)
lat_all = -89.875 + 0.25 * np.arange(720)
lon_all = 0.125 + 0.25 * np.arange(1440)
s, w, n, e = BBOX
ii = np.flatnonzero((lat_all >= s) & (lat_all <= n))
jj = np.flatnonzero(((lon_all - 360) >= w) & ((lon_all - 360) <= e))
chunks = sorted({(i // CHUNK, j // CHUNK) for i in (ii[0], ii[-1]) for j in (jj[0], jj[-1])})
ci = sorted({a for a, _ in chunks}); cj = sorted({b for _, b in chunks})
chunks = [(a, b) for a in range(ci[0], ci[-1] + 1) for b in range(cj[0], cj[-1] + 1)]
codec = numcodecs.Blosc()


def get(url):
    for k in range(6):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except Exception as err:  # reintenta salvo 404 (día sin archivo)
            if getattr(err, "code", 0) == 404:
                return None
            last = err
    raise last


LOCK = threading.Lock()  # netCDF4 no se puede usar desde varios hilos a la vez


def day(y, m, d):
    r = day_zarr(y, m, d)
    return r if r is not None else day_nc(y, m, d)


def day_nc(y, m, d):
    raw = get(f"{NC}/{y}{m:02d}/oisst-avhrr-v02r01.{y}{m:02d}{d:02d}.nc")
    if raw is None:
        return None
    with LOCK:
        ds = netCDF4.Dataset("dia.nc", memory=raw)
        x = np.ma.filled(ds["sst"][0, 0].astype(float), np.nan)
        ds.close()
    return x[ii[0]:ii[-1] + 1, jj[0]:jj[-1] + 1]


def day_zarr(y, m, d):
    a0, b0 = chunks[0]
    full = np.full(((ci[-1] - ci[0] + 1) * CHUNK, (cj[-1] - cj[0] + 1) * CHUNK), np.nan)
    for a, b in chunks:
        raw = get(f"{ZARR}/{y}/{m:02d}/oisst-avhrr-v02r01.{y}{m:02d}{d:02d}.zarr/sst/0.0.{a}.{b}")
        if raw is None:
            return None
        x = np.frombuffer(codec.decode(raw), dtype="<i2").reshape(CHUNK, CHUNK).astype(float)
        x[x == -999] = np.nan
        full[(a - a0) * CHUNK:(a - a0 + 1) * CHUNK, (b - b0) * CHUNK:(b - b0 + 1) * CHUNK] = x * 0.01
    return full[ii[0] - a0 * CHUNK: ii[-1] - a0 * CHUNK + 1, jj[0] - b0 * CHUNK: jj[-1] - b0 * CHUNK + 1]


def monthly(y):
    f = CACHE / f"oisst_antartica_{y}.npy"
    if f.exists():
        return np.load(f)
    res = np.full((12, len(ii), len(jj)), np.nan, np.float32)
    with ThreadPoolExecutor(16) as ex:
        for m in range(1, 13):
            days = [x for x in ex.map(lambda d: day(y, m, d), range(1, calendar.monthrange(y, m)[1] + 1)) if x is not None]
            if days:
                with np.errstate(all="ignore"):
                    res[m - 1] = np.nanmean(np.stack(days), axis=0)
    CACHE.mkdir(parents=True, exist_ok=True)
    np.save(f, res)
    print(y, "listo", flush=True)
    return res


def roni():
    seas = "DJF JFM FMA MAM AMJ MJJ JJA JAS ASO SON OND NDJ".split()
    out = {}
    with urllib.request.urlopen(RONI, timeout=60) as r:
        for line in r.read().decode().splitlines()[1:]:
            p = line.split()
            if len(p) == 3 and p[0] in seas:
                out[(int(p[1]), seas.index(p[0]) + 1)] = float(p[2])
    return out


idx = roni()
clim = np.zeros((12, len(ii), len(jj)))
count = np.zeros((12, len(ii), len(jj)))
n_years = [0] * 12
for y in YEARS:
    mm = monthly(y)
    for m in range(1, 13):
        v = idx.get((y, m))
        if v is None or abs(v) >= THRESHOLD:
            continue
        ok = np.isfinite(mm[m - 1])
        clim[m - 1][ok] += mm[m - 1][ok]
        count[m - 1][ok] += 1
        n_years[m - 1] += 1
with np.errstate(all="ignore"):
    clim = np.where(count > 0, clim / count, np.nan)
# celdas con hielo/tierra en algún mes: se exige que el mes tenga al menos la mitad de los años neutros
clim[count < 0.5 * np.array(n_years)[:, None, None]] = np.nan

OUT.parent.mkdir(parents=True, exist_ok=True)
d = netCDF4.Dataset(OUT, "w")
d.title = "Climatologia mensual OISST v2.1 de meses neutros (|RONI| < 0.5), 1982-2025, Antartica 56-72S 50-90W"
d.source = "NOAA OISST v2.1 diario (AWS Open Data); RONI de NOAA CPC"
d.createDimension("mes", 12); d.createDimension("latitude", len(ii)); d.createDimension("longitude", len(jj))
d.createVariable("mes", "i4", ("mes",))[:] = np.arange(1, 13)
d.createVariable("latitude", "f4", ("latitude",))[:] = lat_all[ii]
d.createVariable("longitude", "f4", ("longitude",))[:] = lon_all[jj] - 360
v = d.createVariable("sst_clim", "f4", ("mes", "latitude", "longitude"), fill_value=np.float32(np.nan))
v.units = "degC"; v[:] = clim
d.createVariable("n_anios", "i4", ("mes",))[:] = n_years
d.close()
print(f"{OUT}: años neutros por mes {n_years}; celdas con dato {int(np.isfinite(clim).all(axis=0).sum())} de {len(ii) * len(jj)}")
