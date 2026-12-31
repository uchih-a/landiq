/**
 * MapLibreMap — shared MapLibre map wrapper around react-map-gl's `Map`.
 *
 * Uses the OSM raster tile source by default (no API key, no Mapbox token
 * required). Pass `basemap="none"` for a plain blank background with no
 * raster tiles (used by Market Insights' three Kenya maps — note that the
 * blank style has no glyphs, so text labels must be HTML `<Marker>`s).
 */
import type { ReactNode, RefObject } from 'react';
import type { MapLayerMouseEvent, StyleSpecification } from 'maplibre-gl';
import { Map, type MapRef, type ViewStateChangeEvent } from 'react-map-gl/maplibre';

export interface ClickedFeature {
  properties: Record<string, unknown>;
}

interface MapLibreMapProps {
  initialLongitude?: number;
  initialLatitude?: number;
  initialZoom?: number;
  initialBounds?: [[number, number], [number, number]];
  basemap?: 'osm' | 'none';
  cooperativeGestures?: boolean;
  mapRef?: RefObject<MapRef>;
  height?: string;
  onMapClick?: (
    lng: number,
    lat: number,
    features?: ClickedFeature[],
  ) => void;
  onMouseMove?: (e: MapLayerMouseEvent) => void;
  onMouseLeave?: () => void;
  onMoveEnd?: (e: ViewStateChangeEvent) => void;
  onZoomChange?: (zoom: number) => void;
  children?: ReactNode;
  interactive?: boolean;
  interactiveLayerIds?: string[];
  className?: string;
}

const OSM_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const OSM_ATTRIBUTION = '© OpenStreetMap contributors';

const OSM_MAP_STYLE: StyleSpecification = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: [OSM_TILES],
      tileSize: 256,
      attribution: OSM_ATTRIBUTION,
    },
  },
  layers: [
    {
      id: 'osm-tiles',
      type: 'raster',
      source: 'osm',
    },
  ],
};

const BLANK_MAP_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [
    {
      id: 'background',
      type: 'background',
      paint: {
        'background-color': '#faf8f5',
      },
    },
  ],
};

export function MapLibreMap({
  initialLongitude = 37.9,
  initialLatitude = 0.5,
  initialZoom = 12,
  initialBounds,
  basemap = 'osm',
  cooperativeGestures = false,
  mapRef,
  height = 'h-64',
  onMapClick,
  onMouseMove,
  onMouseLeave,
  onMoveEnd,
  onZoomChange,
  children,
  interactive = true,
  interactiveLayerIds,
  className = '',
}: MapLibreMapProps) {
  const styleSpec = basemap === 'none' ? BLANK_MAP_STYLE : OSM_MAP_STYLE;
  const initialViewState = initialBounds
    ? { bounds: initialBounds, fitBoundsOptions: { padding: 24 } }
    : {
        longitude: initialLongitude,
        latitude: initialLatitude,
        zoom: initialZoom,
      };

  return (
    <div className={`${height} rounded-DEFAULT overflow-hidden ${className}`}>
      <Map
        ref={mapRef}
        initialViewState={initialViewState}
        mapStyle={styleSpec}
        interactive={interactive}
        cooperativeGestures={cooperativeGestures}
        dragPan={interactive}
        scrollZoom={interactive}
        touchZoomRotate={interactive}
        doubleClickZoom={interactive}
        interactiveLayerIds={interactiveLayerIds}
        onClick={(e) => {
          if (onMapClick) {
            const feats: ClickedFeature[] | undefined =
              e.features && e.features.length > 0
                ? e.features.map((f) => ({
                    properties:
                      (f.properties as Record<string, unknown>) ?? {},
                  }))
                : undefined;
            onMapClick(e.lngLat.lng, e.lngLat.lat, feats);
          }
        }}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
        onMoveEnd={(e) => {
          onMoveEnd?.(e);
          onZoomChange?.(e.viewState.zoom);
        }}
        onZoomEnd={(e) => {
          onZoomChange?.(e.viewState.zoom);
        }}
        attributionControl={basemap === 'osm' ? { compact: true } : false}
        style={{ width: '100%', height: '100%' }}
      >
        {children}
      </Map>
    </div>
  );
}
