import { useLayoutEffect, useRef, useState } from "preact/hooks";
import * as L from "leaflet";
import "leaflet/dist/leaflet.css";
import { ViewerGeoPackageSchema, ViewerTiandituStatusSchema, type ViewerGeoPackage } from "../../schemas/viewer.ts";
import { artifactUrl, getJson } from "./api.ts";
import { createTaskScope } from "./state.ts";
import type { KmlSlice } from "./preview-worker-client.ts";

const MAP_REQUEST_TIMEOUT = 5000;

function addGraticule(map: L.Map) {
  const lines: L.LatLngTuple[][] = [];
  for (let lon = -180; lon <= 180; lon += 30) lines.push([[-85, lon], [85, lon]]);
  for (let lat = -60; lat <= 60; lat += 30) lines.push([[lat, -180], [lat, 180]]);
  L.polyline(lines, { color: "#94a3b8", weight: 1, opacity: 0.5, interactive: false }).addTo(map);
}

type SpatialData = KmlSlice | ViewerGeoPackage;

export function SpatialPreview({ data }: { data: SpatialData }) {
  const host = useRef<HTMLDivElement>(null);
  const [basemap, setBasemap] = useState(false);
  const { featureCollection, truncated } = data;

  useLayoutEffect(() => {
    if (!host.current) return;
    const scope = createTaskScope();
    const map = L.map(host.current, { preferCanvas: true, scrollWheelZoom: false, maxZoom: 18, attributionControl: false });
    setBasemap(false);
    try {
      addGraticule(map);
      const geometry = L.geoJSON<unknown>(featureCollection, {
        style: { color: "#2563eb", weight: 2 },
        pointToLayer: (_feature, latLng) => L.circleMarker(latLng, { color: "#2563eb", radius: 5, fillOpacity: 0.65 }),
      }).addTo(map);
      const bounds = geometry.getBounds();
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [16, 16], maxZoom: 16 });
      else map.setView([0, 0], 1);
    } catch (error) {
      map.remove();
      throw error;
    }

    void scope.run((signal) => getJson("/api/tianditu", ViewerTiandituStatusSchema, signal), MAP_REQUEST_TIMEOUT)
      .then((status) => {
        if (status?.status !== "available") return;
        const tiles = L.tileLayer("/api/tianditu/tile?layer=vector&x={x}&y={y}&z={z}", { maxZoom: 18 });
        const labels = L.tileLayer("/api/tianditu/tile?layer=labels&x={x}&y={y}&z={z}", { maxZoom: 18 });
        function fallBack() {
          tiles.remove();
          labels.remove();
          setBasemap(false);
        }
        tiles.once("tileerror", fallBack).addTo(map);
        labels.once("tileerror", fallBack).addTo(map);
        setBasemap(true);
      }, () => { /* Optional basemap; the graticule and vectors are already available. */ });

    return () => {
      scope.cancel();
      map.remove();
    };
  }, [featureCollection]);

  return <>
    <p class="wp-preview-note" role="status">
      {featureCollection.features.length} {truncated ? "shown (slice limited)" : "features"} · {basemap ? "Tianditu" : "Offline graticule"}
    </p>
    <div class="wp-preview-map" ref={host} aria-label="Geographic preview" />
  </>;
}

export function GeoPackagePreview({ path, initial }: { path: string; initial: ViewerGeoPackage }) {
  const [layer, setLayer] = useState(initial.layer ?? "");
  const [loaded, setLoaded] = useState(initial);
  const [failure, setFailure] = useState<{ layer: string; message: string }>();

  useLayoutEffect(() => {
    if (layer === "" || layer === loaded.layer) return;
    const scope = createTaskScope();
    void scope.run((signal) => getJson(artifactUrl("gpkg", path, layer), ViewerGeoPackageSchema, signal), MAP_REQUEST_TIMEOUT)
      .then((value) => { if (value !== undefined) setLoaded(value); }, (error: unknown) => {
        setFailure({ layer, message: error instanceof Error ? error.message : String(error) });
      });
    return () => scope.cancel();
  }, [path, layer, loaded.layer]);

  if (initial.layers.length === 0) return <p class="wp-preview-note">This GeoPackage contains no feature layers.</p>;
  return <>
    <label class="wp-preview-layer">
      Feature layer
      <select value={layer} onChange={(event) => { setFailure(undefined); setLayer(event.currentTarget.value); }}>
        {initial.layers.map(({ name, srsId }) => <option key={name} value={name}>{name} · EPSG/SRS {srsId}</option>)}
      </select>
    </label>
    {loaded.layer === layer
      ? <SpatialPreview data={loaded} />
      : failure?.layer === layer
        ? <p class="wp-preview-error" role="alert">{failure.message}</p>
        : <p class="wp-preview-note" role="status">Loading layer…</p>}
  </>;
}
