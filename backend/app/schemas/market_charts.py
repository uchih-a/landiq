"""Response schemas for the Market Insights map charts and Deal Finder
investment-ranking endpoints (Prompt 2).

Endpoints:
  - GET /api/v1/counties/map-points
  - GET /api/v1/counties/natural-breaks
  - GET /api/v1/counties/price-surface
  - GET /api/v1/counties/investment-ranking
"""

from __future__ import annotations

from pydantic import BaseModel, Field


class CityPoint(BaseModel):
    """A Kenyan reference city marker served from canonical constants."""

    name: str
    lat: float
    lon: float


class MapListingPoint(BaseModel):
    """One cleaned, geocoded listing for the Spatial Distribution map."""

    listing_no: str | None = None
    title: str | None = None
    county: str | None = None
    lat: float
    lon: float
    size_acres: float | None = None
    price_per_acre_ksh: float
    verdict: str | None = None


class MapPointsResponse(BaseModel):
    """GET /api/v1/counties/map-points response."""

    points: list[MapListingPoint]
    price_min: float | None = None
    price_p05: float | None = None
    price_p95: float | None = None
    price_max: float | None = None
    cities: list[CityPoint]
    n_used: int = Field(..., ge=0)
    n_excluded: int = Field(..., ge=0)


class NaturalBreakClass(BaseModel):
    """One Fisher-Jenks natural-breaks class interval (0 = lowest)."""

    index: int = Field(..., ge=0)
    lower: float
    upper: float


class NaturalBreaksResponse(BaseModel):
    """GET /api/v1/counties/natural-breaks response."""

    breaks: list[NaturalBreakClass]
    min_county_n: int | None = None
    n_eligible: int = Field(..., ge=0)


class SurfaceBounds(BaseModel):
    """Geographic bounding box of the smoothed price surface grid."""

    west: float
    south: float
    east: float
    north: float


class PriceSurfaceResponse(BaseModel):
    """GET /api/v1/counties/price-surface response.

    Values and alpha are flattened in row-major order, **north row first**,
    so index 0 is ``(lat=north, lon=west)`` and matches HTML canvas /
    MapLibre image-source coordinates directly.
    """

    width: int = Field(..., ge=0)
    height: int = Field(..., ge=0)
    bounds: SurfaceBounds
    values: list[int | None]
    alpha: list[float]
    vmin: float | None = None
    vmax: float | None = None
    h_km: float | None = None
    s_ref: float | None = None
    n_used: int = Field(..., ge=0)
    n_excluded: int = Field(..., ge=0)


class InvestmentScores(BaseModel):
    """Normalised (0..1) per-dimension scores for one county."""

    affordability: float = Field(..., ge=0.0, le=1.0)
    amenities: float = Field(..., ge=0.0, le=1.0)
    accessibility: float = Field(..., ge=0.0, le=1.0)
    infrastructure: float = Field(..., ge=0.0, le=1.0)
    proximity: float = Field(..., ge=0.0, le=1.0)


class InvestmentCountyRow(BaseModel):
    """One eligible county in the investment-ranking response."""

    county: str
    n_listings: int = Field(..., ge=0)
    median_price_per_acre_ksh: float
    scores: InvestmentScores
    composite: float
    rank: int = Field(..., ge=1)


class InvestmentRankingResponse(BaseModel):
    """GET /api/v1/counties/investment-ranking response."""

    weights: dict[str, float]
    min_county_n: int | None = None
    counties: list[InvestmentCountyRow]
