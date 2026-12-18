# Convierte la climatología mensual OISST v2.1 (años neutros, NetCDF) al formato JSON
# que usa scripts/build-data.mjs para calcular anomalías (igual al de la grilla MUR).
#
# Uso (una vez, en el computador; requiere numpy y netCDF4):
#   python scripts/convert-oisst-climatology.py climatology/climatologia_mensual_OISST_neutros_Antartica_1982_2025.nc
# Escribe climatology/oisst_neutros_antartica_1982_2025.json (o la ruta dada como 2.º argumento)
#
# Método: en cada celda de 0,25° se ajusta media + 3 armónicos (anual, semestral, 4 meses)
# a las 12 medias mensuales (centradas a mitad de mes) y se corrige la atenuación de
# promediar un mes dividiendo por sinc(pi*k/12), igual que lib/climatology.mjs con MUR.
# Así la climatología varía suave día a día en vez de saltar el primer día de cada mes.
import json, sys, datetime as dt
from pathlib import Path
import numpy as np
import netCDF4

src = sys.argv[1] if len(sys.argv) > 1 else "climatology/climatologia_mensual_OISST_neutros_Antartica_1982_2025.nc"
out = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parent.parent / "climatology" / "oisst_neutros_antartica_1982_2025.json"
K = 3

d = netCDF4.Dataset(src)
lat = np.asarray(d["latitude"][:], float)
lon = np.asarray(d["longitude"][:], float)
sst = np.ma.filled(d["sst_clim"][:].astype(float), np.nan)      # (12, nLat, nLon)
n_years = [int(x) for x in d["n_anios"][:]]
if lat[0] > lat[-1]:
    lat, sst = lat[::-1], sst[:, ::-1, :]
if lon.max() > 180:
    raise SystemExit("Longitudes en 0-360: convertir a -180..180 antes")

# fracción del año de la mitad de cada mes (año no bisiesto), igual que yearFrac() en JS
y0 = dt.datetime(2001, 1, 1)
frac = []
for m in range(1, 13):
    a = dt.datetime(2001, m, 1)
    b = dt.datetime(2001 + (m == 12), m % 12 + 1, 1)
    frac.append(((a - y0) + (b - a) / 2) / dt.timedelta(days=365))
x = 2 * np.pi * np.array(frac)
B = np.column_stack([np.ones(12)] + [f(k * x) for k in range(1, K + 1) for f in (np.cos, np.sin)])
sinc = [np.sin(np.pi * k / 12) / (np.pi * k / 12) for k in range(1, K + 1)]

nLat, nLon = len(lat), len(lon)
Y = sst.reshape(12, -1)
ok = np.isfinite(Y).all(axis=0)
C, *_ = np.linalg.lstsq(B, Y[:, ok], rcond=None)                  # (7, nOk)
resid = Y[:, ok] - B @ C
for k in range(1, K + 1):
    C[2 * k - 1] /= sinc[k - 1]
    C[2 * k] /= sinc[k - 1]
coef = [None] * (nLat * nLon)
for idx, c in zip(np.flatnonzero(ok), C.T):
    coef[idx] = [round(float(v), 3) for v in c]

res = {
    "source": "OISST v2.1 (NOAA), climatología mensual de meses neutros según RONI (sin El Niño ni La Niña)",
    "shortName": "OISST v2.1 · años neutros",
    "startYear": 1982, "endYear": 2025,
    "createdAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "method": "media + 3 armónicos ajustados a las 12 medias mensuales, con corrección sinc",
    "yearsPerMonth": n_years,
    "sites": {},
    "grid": {"lat0": float(lat[0]), "dLat": float(lat[1] - lat[0]), "nLat": nLat,
             "lon0": float(lon[0]), "dLon": float(lon[1] - lon[0]), "nLon": nLon, "coef": coef},
}
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(res, ensure_ascii=False, separators=(",", ":")))
rms = np.sqrt((resid ** 2).mean(axis=0))
print(f"{out}: {int(ok.sum())} celdas de océano de {nLat * nLon}; "
      f"ajuste vs medias mensuales: rmse mediano {np.median(rms):.3f} °C, máximo {rms.max():.3f} °C")
