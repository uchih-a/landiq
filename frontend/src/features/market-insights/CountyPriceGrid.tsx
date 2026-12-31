/**
 * CountyPriceGrid — full-width, tall Market Insights map card with three
 * interactive Kenya maps switched by an accessible segmented control:
 *   1. Spatial distribution (default) — listing dots on a log green→yellow→red scale
 *   2. Median price — Fisher-Jenks natural breaks YlOrRd choropleth
 *   3. Price surface — Gaussian-kernel smoothed surface clipped to Kenya polygons
 */
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Layer, Marker, Source, type MapRef } from 'react-map-gl/maplibre';
import type { MapLayerMouseEvent } from 'maplibre-gl';

import { EmptyState, LoadingSkeleton, ValuationCard } from '@/components';
import { MapLibreMap } from '@/components/MapLibreMap';
import type { ApiQueryResult } from '@/lib/api/hooks';
import {
  useCountyMapPoints,
  useCountyNaturalBreaks,
  useCountyPriceSurface,
} from '@/lib/api/hooks';
import type {
  CountySummaryResponse,
  CountySummaryRow,
  GeoJSONFeatureCollection,
  MapListingPoint,
} from '@/lib/api/types';
import { formatCompactMoney } from '@/lib/currency/format';
import { useLocale } from '@/lib/i18n/useLocale';
import { DIVERGING_PRICE_RAMP, YLORRD_RAMP } from '@/lib/ui/chart-tokens';

import { countyNameFromFeature } from './helpers';
import {
  KENYA_BOUNDS,
  MEDIAN_BELOW_MIN_N_COLOR,
  MEDIAN_NO_LISTINGS_COLOR,
  type MarketMapView,
  breakIndexForMedian,
  colorForBreakIndex,
  colorForLogPrice,
  featureCentroid,
  radiusForParcelSize,
  renderSurfaceToDataUrl,
  sampleSurfaceAt,
  supportLevelKey,
} from './mapHelpers';

interface Props {
  summaryQ: ApiQueryResult<CountySummaryResponse>;
  boundariesQ: ApiQueryResult<GeoJSONFeatureCollection>;
  propType?: string;
  view: MarketMapView;
  onViewChange: (view: MarketMapView) => void;
  selectedCounty: string | null;
  onSelectCounty: (county: string) => void;
  deepDive?: ReactNode;
}

const VIEWS: MarketMapView[] = ['spatial', 'median', 'surface'];
const SPATIAL_POINTS_LAYER_ID = 'spatial-points-layer';
const MEDIAN_FILL_LAYER_ID = 'median-county-fill';
const SURFACE_FILL_LAYER_ID = 'surface-county-hit';
const MIN_COUNTY_LABEL_ZOOM = 6.5;

interface HoverState {
  x: number;
  y: number;
  kind: 'point' | 'county' | 'surface';
  point?: MapListingPoint;
  countyName?: string;
  countyRow?: CountySummaryRow | null;
  surfacePrice?: number | null;
  surfaceAlpha?: number;
}

export function CountyPriceGrid({
  summaryQ,
  boundariesQ,
  propType,
  view,
  onViewChange,
  selectedCounty,
  onSelectCounty,
  deepDive,
}: Props) {
  const { t } = useTranslation();
  const locale = useLocale();
  const mapRef = useRef<MapRef>(null);
  const [zoom, setZoom] = useState(5.5);
  const [hover, setHover] = useState<HoverState | null>(null);
  const [hoveredCounty, setHoveredCounty] = useState<string | null>(null);

  // Lazy per-view fetching: keep previously opened views enabled so React
  // Query serves them from cache without refetching.
  const [openedViews, setOpenedViews] = useState<Record<MarketMapView, boolean>>(() => ({
    spatial: view === 'spatial',
    median: view === 'median',
    surface: view === 'surface',
  }));

  const handleViewSelect = useCallback(
    (next: MarketMapView) => {
      setOpenedViews((prev) => (prev[next] ? prev : { ...prev, [next]: true }));
      setHover(null);
      onViewChange(next);
    },
    [onViewChange],
  );

  // Keep openedViews in sync if URL switches view.
  const spatialEnabled = openedViews.spatial || view === 'spatial' || view === 'surface';
  const medianEnabled = openedViews.median || view === 'median';
  const surfaceEnabled = openedViews.surface || view === 'surface';

  const mapPointsQ = useCountyMapPoints(propType, spatialEnabled);
  const breaksQ = useCountyNaturalBreaks(propType, medianEnabled);
  const surfaceQ = useCountyPriceSurface(propType, surfaceEnabled);

  const summaryByCounty = useMemo(() => {
    const m = new Map<string, CountySummaryRow>();
    for (const row of summaryQ.data?.counties ?? []) {
      m.set(row.county.toLowerCase(), row);
    }
    return m;
  }, [summaryQ.data]);

  const pointsGeoJson = useMemo(() => {
    const pts = mapPointsQ.data?.points ?? [];
    const p05 = mapPointsQ.data?.price_p05 ?? null;
    const p95 = mapPointsQ.data?.price_p95 ?? null;
    return {
      type: 'FeatureCollection' as const,
      features: pts.map((p) => ({
        type: 'Feature' as const,
        geometry: {
          type: 'Point' as const,
          coordinates: [p.lon, p.lat],
        },
        properties: {
          listing_no: p.listing_no ?? '',
          title: p.title ?? '',
          county: p.county ?? '',
          size_acres: p.size_acres ?? 1,
          price_per_acre_ksh: p.price_per_acre_ksh,
          verdict: p.verdict ?? '',
          color: colorForLogPrice(p.price_per_acre_ksh, p05, p95),
          radius: radiusForParcelSize(p.size_acres),
        },
      })),
    };
  }, [mapPointsQ.data]);

  const features = useMemo(
    () => boundariesQ.data?.features ?? [],
    [boundariesQ.data],
  );

  const countyCentroids = useMemo(() => {
    const list: { county: string; lon: number; lat: number }[] = [];
    for (const f of features) {
      const name = countyNameFromFeature(f.properties);
      if (!name) continue;
      const c = featureCentroid(f.geometry as { type?: string; coordinates?: unknown });
      if (c) list.push({ county: name, lon: c[0], lat: c[1] });
    }
    return list;
  }, [features]);

  // Median-view fill-color expression using Fisher-Jenks breaks.
  const medianFillExpr = useMemo<unknown[]>(() => {
    const breaks = breaksQ.data?.breaks ?? [];
    const minN = breaksQ.data?.min_county_n ?? summaryQ.data?.min_county_n ?? null;
    const expr: unknown[] = ['match', ['get', 'county']];
    for (const f of features) {
      const name = countyNameFromFeature(f.properties);
      if (!name) continue;
      const row = summaryByCounty.get(name.toLowerCase());
      if (!row || row.n_listings === 0) {
        expr.push(name, MEDIAN_NO_LISTINGS_COLOR);
      } else if (minN != null && row.n_listings < minN) {
        expr.push(name, MEDIAN_BELOW_MIN_N_COLOR);
      } else {
        const idx = breakIndexForMedian(row.median_price_per_acre_ksh, breaks);
        expr.push(name, colorForBreakIndex(idx, breaks.length));
      }
    }
    expr.push(MEDIAN_NO_LISTINGS_COLOR);
    return expr;
  }, [features, summaryByCounty, breaksQ.data, summaryQ.data]);

  // Offscreen canvas rendering of the smoothed surface — memoised so it is
  // NEVER recomputed on hover or pan.
  const surfaceDataUrl = useMemo(() => {
    if (!surfaceQ.data || surfaceQ.data.width <= 0 || surfaceQ.data.height <= 0) {
      return null;
    }
    return renderSurfaceToDataUrl(surfaceQ.data, boundariesQ.data);
  }, [surfaceQ.data, boundariesQ.data]);

  const surfaceCoords = useMemo<
    [[number, number], [number, number], [number, number], [number, number]]
  >(() => {
    const b = surfaceQ.data?.bounds ?? {
      west: 33.8,
      south: -5.0,
      east: 42.0,
      north: 5.0,
    };
    return [
      [b.west, b.north],
      [b.east, b.north],
      [b.east, b.south],
      [b.west, b.south],
    ];
  }, [surfaceQ.data?.bounds]);

  const handleResetView = useCallback(() => {
    mapRef.current?.fitBounds(KENYA_BOUNDS, { padding: 24, duration: 500 });
  }, []);

  const handleZoomIn = useCallback(() => {
    mapRef.current?.zoomIn({ duration: 250 });
  }, []);

  const handleZoomOut = useCallback(() => {
    mapRef.current?.zoomOut({ duration: 250 });
  }, []);

  const handleMouseMove = useCallback(
    (e: MapLayerMouseEvent) => {
      if (view === 'spatial') {
        const feat = e.features?.[0];
        if (!feat) {
          setHover(null);
          return;
        }
        const pr = (feat.properties ?? {}) as Record<string, unknown>;
        setHover({
          x: e.point.x,
          y: e.point.y,
          kind: 'point',
          point: {
            listing_no: String(pr.listing_no ?? ''),
            title: String(pr.title ?? ''),
            county: String(pr.county ?? ''),
            lat: e.lngLat.lat,
            lon: e.lngLat.lng,
            size_acres: Number(pr.size_acres ?? 0),
            price_per_acre_ksh: Number(pr.price_per_acre_ksh ?? 0),
            verdict: String(pr.verdict ?? ''),
          },
        });
        return;
      }
      if (view === 'median') {
        const feat = e.features?.[0];
        if (!feat) {
          setHover(null);
          setHoveredCounty(null);
          return;
        }
        const name = countyNameFromFeature(feat.properties as Record<string, unknown>);
        if (!name) {
          setHover(null);
          setHoveredCounty(null);
          return;
        }
        setHoveredCounty(name);
        setHover({
          x: e.point.x,
          y: e.point.y,
          kind: 'county',
          countyName: name,
          countyRow: summaryByCounty.get(name.toLowerCase()) ?? null,
        });
        return;
      }
      if (view === 'surface') {
        const sample = sampleSurfaceAt(surfaceQ.data, e.lngLat.lng, e.lngLat.lat);
        if (!sample || sample.value == null || sample.alpha <= 0) {
          setHover(null);
          return;
        }
        setHover({
          x: e.point.x,
          y: e.point.y,
          kind: 'surface',
          surfacePrice: sample.value,
          surfaceAlpha: sample.alpha,
        });
      }
    },
    [view, summaryByCounty, surfaceQ.data],
  );

  // Loading / error states per active view (one failed query never blanks the page).
  const activeLoading =
    boundariesQ.isLoading ||
    summaryQ.isLoading ||
    (view === 'spatial' && mapPointsQ.isLoading) ||
    (view === 'median' && breaksQ.isLoading) ||
    (view === 'surface' && surfaceQ.isLoading);

  const activeError =
    boundariesQ.isError ||
    summaryQ.isError ||
    (view === 'spatial' && mapPointsQ.isError) ||
    (view === 'median' && breaksQ.isError) ||
    (view === 'surface' && surfaceQ.isError);

  const retryActive = () => {
    if (boundariesQ.isError) boundariesQ.refetch();
    if (summaryQ.isError) summaryQ.refetch();
    if (view === 'spatial' && mapPointsQ.isError) mapPointsQ.refetch();
    if (view === 'median' && breaksQ.isError) breaksQ.refetch();
    if (view === 'surface' && surfaceQ.isError) surfaceQ.refetch();
  };

  // Neutral data-driven title
  const cardTitle = useMemo(() => {
    if (view === 'spatial') {
      return t('market.titleSpatial', {
        n: (mapPointsQ.data?.n_used ?? 0).toLocaleString(locale),
      });
    }
    if (view === 'median') {
      return t('market.titleMedian', {
        n: (breaksQ.data?.n_eligible ?? 0).toLocaleString(locale),
      });
    }
    const h = surfaceQ.data?.h_km;
    return h != null
      ? t('market.titleSurface', { h: Math.round(h) })
      : t('market.titleSurfaceNoH');
  }, [view, mapPointsQ.data, breaksQ.data, surfaceQ.data, t, locale]);

  const interactiveLayerIds =
    view === 'spatial'
      ? [SPATIAL_POINTS_LAYER_ID]
      : view === 'median'
        ? [MEDIAN_FILL_LAYER_ID]
        : [SURFACE_FILL_LAYER_ID];

  const cities = mapPointsQ.data?.cities ?? [];
  const minN = breaksQ.data?.min_county_n ?? summaryQ.data?.min_county_n ?? 0;

  return (
    <ValuationCard noPadding className="w-full">
      {/* Header + Segmented Control */}
      <div className="p-space-lg pb-3 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h2 className="font-headline-section text-headline-section text-on-surface">
            {cardTitle}
          </h2>
          {view === 'surface' && (
            <p className="text-caption-sm text-secondary mt-1">
              {surfaceQ.data?.h_km != null
                ? t('market.surfaceSupportNote', { h: Math.round(surfaceQ.data.h_km) })
                : t('market.surfaceSupportNoteNoH')}
            </p>
          )}
          {view === 'spatial' && mapPointsQ.data && mapPointsQ.data.n_excluded > 0 && (
            <p className="text-caption-sm text-secondary mt-1">
              {t('market.excludedCount', {
                n: mapPointsQ.data.n_excluded.toLocaleString(locale),
              })}
            </p>
          )}
          <p className="sr-only">
            {view === 'spatial'
              ? t('market.srSummarySpatial', { n: mapPointsQ.data?.n_used ?? 0 })
              : view === 'median'
                ? t('market.srSummaryMedian', { eligible: breaksQ.data?.n_eligible ?? 0 })
                : t('market.srSummarySurface', { h: Math.round(surfaceQ.data?.h_km ?? 0) })}
          </p>
        </div>

        {/* Accessible segmented control */}
        <div
          role="tablist"
          aria-label={t('market.mapViewsLabel')}
          className="inline-flex items-center bg-surface-container p-1 rounded-full self-start md:self-auto"
        >
          {VIEWS.map((v, idx) => {
            const active = view === v;
            return (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => handleViewSelect(v)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    handleViewSelect(VIEWS[(idx + 1) % VIEWS.length]);
                  } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    handleViewSelect(VIEWS[(idx - 1 + VIEWS.length) % VIEWS.length]);
                  }
                }}
                className={`px-3.5 py-1.5 rounded-full text-xs font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-surface-container-lowest text-on-surface shadow-sm'
                    : 'text-secondary hover:text-on-surface'
                }`}
              >
                {t(`market.view.${v}`)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Map Body */}
      <div className="px-space-lg pb-space-lg">
        {activeLoading ? (
          <LoadingSkeleton className="h-[480px] md:h-[640px] lg:h-[760px] w-full rounded-md" />
        ) : activeError ? (
          <div className="h-[480px] md:h-[640px] lg:h-[760px] flex items-center justify-center bg-surface-container-low rounded-DEFAULT">
            <EmptyState
              icon="cloud_off"
              title={t('common.dataUnavailable')}
              message={t('market.mapLoadFailed')}
              actionLabel={t('common.retry')}
              onAction={retryActive}
            />
          </div>
        ) : view === 'surface' && (!surfaceQ.data || surfaceQ.data.n_used < 2 || !surfaceDataUrl) ? (
          <div className="h-[480px] md:h-[640px] lg:h-[760px] flex items-center justify-center bg-surface-container-low rounded-DEFAULT">
            <EmptyState
              icon="blur_on"
              title={t('market.noSurfaceData')}
              message={t('market.noPointsData')}
            />
          </div>
        ) : view === 'spatial' && (mapPointsQ.data?.n_used ?? 0) === 0 ? (
          <div className="h-[480px] md:h-[640px] lg:h-[760px] flex items-center justify-center bg-surface-container-low rounded-DEFAULT">
            <EmptyState
              icon="location_off"
              title={t('market.noPointsData')}
              message={t('market.emptyFilterMessage')}
            />
          </div>
        ) : (
          <div className="relative">
            <MapLibreMap
              mapRef={mapRef}
              basemap="none"
              cooperativeGestures
              initialBounds={KENYA_BOUNDS}
              height="h-[480px] md:h-[640px] lg:h-[760px]"
              interactiveLayerIds={interactiveLayerIds}
              onZoomChange={setZoom}
              onMouseMove={handleMouseMove}
              onMouseLeave={() => {
                setHover(null);
                setHoveredCounty(null);
              }}
              onMapClick={(_lng, _lat, clickedFeatures) => {
                const feat = clickedFeatures?.[0];
                if (!feat) return;
                const county = countyNameFromFeature(feat.properties);
                if (county) onSelectCounty(county);
              }}
            >
              {/* View 3: Smoothed price surface raster image (below borders) */}
              {view === 'surface' && surfaceDataUrl && (
                <Source
                  id="price-surface-img"
                  type="image"
                  url={surfaceDataUrl}
                  coordinates={surfaceCoords}
                >
                  <Layer
                    id="price-surface-layer"
                    type="raster"
                    paint={{ 'raster-fade-duration': 0 }}
                  />
                </Source>
              )}

              {/* County polygons */}
              {boundariesQ.data && (
                <Source
                  id="counties-base"
                  type="geojson"
                  data={boundariesQ.data as unknown as GeoJSON.GeoJSON}
                >
                  {view === 'spatial' && (
                    <Layer
                      id="spatial-county-fill"
                      type="fill"
                      paint={{
                        'fill-color': '#ece9e4',
                        'fill-opacity': 0.9,
                      }}
                    />
                  )}
                  {view === 'median' && (
                    <Layer
                      id={MEDIAN_FILL_LAYER_ID}
                      type="fill"
                      paint={{
                        'fill-color': medianFillExpr as unknown as string,
                        'fill-opacity': 0.92,
                      }}
                    />
                  )}
                  {view === 'surface' && (
                    <Layer
                      id={SURFACE_FILL_LAYER_ID}
                      type="fill"
                      paint={{
                        'fill-color': '#000000',
                        'fill-opacity': 0,
                      }}
                    />
                  )}
                  <Layer
                    id="counties-border"
                    type="line"
                    paint={{
                      'line-color': '#6e655f',
                      'line-width': 0.7,
                      'line-opacity': 0.75,
                    }}
                  />
                </Source>
              )}

              {/* Listing dots (full on spatial, faint on surface) */}
              {(view === 'spatial' || view === 'surface') && (
                <Source id="listing-points" type="geojson" data={pointsGeoJson}>
                  <Layer
                    id={SPATIAL_POINTS_LAYER_ID}
                    type="circle"
                    paint={{
                      'circle-radius':
                        view === 'spatial' ? ['get', 'radius'] : 2.2,
                      'circle-color':
                        view === 'spatial' ? ['get', 'color'] : '#1f1b16',
                      'circle-opacity': view === 'spatial' ? 0.85 : 0.25,
                      'circle-stroke-color': '#ffffff',
                      'circle-stroke-width': view === 'spatial' ? 0.7 : 0,
                    }}
                  />
                </Source>
              )}

              {/* City stars & labels (HTML Markers since blank style has no glyphs) */}
              {(view === 'spatial' || view === 'surface') &&
                cities.map((c) => (
                  <Marker key={c.name} longitude={c.lon} latitude={c.lat} anchor="center">
                    <div className="pointer-events-none flex items-center gap-1 whitespace-nowrap">
                      <span
                        className="text-sm leading-none text-on-surface drop-shadow-[0_1px_1px_rgba(255,255,255,0.95)]"
                        aria-hidden="true"
                      >
                        ★
                      </span>
                      <span className="px-1 py-0.5 rounded bg-white/85 text-[10px] font-semibold text-on-surface shadow-xs">
                        {c.name}
                      </span>
                    </div>
                  </Marker>
                ))}

              {/* County labels on median view (avoid overlap below zoom 6.5) */}
              {view === 'median' &&
                countyCentroids.map((cc) => {
                  const row = summaryByCounty.get(cc.county.toLowerCase());
                  if (!row || row.n_listings < minN || row.median_price_per_acre_ksh == null) {
                    return null;
                  }
                  const isSelected =
                    selectedCounty?.toLowerCase() === cc.county.toLowerCase();
                  const isHovered =
                    hoveredCounty?.toLowerCase() === cc.county.toLowerCase();
                  if (zoom < MIN_COUNTY_LABEL_ZOOM && !isSelected && !isHovered) {
                    return null;
                  }
                  return (
                    <Marker key={cc.county} longitude={cc.lon} latitude={cc.lat} anchor="center">
                      <div className="pointer-events-none px-1.5 py-0.5 rounded bg-white/88 border border-black/10 text-center leading-tight shadow-xs">
                        <div className="text-[10px] font-semibold text-on-surface">
                          {cc.county}
                        </div>
                        <div className="text-[9px] text-secondary">
                          {formatCompactMoney(row.median_price_per_acre_ksh)} · n={row.n_listings}
                        </div>
                      </div>
                    </Marker>
                  );
                })}
            </MapLibreMap>

            {/* Zoom & Reset Controls */}
            <div className="absolute top-3 left-3 z-10 flex flex-col gap-1">
              <button
                type="button"
                onClick={handleZoomIn}
                aria-label={t('market.zoomIn')}
                className="w-8 h-8 rounded-full bg-surface-container-lowest/95 border border-black/10 shadow-sm text-on-surface text-sm font-semibold hover:bg-surface-container"
              >
                +
              </button>
              <button
                type="button"
                onClick={handleZoomOut}
                aria-label={t('market.zoomOut')}
                className="w-8 h-8 rounded-full bg-surface-container-lowest/95 border border-black/10 shadow-sm text-on-surface text-sm font-semibold hover:bg-surface-container"
              >
                −
              </button>
              <button
                type="button"
                onClick={handleResetView}
                aria-label={t('market.resetView')}
                title={t('market.resetView')}
                className="w-8 h-8 rounded-full bg-surface-container-lowest/95 border border-black/10 shadow-sm text-on-surface hover:bg-surface-container flex items-center justify-center"
              >
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                  my_location
                </span>
              </button>
            </div>

            {/* Deep-dive overlay on lg+ */}
            {deepDive && (
              <div className="hidden lg:block absolute top-3 right-3 z-10 w-72">
                {deepDive}
              </div>
            )}

            {/* Hover Tooltip */}
            {hover && (
              <div
                className="pointer-events-none absolute z-20 max-w-xs rounded-DEFAULT bg-surface-container-lowest/95 border border-black/10 shadow-level-2 px-3 py-2 text-caption-sm text-on-surface"
                style={{
                  left: Math.max(12, hover.x + 14),
                  top: Math.max(12, hover.y - 10),
                }}
              >
                {hover.kind === 'point' && hover.point && (
                  <div className="flex flex-col gap-0.5">
                    <div className="font-semibold">{hover.point.title || hover.point.county}</div>
                    <div className="text-secondary">{hover.point.county}</div>
                    <div>
                      {t('market.tooltipPricePerAcre')}:{' '}
                      <strong>{formatCompactMoney(hover.point.price_per_acre_ksh)}</strong>
                    </div>
                    {hover.point.size_acres != null && (
                      <div>
                        {t('market.tooltipSize')}: {hover.point.size_acres.toFixed(2)} ac
                      </div>
                    )}
                    {hover.point.verdict && (
                      <div className="capitalize text-secondary">{hover.point.verdict}</div>
                    )}
                  </div>
                )}
                {hover.kind === 'county' && hover.countyName && (
                  <div className="flex flex-col gap-0.5">
                    <div className="font-semibold">{hover.countyName}</div>
                    {hover.countyRow?.median_price_per_acre_ksh != null ? (
                      <>
                        <div>
                          {t('market.tooltipPricePerAcre')}:{' '}
                          <strong>
                            {formatCompactMoney(hover.countyRow.median_price_per_acre_ksh)}
                          </strong>
                        </div>
                        <div className="text-secondary">
                          n = {hover.countyRow.n_listings.toLocaleString(locale)}
                        </div>
                      </>
                    ) : (
                      <div className="text-secondary">{t('market.legendNoListings')}</div>
                    )}
                  </div>
                )}
                {hover.kind === 'surface' && hover.surfacePrice != null && (
                  <div className="flex flex-col gap-0.5">
                    <div>
                      {t('market.tooltipPricePerAcre')}:{' '}
                      <strong>{formatCompactMoney(hover.surfacePrice)}</strong>
                    </div>
                    <div className="text-secondary">
                      {t('market.tooltipSupport')}: {t(supportLevelKey(hover.surfaceAlpha ?? 0))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Deep-dive below map on mobile / tablet */}
        {deepDive && <div className="lg:hidden mt-4">{deepDive}</div>}

        {/* Per-view Legend */}
        <div className="mt-3 pt-3 border-t border-surface-container flex flex-wrap items-center justify-between gap-4">
          {view === 'spatial' && (
            <>
              <div className="flex flex-col gap-1">
                <span className="text-caption-sm text-secondary">
                  {t('market.legendPriceLog')}
                </span>
                <div className="flex items-center gap-2">
                  <span className="text-caption-sm text-on-surface">
                    {mapPointsQ.data?.price_p05 != null
                      ? formatCompactMoney(mapPointsQ.data.price_p05)
                      : '—'}
                  </span>
                  <div
                    className="h-2.5 w-36 rounded-full"
                    style={{
                      background: `linear-gradient(to right, ${DIVERGING_PRICE_RAMP.join(', ')})`,
                    }}
                  />
                  <span className="text-caption-sm text-on-surface">
                    {mapPointsQ.data?.price_p95 != null
                      ? formatCompactMoney(mapPointsQ.data.price_p95)
                      : '—'}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-3 text-caption-sm text-secondary">
                <span>{t('market.legendParcelSize')}:</span>
                {[1, 10, 50].map((acres) => {
                  const r = radiusForParcelSize(acres);
                  return (
                    <span key={acres} className="inline-flex items-center gap-1">
                      <span
                        className="rounded-full bg-secondary/60 inline-block"
                        style={{ width: r * 2, height: r * 2 }}
                        aria-hidden="true"
                      />
                      {acres === 1
                        ? t('market.legendSizeAcre', { n: acres })
                        : t('market.legendSizeAcres', { n: acres })}
                    </span>
                  );
                })}
              </div>
            </>
          )}

          {view === 'median' && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-caption-sm text-secondary">
              {(breaksQ.data?.breaks ?? []).length === 0 ? (
                <span className="italic">{t('market.noBreaksData')}</span>
              ) : (
                (breaksQ.data?.breaks ?? []).map((b) => (
                  <span key={b.index} className="inline-flex items-center gap-1.5">
                    <span
                      className="w-3 h-3 rounded-sm inline-block border border-black/10"
                      style={{
                        backgroundColor: colorForBreakIndex(
                          b.index,
                          breaksQ.data?.breaks.length ?? 0,
                        ),
                      }}
                      aria-hidden="true"
                    />
                    {formatCompactMoney(b.lower)} – {formatCompactMoney(b.upper)}
                  </span>
                ))
              )}
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="w-3 h-3 rounded-sm inline-block border border-black/10"
                  style={{ backgroundColor: MEDIAN_BELOW_MIN_N_COLOR }}
                  aria-hidden="true"
                />
                {t('market.legendBelowMinN', { n: minN })}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="w-3 h-3 rounded-sm inline-block border border-black/10"
                  style={{ backgroundColor: MEDIAN_NO_LISTINGS_COLOR }}
                  aria-hidden="true"
                />
                {t('market.legendNoListings')}
              </span>
            </div>
          )}

          {view === 'surface' && (
            <div className="flex flex-col gap-1">
              <span className="text-caption-sm text-secondary">
                {t('market.legendPriceLog')}
              </span>
              <div className="flex items-center gap-2">
                <span className="text-caption-sm text-on-surface">
                  {surfaceQ.data?.vmin != null
                    ? formatCompactMoney(surfaceQ.data.vmin)
                    : '—'}
                </span>
                <div
                  className="h-2.5 w-44 rounded-full"
                  style={{
                    background: `linear-gradient(to right, ${YLORRD_RAMP.join(', ')})`,
                  }}
                />
                <span className="text-caption-sm text-on-surface">
                  {surfaceQ.data?.vmax != null
                    ? formatCompactMoney(surfaceQ.data.vmax)
                    : '—'}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </ValuationCard>
  );
}
