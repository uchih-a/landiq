"""Tests for the Prompt 2 market-chart and investment-ranking endpoints:
  - GET /api/v1/counties/map-points
  - GET /api/v1/counties/natural-breaks
  - GET /api/v1/counties/price-surface
  - GET /api/v1/counties/investment-ranking
"""

from __future__ import annotations

import math

import numpy as np
import pandas as pd
import pytest

from app.api.v1.routers.market_charts import (
    compute_gaussian_surface_grid,
    fisher_jenks_breaks,
    points_in_geojson_mask,
)
from app.schemas.canonical import INVESTMENT_DEFAULT_WEIGHTS
from tests.test_app_exports import _tiny_manifest, _write_app_exports


def _listings_with_exclusions() -> pd.DataFrame:
    """Fixture containing clean, missing-coord, flagged, suspect, and bad-price rows."""
    return pd.DataFrame(
        [
            {
                "listing_no": "OK1",
                "title": "Clean Nairobi Land",
                "county": "Nairobi",
                "prop_type": "Land",
                "latitude": -1.29,
                "longitude": 36.82,
                "size_acres": 1.0,
                "listed_price_per_acre_ksh": 1_000_000.0,
                "predicted_price_per_acre_ksh": 1_000_000.0,
                "low_price_per_acre_ksh": 600_000.0,
                "high_price_per_acre_ksh": 1_500_000.0,
                "listed_over_predicted": 1.0,
                "scored_by": "oof",
                "verdict": "fair",
                "data_quality_flag": False,
            },
            {
                "listing_no": "OK2",
                "title": "Clean Kiambu Farm",
                "county": "Kiambu",
                "prop_type": "Farm",
                "latitude": -1.10,
                "longitude": 36.85,
                "size_acres": 5.0,
                "listed_price_per_acre_ksh": 4_000_000.0,
                "predicted_price_per_acre_ksh": 3_500_000.0,
                "low_price_per_acre_ksh": 2_000_000.0,
                "high_price_per_acre_ksh": 5_000_000.0,
                "listed_over_predicted": 4_000_000.0 / 3_500_000.0,
                "scored_by": "test",
                "verdict": "fair",
                "data_quality_flag": False,
            },
            {
                "listing_no": "EX_COORD",
                "title": "Missing Coord",
                "county": "Nairobi",
                "prop_type": "Land",
                "latitude": np.nan,
                "longitude": 36.82,
                "size_acres": 1.0,
                "listed_price_per_acre_ksh": 2_000_000.0,
                "predicted_price_per_acre_ksh": 2_000_000.0,
                "low_price_per_acre_ksh": 1_000_000.0,
                "high_price_per_acre_ksh": 3_000_000.0,
                "listed_over_predicted": 1.0,
                "scored_by": "oof",
                "verdict": "fair",
                "data_quality_flag": False,
            },
            {
                "listing_no": "EX_FLAG",
                "title": "Outlier Flagged",
                "county": "Nairobi",
                "prop_type": "Land",
                "latitude": -1.30,
                "longitude": 36.83,
                "size_acres": 1.0,
                "listed_price_per_acre_ksh": 2_000_000.0,
                "predicted_price_per_acre_ksh": 2_000_000.0,
                "low_price_per_acre_ksh": 1_000_000.0,
                "high_price_per_acre_ksh": 3_000_000.0,
                "listed_over_predicted": 1.0,
                "scored_by": "oof",
                "verdict": "fair",
                "data_quality_flag": True,
            },
            {
                "listing_no": "EX_SUSPECT",
                "title": "Far Below Model",
                "county": "Nairobi",
                "prop_type": "Land",
                "latitude": -1.31,
                "longitude": 36.84,
                "size_acres": 1.0,
                "listed_price_per_acre_ksh": 100_000.0,
                "predicted_price_per_acre_ksh": 5_000_000.0,
                "low_price_per_acre_ksh": 3_000_000.0,
                "high_price_per_acre_ksh": 8_000_000.0,
                "listed_over_predicted": 0.02,
                "scored_by": "oof",
                "verdict": "underpriced",
                "data_quality_flag": False,
            },
            {
                "listing_no": "EX_PRICE",
                "title": "Zero Price",
                "county": "Kiambu",
                "prop_type": "Farm",
                "latitude": -1.11,
                "longitude": 36.86,
                "size_acres": 2.0,
                "listed_price_per_acre_ksh": 0.0,
                "predicted_price_per_acre_ksh": 1_000_000.0,
                "low_price_per_acre_ksh": 500_000.0,
                "high_price_per_acre_ksh": 1_500_000.0,
                "listed_over_predicted": 0.0,
                "scored_by": "oof",
                "verdict": "underpriced",
                "data_quality_flag": False,
            },
        ]
    )


def _county_summary_fixture() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "county": ["A", "B", "C", "D", "E", "F", "G"],
            "n_listings": [20, 20, 20, 20, 20, 20, 5],
            "median_price_per_acre_ksh": [1e6, 1.1e6, 10e6, 10.5e6, 50e6, 100e6, 200e6],
            "q1_price_per_acre_ksh": [0.8e6, 0.9e6, 8e6, 9e6, 40e6, 80e6, 150e6],
            "q3_price_per_acre_ksh": [1.2e6, 1.3e6, 12e6, 12e6, 60e6, 120e6, 250e6],
            "mean_log_price_per_acre": [13.8, 13.9, 16.1, 16.2, 17.7, 18.4, 19.1],
            "water_body_distance_share": [0.0] * 7,
            "n_below_min_county_n": [False, False, False, False, False, False, True],
        }
    )


def _investment_csv_fixture() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "county": ["Makueni", "Kisumu", "Nairobi", "Tiny"],
            "n_listings": [14, 15, 1765, 3],
            "median_price_per_acre_ksh": [1.3e6, 13.0e6, 100.0e6, 0.5e6],
            "mean_amenities": [60.0, 65.0, 58.0, 10.0],
            "mean_accessibility": [50.0, 60.0, 75.0, 20.0],
            "mean_infrastructure": [15.0, 25.0, 12.0, 5.0],
            "mean_reference_city_dist_km": [90.0, 10.0, 14.0, 200.0],
        }
    )


@pytest.fixture
def mc_app(app, tmp_path):
    _write_app_exports(
        tmp_path,
        {
            "manifest.json": _tiny_manifest(),
            "listings_scored.parquet": _listings_with_exclusions(),
            "county_summary.csv": _county_summary_fixture(),
            "county_investment_scores.csv": _investment_csv_fixture(),
        },
    )
    from app.services.app_exports import AppExportsRegistry

    app.state.app_exports = AppExportsRegistry(artifacts_dir=str(tmp_path)).load()
    yield app


class TestMapPoints:
    def test_exclusions_and_cities(self, mc_app, client):
        resp = client.get("/api/v1/counties/map-points")
        assert resp.status_code == 200
        body = resp.json()
        assert body["n_used"] == 2
        assert body["n_excluded"] == 4
        assert len(body["points"]) == 2
        assert len(body["cities"]) == 5
        assert body["price_min"] == pytest.approx(1_000_000.0)
        assert body["price_max"] == pytest.approx(4_000_000.0)

    def test_unknown_prop_type_422(self, mc_app, client):
        resp = client.get("/api/v1/counties/map-points?prop_type=Residential")
        assert resp.status_code == 422
        assert resp.json()["error"]["details"]["allowed"] == ["Land", "Farm", "Commercial"]


class TestNaturalBreaks:
    def test_jenks_on_obvious_clusters(self):
        vals = [1.0, 1.1, 1.2, 10.0, 10.2, 50.0, 51.0, 200.0, 205.0, 1000.0]
        breaks = fisher_jenks_breaks(vals, max_classes=5)
        assert len(breaks) == 5
        assert breaks[0]["lower"] == pytest.approx(1.0)
        assert breaks[-1]["upper"] == pytest.approx(1000.0)
        for i in range(1, len(breaks)):
            assert breaks[i]["lower"] == pytest.approx(breaks[i - 1]["upper"])

    def test_jenks_handles_small_and_duplicate_inputs(self):
        assert fisher_jenks_breaks([]) == []
        assert fisher_jenks_breaks([42.0]) == []
        dup = fisher_jenks_breaks([5.0, 5.0, 5.0])
        assert len(dup) == 1
        assert dup[0]["lower"] == pytest.approx(5.0)
        assert dup[0]["upper"] == pytest.approx(5.0)

    def test_endpoint_uses_min_county_n(self, mc_app, client):
        resp = client.get("/api/v1/counties/natural-breaks")
        assert resp.status_code == 200
        body = resp.json()
        # County G has n=5 < MIN_COUNTY_N=10, so only 6 eligible counties.
        assert body["n_eligible"] == 6
        assert len(body["breaks"]) == 5


class TestPriceSurface:
    def test_two_point_hand_computed_value_and_alpha_decay(self):
        lats = np.array([0.0, 0.0])
        lons = np.array([36.0, 37.0])
        prices = np.array([1_000_000.0, 4_000_000.0])
        surf = compute_gaussian_surface_grid(
            lats,
            lons,
            prices,
            width=5,
            height=5,
            lon_bounds=(35.5, 37.5),
            lat_bounds=(-1.0, 1.0),
            candidates_km=(50,),
        )
        # Equidistant midpoint (row=2, col=2) -> exp(0.5*(log(1M)+log(4M))) = 2M.
        assert surf["values"][2 * 5 + 2] == 2_000_000
        # Alpha at center must exceed corner alpha farther from listings.
        assert surf["alpha"][2 * 5 + 2] > surf["alpha"][0]

    def test_numpy_point_in_polygon(self):
        geo = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {"county": "Box"},
                    "geometry": {
                        "type": "Polygon",
                        "coordinates": [
                            [[36.0, -1.0], [37.0, -1.0], [37.0, 1.0], [36.0, 1.0], [36.0, -1.0]]
                        ],
                    },
                }
            ],
        }
        glon, glat = np.meshgrid(np.array([35.0, 36.5, 38.0]), np.array([0.0]))
        mask = points_in_geojson_mask(glon, glat, geo)
        assert mask.tolist() == [[False, True, False]]

    def test_endpoint_empty_when_fewer_than_two_points(self, mc_app, client):
        resp = client.get("/api/v1/counties/price-surface?prop_type=Land")
        assert resp.status_code == 200
        body = resp.json()
        assert body["n_used"] == 1
        assert body["values"] == []
        assert body["alpha"] == []


class TestInvestmentRanking:
    def test_composite_equals_weighted_sum_and_filters_min_n(self, mc_app, client):
        resp = client.get("/api/v1/counties/investment-ranking")
        assert resp.status_code == 200
        body = resp.json()
        assert body["weights"] == INVESTMENT_DEFAULT_WEIGHTS
        counties = body["counties"]
        # "Tiny" has n=3 < MIN_COUNTY_N=10 -> excluded.
        assert all(c["county"] != "Tiny" for c in counties)
        assert len(counties) == 3
        for idx, c in enumerate(counties, start=1):
            assert c["rank"] == idx
            s = c["scores"]
            expected = sum(INVESTMENT_DEFAULT_WEIGHTS[k] * s[k] for k in INVESTMENT_DEFAULT_WEIGHTS)
            assert math.isclose(c["composite"], expected, rel_tol=1e-9, abs_tol=1e-9)

    def test_missing_csv_returns_503(self, app, tmp_path):
        _write_app_exports(tmp_path, {"manifest.json": _tiny_manifest()})
        from fastapi.testclient import TestClient

        from app.services.app_exports import AppExportsRegistry

        app.state.app_exports = AppExportsRegistry(artifacts_dir=str(tmp_path)).load()
        with TestClient(app) as client:
            resp = client.get("/api/v1/counties/investment-ranking")
            assert resp.status_code == 503
            assert resp.json()["error"]["code"] == "DATA_UNAVAILABLE"
