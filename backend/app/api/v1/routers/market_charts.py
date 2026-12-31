"""Market Insights map-chart and Deal Finder investment-ranking endpoints.

Endpoints:
  - GET /api/v1/counties/map-points
  - GET /api/v1/counties/natural-breaks
  - GET /api/v1/counties/price-surface
  - GET /api/v1/counties/investment-ranking

Note: ``shapely`` and ``geopandas`` are DEV-ONLY dependencies and are NOT
imported anywhere in this module. Point-in-polygon masking for the price
surface uses a pure-numpy ray-casting test over the cached GeoJSON polygons.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd
from fastapi import APIRouter, Query, Request

from app.core.exceptions import AppError
from app.core.logging import get_logger
from app.schemas.canonical import (
    INVESTMENT_DEFAULT_WEIGHTS,
    MAJOR_CITIES,
    PROPERTY_TYPES,
    SMOOTH_H_CANDIDATES_KM,
)
from app.schemas.market_charts import (
    CityPoint,
    InvestmentCountyRow,
    InvestmentRankingResponse,
    InvestmentScores,
    MapListingPoint,
    MapPointsResponse,
    NaturalBreakClass,
    NaturalBreaksResponse,
    PriceSurfaceResponse,
    SurfaceBounds,
)
from app.services.county_summary import (
    canonical_prop_type_or_none,
    min_county_n_from_manifest,
    summarize_frame_by_county,
)
from app.services.suspect_gate import compute_suspect_columns

router = APIRouter(tags=["market-charts"])
logger = get_logger("app.market_charts")

# Notebook 2 Cell 3.4 constants (exact port).
KM_PER_DEG_LAT = 110.574
KM_PER_DEG_LON = 111.320

SURFACE_LON_MIN = 33.8
SURFACE_LON_MAX = 42.0
SURFACE_LAT_MIN = -5.0
SURFACE_LAT_MAX = 5.0
SURFACE_WIDTH = 250
SURFACE_HEIGHT = 300
SURFACE_CHUNK_ROWS = 25

MAX_JENKS_CLASSES = 5

# Process-level cache keyed by (id(listings_df), prop_type_key, id(geojson_dict)).
_SURFACE_CACHE: dict[tuple[int, str, int], PriceSurfaceResponse] = {}


# ---------------------------------------------------------------------------
# Pure helper functions (imported directly by backend/tests/test_market_charts.py)
# ---------------------------------------------------------------------------


def _validate_prop_type(prop_type: str | None) -> str | None:
    canonical = canonical_prop_type_or_none(prop_type)
    if prop_type is not None and canonical is None:
        raise AppError(
            code="VALIDATION_ERROR",
            message=(
                f"prop_type must be one of {PROPERTY_TYPES} (case-insensitive "
                f"exact match), got {prop_type!r}."
            ),
            status_code=422,
            details={"allowed": PROPERTY_TYPES},
        )
    return canonical


def _finite_float_or_none(v: Any) -> float | None:
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _clean_str_or_none(v: Any) -> str | None:
    if v is None:
        return None
    try:
        if pd.isna(v):
            return None
    except (TypeError, ValueError):
        pass
    s = str(v)
    return s if s != "" else None


def filter_map_listings(
    df: pd.DataFrame, canonical_prop_type: str | None
) -> tuple[pd.DataFrame, int, int]:
    """Filter ``listings_scored_df`` for the map endpoints.

    Excludes rows with:
      - non-matching ``prop_type`` (when filter is set)
      - missing / non-finite ``latitude`` or ``longitude``
      - missing / non-finite / non-positive ``listed_price_per_acre_ksh``
      - ``data_quality_flag == True``
      - ``is_suspect == True`` (via ``compute_suspect_columns``)

    Returns ``(clean_df, n_used, n_excluded)`` where counts are computed
    within the selected property-type subset.
    """
    scoped = df
    if canonical_prop_type is not None:
        mask_pt = df["prop_type"].fillna("").str.lower() == canonical_prop_type.lower()
        scoped = df.loc[mask_pt]

    if len(scoped) == 0:
        return scoped.copy(), 0, 0

    with_suspect = compute_suspect_columns(scoped)
    lat = pd.to_numeric(with_suspect.get("latitude"), errors="coerce").to_numpy(dtype=float)
    lon = pd.to_numeric(with_suspect.get("longitude"), errors="coerce").to_numpy(dtype=float)
    price = pd.to_numeric(
        with_suspect.get("listed_price_per_acre_ksh"), errors="coerce"
    ).to_numpy(dtype=float)
    dqf = (
        with_suspect["data_quality_flag"].fillna(False).astype(bool).to_numpy()
        if "data_quality_flag" in with_suspect.columns
        else np.zeros(len(with_suspect), dtype=bool)
    )
    suspect = with_suspect["is_suspect"].fillna(False).astype(bool).to_numpy()

    keep = (
        np.isfinite(lat)
        & np.isfinite(lon)
        & np.isfinite(price)
        & (price > 0)
        & (~dqf)
        & (~suspect)
    )
    clean = with_suspect.loc[keep].copy()
    n_used = int(keep.sum())
    n_excluded = int(len(with_suspect) - n_used)
    return clean, n_used, n_excluded


def fisher_jenks_breaks(
    values: list[float] | np.ndarray, max_classes: int = MAX_JENKS_CLASSES
) -> list[dict[str, float | int]]:
    """Compute Fisher-Jenks natural breaks in pure numpy (dynamic programming).

    Handles fewer than 2 values and duplicate medians without crashing.
    Returns ``[{index, lower, upper}, ...]`` sorted ascending.
    """
    arr = np.asarray(values, dtype=float)
    arr = arr[np.isfinite(arr)]
    n = int(arr.size)
    if n < 2:
        return []

    arr = np.sort(arr)
    unique_vals = np.unique(arr)
    if unique_vals.size == 1:
        v = float(unique_vals[0])
        return [{"index": 0, "lower": v, "upper": v}]

    k = min(max_classes, int(unique_vals.size))
    if k == 1:
        return [{"index": 0, "lower": float(arr[0]), "upper": float(arr[-1])}]

    # Standard Fisher-Jenks DP tables (1-indexed style via size n+1, k+1).
    # lower_class_limits[i, j]: start index (1-based) of class j ending at i.
    # variance_combinations[i, j]: min sum of squared deviations for 1..i in j classes.
    mat1 = np.zeros((n + 1, k + 1), dtype=int)
    mat2 = np.full((n + 1, k + 1), np.inf, dtype=float)

    for j in range(1, k + 1):
        mat1[1, j] = 1
        mat2[1, j] = 0.0

    # Prefix sums for O(1) segment SSE.
    prefix_s1 = np.zeros(n + 1, dtype=float)
    prefix_s2 = np.zeros(n + 1, dtype=float)
    prefix_s1[1:] = np.cumsum(arr)
    prefix_s2[1:] = np.cumsum(arr * arr)

    for i in range(2, n + 1):
        mat1[i, 1] = 1
        cnt = float(i)
        s1 = prefix_s1[i]
        s2 = prefix_s2[i]
        mat2[i, 1] = max(0.0, s2 - (s1 * s1) / cnt)

    for i in range(2, n + 1):
        for j in range(2, min(i, k) + 1):
            best_v = np.inf
            best_m = j
            # Candidate start index m of class j (1-based, m in [j..i]).
            for m in range(j, i + 1):
                cnt = float(i - m + 1)
                s1 = prefix_s1[i] - prefix_s1[m - 1]
                s2 = prefix_s2[i] - prefix_s2[m - 1]
                seg_var = max(0.0, s2 - (s1 * s1) / cnt)
                cand = mat2[m - 1, j - 1] + seg_var
                if cand < best_v:
                    best_v = cand
                    best_m = m
            mat2[i, j] = best_v
            mat1[i, j] = best_m

    # Backtrack class boundaries.
    class_ends: list[int] = [0] * k
    idx = n
    for j in range(k, 0, -1):
        class_ends[j - 1] = idx
        idx = mat1[idx, j] - 1

    breaks: list[dict[str, float | int]] = []
    start_pos = 0
    for c_idx in range(k):
        end_pos = class_ends[c_idx] - 1  # inclusive 0-based
        lower = float(arr[start_pos])
        upper = float(arr[end_pos])
        breaks.append({"index": c_idx, "lower": lower, "upper": upper})
        start_pos = end_pos + 1

    # Merge any degenerate zero-width duplicates created by ties? Keep raw
    # monotone edges so every class has lower <= upper and contiguous bounds.
    for i in range(1, len(breaks)):
        breaks[i]["lower"] = breaks[i - 1]["upper"]

    return breaks


def sq_dist_km(
    lat_g: np.ndarray, lon_g: np.ndarray, lat_p: np.ndarray, lon_p: np.ndarray
) -> np.ndarray:
    """Port of Notebook 2 Cell 3.4 ``sq_dist_km`` (squared distance in km²)."""
    cos_lat = np.cos(np.deg2rad(0.5 * (lat_g[..., None] + lat_p[None, :])))
    dx = (lon_g[..., None] - lon_p[None, :]) * KM_PER_DEG_LON * cos_lat
    dy = (lat_g[..., None] - lat_p[None, :]) * KM_PER_DEG_LAT
    return dx * dx + dy * dy


def smoothstep(t: np.ndarray) -> np.ndarray:
    """Port of Notebook 2 Cell 3.4 ``smoothstep``."""
    tc = np.clip(t, 0.0, 1.0)
    return tc * tc * (3.0 - 2.0 * tc)


def select_bandwidth_loo(
    lats: np.ndarray,
    lons: np.ndarray,
    logp: np.ndarray,
    candidates_km: tuple[int, ...] = SMOOTH_H_CANDIDATES_KM,
) -> tuple[float, float]:
    """Select Gaussian-kernel bandwidth ``h`` via leave-one-out CV.

    Returns ``(h_km, s_ref)`` where ``s_ref`` is the 25th percentile of
    leave-one-out total kernel weights at the listing locations.
    """
    d2_oo = sq_dist_km(lats, lons, lats, lons)
    best_h = float(candidates_km[0])
    best_rmse = float("inf")
    best_s_ref = 1e-6

    for h in candidates_km:
        hf = float(h)
        w = np.exp(-d2_oo / (2.0 * hf * hf))
        np.fill_diagonal(w, 0.0)
        row_sum = w.sum(axis=1)
        pred = (w @ logp) / np.maximum(row_sum, 1e-12)
        rmse = float(np.sqrt(np.mean((pred - logp) ** 2)))
        if rmse < best_rmse:
            best_rmse = rmse
            best_h = hf
            best_s_ref = max(float(np.percentile(row_sum, 25)), 1e-6)

    return best_h, best_s_ref


def _point_in_ring(
    px: np.ndarray, py: np.ndarray, ring: np.ndarray
) -> np.ndarray:
    """Pure-numpy ray-casting point-in-ring test for flattened arrays."""
    inside = np.zeros(px.shape, dtype=bool)
    x1 = ring[:-1, 0]
    y1 = ring[:-1, 1]
    x2 = ring[1:, 0]
    y2 = ring[1:, 1]

    # Bounding-box quick reject for the entire ring.
    rminx, rmaxx = float(ring[:, 0].min()), float(ring[:, 0].max())
    rminy, rmaxy = float(ring[:, 1].min()), float(ring[:, 1].max())
    cand_idx = np.nonzero((px >= rminx) & (px <= rmaxx) & (py >= rminy) & (py <= rmaxy))[0]
    if cand_idx.size == 0:
        return inside

    cx = px[cand_idx]
    cy = py[cand_idx]
    c_in = np.zeros(cx.shape, dtype=bool)

    for j in range(x1.size):
        ya, yb = y1[j], y2[j]
        xa, xb = x1[j], x2[j]
        if ya == yb:
            continue
        cond_y = (ya > cy) != (yb > cy)
        if not np.any(cond_y):
            continue
        x_int = (xb - xa) * (cy[cond_y] - ya) / (yb - ya) + xa
        c_in[cond_y] ^= cx[cond_y] < x_int

    inside[cand_idx] = c_in
    return inside


def points_in_geojson_mask(
    glon: np.ndarray, glat: np.ndarray, geojson_dict: dict[str, Any] | None
) -> np.ndarray:
    """Return boolean mask of grid cells falling inside any county polygon."""
    if not geojson_dict:
        return np.ones(glon.shape, dtype=bool)

    px = glon.ravel()
    py = glat.ravel()
    inside = np.zeros(px.shape, dtype=bool)

    for feat in geojson_dict.get("features", []):
        geom = feat.get("geometry") or {}
        gtype = geom.get("type")
        coords = geom.get("coordinates") or []
        polygons = [coords] if gtype == "Polygon" else coords if gtype == "MultiPolygon" else []
        for poly in polygons:
            if not poly:
                continue
            outer = np.asarray(poly[0], dtype=float)
            if outer.ndim != 2 or outer.shape[0] < 4:
                continue
            in_poly = _point_in_ring(px, py, outer)
            if np.any(in_poly) and len(poly) > 1:
                for hole_raw in poly[1:]:
                    hole = np.asarray(hole_raw, dtype=float)
                    if hole.ndim == 2 and hole.shape[0] >= 4:
                        in_poly &= ~_point_in_ring(px, py, hole)
            inside |= in_poly

    return inside.reshape(glon.shape)


def compute_gaussian_surface_grid(
    lats: np.ndarray,
    lons: np.ndarray,
    prices: np.ndarray,
    *,
    width: int = SURFACE_WIDTH,
    height: int = SURFACE_HEIGHT,
    lon_bounds: tuple[float, float] = (SURFACE_LON_MIN, SURFACE_LON_MAX),
    lat_bounds: tuple[float, float] = (SURFACE_LAT_MIN, SURFACE_LAT_MAX),
    candidates_km: tuple[int, ...] = SMOOTH_H_CANDIDATES_KM,
    chunk_rows: int = SURFACE_CHUNK_ROWS,
    geojson_dict: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute the Gaussian-kernel smoothed log-price surface (north row first)."""
    logp = np.log(prices)
    h_km, s_ref = select_bandwidth_loo(lats, lons, logp, candidates_km=candidates_km)

    lon_grid = np.linspace(lon_bounds[0], lon_bounds[1], width)
    # North row first so index 0 is (north, west).
    lat_grid = np.linspace(lat_bounds[1], lat_bounds[0], height)
    glon, glat = np.meshgrid(lon_grid, lat_grid)

    z = np.full(glon.shape, np.nan, dtype=float)
    s = np.zeros(glon.shape, dtype=float)
    denom = 2.0 * h_km * h_km

    for r0 in range(0, height, chunk_rows):
        r1 = min(r0 + chunk_rows, height)
        wc = np.exp(-sq_dist_km(glat[r0:r1], glon[r0:r1], lats, lons) / denom)
        sc = wc.sum(axis=2)
        s[r0:r1, :] = sc
        with np.errstate(divide="ignore", invalid="ignore"):
            zc = np.where(sc > 0.0, (wc @ logp) / np.maximum(sc, 1e-300), np.nan)
        z[r0:r1, :] = zc

    alpha = smoothstep(s / s_ref)
    inside = points_in_geojson_mask(glon, glat, geojson_dict)

    exp_z = np.where(np.isfinite(z) & (s > 0.0), np.exp(np.clip(z, -20.0, 40.0)), np.nan)
    kenya_vals = exp_z[inside & np.isfinite(exp_z)]
    if kenya_vals.size > 0:
        vmin = float(np.percentile(kenya_vals, 5))
        vmax = float(np.percentile(kenya_vals, 95))
    else:
        vmin = vmax = None

    flat_exp = exp_z.ravel()
    values: list[int | None] = [
        int(round(float(v))) if math.isfinite(float(v)) else None for v in flat_exp
    ]
    flat_alpha = [round(float(a), 4) if math.isfinite(float(a)) else 0.0 for a in alpha.ravel()]

    return {
        "width": width,
        "height": height,
        "bounds": {
            "west": float(lon_bounds[0]),
            "south": float(lat_bounds[0]),
            "east": float(lon_bounds[1]),
            "north": float(lat_bounds[1]),
        },
        "values": values,
        "alpha": flat_alpha,
        "vmin": vmin,
        "vmax": vmax,
        "h_km": h_km,
        "s_ref": s_ref,
    }


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@router.get("/counties/map-points", response_model=MapPointsResponse)
async def counties_map_points(
    request: Request,
    prop_type: str | None = Query(
        None,
        description="Optional canonical property-type filter (Land, Farm, Commercial).",
    ),
) -> MapPointsResponse:
    """Cleaned, geocoded listing points for the Spatial Distribution map."""
    canonical = _validate_prop_type(prop_type)
    app_exports = request.app.state.app_exports
    df = app_exports.require("listings_scored_df", "listings_scored.parquet")

    clean, n_used, n_excluded = filter_map_listings(df, canonical)
    cities = [CityPoint(**c) for c in MAJOR_CITIES]

    if n_used == 0:
        return MapPointsResponse(
            points=[],
            price_min=None,
            price_p05=None,
            price_p95=None,
            price_max=None,
            cities=cities,
            n_used=0,
            n_excluded=n_excluded,
        )

    prices = clean["listed_price_per_acre_ksh"].to_numpy(dtype=float)
    points = [
        MapListingPoint(
            listing_no=_clean_str_or_none(r.get("listing_no")),
            title=_clean_str_or_none(r.get("title")),
            county=_clean_str_or_none(r.get("county")),
            lat=float(r["latitude"]),
            lon=float(r["longitude"]),
            size_acres=_finite_float_or_none(r.get("size_acres")),
            price_per_acre_ksh=float(r["listed_price_per_acre_ksh"]),
            verdict=_clean_str_or_none(r.get("verdict")),
        )
        for _, r in clean.iterrows()
    ]

    return MapPointsResponse(
        points=points,
        price_min=float(np.min(prices)),
        price_p05=float(np.percentile(prices, 5)),
        price_p95=float(np.percentile(prices, 95)),
        price_max=float(np.max(prices)),
        cities=cities,
        n_used=n_used,
        n_excluded=n_excluded,
    )


@router.get("/counties/natural-breaks", response_model=NaturalBreaksResponse)
async def counties_natural_breaks(
    request: Request,
    prop_type: str | None = Query(
        None,
        description="Optional canonical property-type filter (Land, Farm, Commercial).",
    ),
) -> NaturalBreaksResponse:
    """Fisher-Jenks natural breaks (up to 5 classes) over eligible county medians."""
    canonical = _validate_prop_type(prop_type)
    app_exports = request.app.state.app_exports
    min_county_n = min_county_n_from_manifest(app_exports.manifest)

    if canonical is None:
        summary_df = app_exports.require("county_summary_df", "county_summary.csv")
        if min_county_n is not None:
            eligible_df = summary_df[
                pd.to_numeric(summary_df["n_listings"], errors="coerce") >= min_county_n
            ]
        else:
            eligible_df = summary_df
        medians_raw = pd.to_numeric(
            eligible_df["median_price_per_acre_ksh"], errors="coerce"
        ).to_numpy(dtype=float)
    else:
        scored_df = app_exports.require("listings_scored_df", "listings_scored.parquet")
        filtered = scored_df[scored_df["prop_type"].fillna("").str.lower() == canonical.lower()]
        agg = summarize_frame_by_county(filtered, min_county_n)
        eligible_df = agg[agg["n_listings"] >= min_county_n] if min_county_n is not None else agg
        medians_raw = pd.to_numeric(
            eligible_df["median_price_per_acre_ksh"], errors="coerce"
        ).to_numpy(dtype=float)

    medians = medians_raw[np.isfinite(medians_raw)]
    raw_breaks = fisher_jenks_breaks(medians, max_classes=MAX_JENKS_CLASSES)
    return NaturalBreaksResponse(
        breaks=[NaturalBreakClass(**b) for b in raw_breaks],
        min_county_n=min_county_n,
        n_eligible=int(medians.size),
    )


@router.get("/counties/price-surface", response_model=PriceSurfaceResponse)
async def counties_price_surface(
    request: Request,
    prop_type: str | None = Query(
        None,
        description="Optional canonical property-type filter (Land, Farm, Commercial).",
    ),
) -> PriceSurfaceResponse:
    """Gaussian-kernel smoothed log(price per acre) surface (Cell 3.4 port)."""
    canonical = _validate_prop_type(prop_type)
    app_exports = request.app.state.app_exports
    df = app_exports.require("listings_scored_df", "listings_scored.parquet")

    boundaries_idx = getattr(request.app.state, "county_boundaries_index", None)
    geojson_dict = (
        boundaries_idx.get_geojson_dict()
        if boundaries_idx is not None and getattr(boundaries_idx, "loaded", False)
        else None
    )

    cache_key = (id(df), canonical or "__all__", id(geojson_dict))
    cached = _SURFACE_CACHE.get(cache_key)
    if cached is not None:
        return cached

    clean, n_used, n_excluded = filter_map_listings(df, canonical)
    if n_used < 2:
        empty = PriceSurfaceResponse(
            width=0,
            height=0,
            bounds=SurfaceBounds(
                west=SURFACE_LON_MIN,
                south=SURFACE_LAT_MIN,
                east=SURFACE_LON_MAX,
                north=SURFACE_LAT_MAX,
            ),
            values=[],
            alpha=[],
            vmin=None,
            vmax=None,
            h_km=None,
            s_ref=None,
            n_used=n_used,
            n_excluded=n_excluded,
        )
        _SURFACE_CACHE[cache_key] = empty
        return empty

    lats = clean["latitude"].to_numpy(dtype=float)
    lons = clean["longitude"].to_numpy(dtype=float)
    prices = clean["listed_price_per_acre_ksh"].to_numpy(dtype=float)

    surface = compute_gaussian_surface_grid(
        lats,
        lons,
        prices,
        width=SURFACE_WIDTH,
        height=SURFACE_HEIGHT,
        lon_bounds=(SURFACE_LON_MIN, SURFACE_LON_MAX),
        lat_bounds=(SURFACE_LAT_MIN, SURFACE_LAT_MAX),
        candidates_km=SMOOTH_H_CANDIDATES_KM,
        chunk_rows=SURFACE_CHUNK_ROWS,
        geojson_dict=geojson_dict,
    )

    resp = PriceSurfaceResponse(
        width=surface["width"],
        height=surface["height"],
        bounds=SurfaceBounds(**surface["bounds"]),
        values=surface["values"],
        alpha=surface["alpha"],
        vmin=surface["vmin"],
        vmax=surface["vmax"],
        h_km=surface["h_km"],
        s_ref=surface["s_ref"],
        n_used=n_used,
        n_excluded=n_excluded,
    )
    _SURFACE_CACHE[cache_key] = resp
    return resp


def _norm_series(s: np.ndarray) -> np.ndarray:
    """Min-max normalise over eligible counties: (s - min) / (max - min + 1e-9)."""
    smin = float(np.min(s))
    smax = float(np.max(s))
    return (s - smin) / (smax - smin + 1e-9)


@router.get("/counties/investment-ranking", response_model=InvestmentRankingResponse)
async def counties_investment_ranking(request: Request) -> InvestmentRankingResponse:
    """Illustrative multi-dimension county investment ranking (Prompt 2)."""
    app_exports = request.app.state.app_exports
    inv_df = app_exports.require(
        "county_investment_scores_df", "county_investment_scores.csv"
    )
    min_county_n = min_county_n_from_manifest(app_exports.manifest)

    required_cols = [
        "county",
        "n_listings",
        "median_price_per_acre_ksh",
        "mean_amenities",
        "mean_accessibility",
        "mean_infrastructure",
        "mean_reference_city_dist_km",
    ]
    missing = [c for c in required_cols if c not in inv_df.columns]
    if missing:
        raise AppError(
            code="DATA_UNAVAILABLE",
            message=(
                f"county_investment_scores.csv is missing required columns: {missing}."
            ),
            status_code=503,
            details={"missing_columns": missing},
        )

    work = inv_df.copy()
    for col in required_cols[1:]:
        work[col] = pd.to_numeric(work[col], errors="coerce")

    finite_mask = np.isfinite(work["median_price_per_acre_ksh"].to_numpy(dtype=float)) & (
        work["median_price_per_acre_ksh"].to_numpy(dtype=float) > 0
    )
    for col in required_cols[3:]:
        finite_mask &= np.isfinite(work[col].to_numpy(dtype=float))

    if min_county_n is not None:
        finite_mask &= work["n_listings"].to_numpy(dtype=float) >= float(min_county_n)

    eligible = work.loc[finite_mask].reset_index(drop=True)
    weights = dict(INVESTMENT_DEFAULT_WEIGHTS)

    if len(eligible) == 0:
        return InvestmentRankingResponse(
            weights=weights,
            min_county_n=min_county_n,
            counties=[],
        )

    median_ppa = eligible["median_price_per_acre_ksh"].to_numpy(dtype=float)
    afford = _norm_series(1.0 / median_ppa)
    amen = _norm_series(eligible["mean_amenities"].to_numpy(dtype=float))
    access = _norm_series(eligible["mean_accessibility"].to_numpy(dtype=float))
    infra = _norm_series(eligible["mean_infrastructure"].to_numpy(dtype=float))
    prox = _norm_series(1.0 / (eligible["mean_reference_city_dist_km"].to_numpy(dtype=float) + 1.0))

    composite = (
        weights["affordability"] * afford
        + weights["amenities"] * amen
        + weights["accessibility"] * access
        + weights["infrastructure"] * infra
        + weights["proximity"] * prox
    )

    order = np.argsort(-composite, kind="stable")
    rows: list[InvestmentCountyRow] = []
    for rank, idx in enumerate(order, start=1):
        r = eligible.iloc[int(idx)]
        rows.append(
            InvestmentCountyRow(
                county=str(r["county"]),
                n_listings=int(r["n_listings"]),
                median_price_per_acre_ksh=float(median_ppa[idx]),
                scores=InvestmentScores(
                    affordability=float(np.clip(afford[idx], 0.0, 1.0)),
                    amenities=float(np.clip(amen[idx], 0.0, 1.0)),
                    accessibility=float(np.clip(access[idx], 0.0, 1.0)),
                    infrastructure=float(np.clip(infra[idx], 0.0, 1.0)),
                    proximity=float(np.clip(prox[idx], 0.0, 1.0)),
                ),
                composite=float(composite[idx]),
                rank=rank,
            )
        )

    return InvestmentRankingResponse(
        weights=weights,
        min_county_n=min_county_n,
        counties=rows,
    )
