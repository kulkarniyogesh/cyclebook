import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { cn } from "@/lib/utils";
import type { GeoPoint } from "@/lib/types";

export interface MapMarker {
  id: string;
  lat: number;
  lng: number;
  /** Short label rendered inside the dot. */
  initial?: string;
  kind?: "meeting" | "live" | "self" | "stale";
  title?: string;
}

interface CycleMapProps {
  center: GeoPoint;
  zoom?: number;
  markers?: MapMarker[];
  /** The planned route, drawn under the people. */
  route?: GeoPoint[];
  /** Live accuracy ring around `center`, in metres. */
  accuracy?: number | null;
  className?: string;
  interactive?: boolean;
  onPick?: (point: GeoPoint) => void;
  /** Re-fit the viewport whenever the point set changes (people moving). */
  fit?: boolean;
}

const TILE_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

/**
 * Leaflet map with an honest degraded state.
 *
 * Tiles come from OpenStreetMap and need the network plus a permissive CSP. On a
 * moving phone connection either can fail, so the component never renders an
 * empty grey box: when tiles cannot be loaded it shows the coordinates and a
 * link into the platform maps app, which is what a cyclist actually needs.
 */
export function CycleMap({ center, zoom = 13, markers = [], route = [], accuracy, className, interactive = true, onPick, fit = true }: CycleMapProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  // What the viewport was last told to show, so a prop change can be recognised as a request to
  // move rather than as the map reacting to its own pan.
  const shownCentre = useRef<GeoPoint | null>(null);
  const shownZoom = useRef(zoom);
  const [tileFailure, setTileFailure] = useState(false);

  // One map instance per host element; React re-renders must not rebuild it.
  useEffect(() => {
    if (!host.current || map.current) return;
    const instance = L.map(host.current, {
      center: [center.lat, center.lng],
      zoom,
      zoomControl: interactive,
      attributionControl: true,
      dragging: interactive,
      scrollWheelZoom: false,
      keyboard: interactive,
    });
    const tiles = L.tileLayer(TILE_URL, { attribution: TILE_ATTRIBUTION, maxZoom: 19, crossOrigin: true });
    let failures = 0;
    tiles.on("tileerror", () => {
      failures += 1;
      if (failures >= 3) setTileFailure(true);
    });
    tiles.on("tileload", () => {
      failures = 0;
      setTileFailure(false);
    });
    tiles.addTo(instance);
    layer.current = L.layerGroup().addTo(instance);
    map.current = instance;
    if (onPick) instance.on("click", (event: L.LeafletMouseEvent) => onPick({ lat: +event.latlng.lat.toFixed(6), lng: +event.latlng.lng.toFixed(6) }));
    // Leaflet measures its box exactly once, at creation. When that box is still settling — a tab
    // that has never been painted, an iframe, a step that has just mounted, a phone whose URL bar is
    // collapsing — the map keeps the stale size and draws tiles into a rectangle nobody can see.
    // `window.resize` does not fire for any of those cases; a ResizeObserver does, and it also fires
    // on the first observation. This is only the sizing half of the story: a correctly sized map can
    // still paint blank if something else erases the inline transforms Leaflet uses to place its
    // panes and tiles. That erasure came from the page-reveal layer, and `dev/motion-check.mjs` pins
    // the rule that keeps animation out of the map subtree.
    const element = host.current;
    let observer: ResizeObserver | null = null;
    if (element && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => instance.invalidateSize());
      observer.observe(element);
    }
    const frame = requestAnimationFrame(() => instance.invalidateSize());
    return () => {
      if (observer) observer.disconnect();
      cancelAnimationFrame(frame);
      instance.remove();
      map.current = null;
      layer.current = null;
    };
    // `onPick` is intentionally captured once: the click handler is re-bound by
    // the effect below when the callback identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !onPick) return;
    const handler = (event: L.LeafletMouseEvent) => onPick({ lat: +event.latlng.lat.toFixed(6), lng: +event.latlng.lng.toFixed(6) });
    instance.on("click", handler);
    return () => {
      instance.off("click", handler);
    };
  }, [onPick]);

  // Redraw the point set. Positions change every poll, so this must stay cheap.
  useEffect(() => {
    const group = layer.current;
    if (!group) return;
    group.clearLayers();
    if (route.length > 1) {
      L.polyline(
        route.map((point) => [point.lat, point.lng] as [number, number]),
        { className: "cb-route-line", weight: 4, opacity: 0.85, dashArray: "6 7" },
      ).addTo(group);
    }
    if (accuracy && accuracy > 0) {
      L.circle([center.lat, center.lng], { radius: Math.min(accuracy * 2, 400), className: "cb-accuracy-ring", weight: 1, opacity: 0.5, fillOpacity: 0.08 }).addTo(group);
    }
    for (const marker of markers) {
      L.marker([marker.lat, marker.lng], {
        icon: L.divIcon({
          className: "",
          html: markerHtml(marker),
          iconSize: [marker.kind === "meeting" ? 26 : 30, marker.kind === "meeting" ? 26 : 30],
          iconAnchor: [marker.kind === "meeting" ? 13 : 15, marker.kind === "meeting" ? 13 : 15],
        }),
        keyboard: false,
        title: marker.title ?? marker.id,
      }).addTo(group);
    }
    if (fit && markers.length > 1) {
      const bounds = L.latLngBounds(markers.map((marker) => [marker.lat, marker.lng] as [number, number]).concat([[center.lat, center.lng]]));
      map.current?.fitBounds(bounds, { padding: [48, 48], maxZoom: 15, animate: false });
    }
  }, [markers, route, accuracy, center.lat, center.lng, fit]);

  /**
   * Follow the place the caller is pointing at.
   *
   * Nothing moved the viewport before: a pin set from a search 20 km away landed off-screen and the
   * map sat on the old centre, which is the other half of "the map is not doing anything". The move
   * is deliberately quiet about small changes — re-picking a pin a street away should not nudge the
   * map — and it stands aside entirely when `fit` is already framing several points.
   */
  useEffect(() => {
    const instance = map.current;
    const point: [number, number] = [center.lat, center.lng];
    const previous = shownCentre.current;
    shownCentre.current = { lat: center.lat, lng: center.lng };
    const zoomChanged = shownZoom.current !== zoom;
    if (!instance || Number.isNaN(center.lat) || Number.isNaN(center.lng)) return;
    if (fit && markers.length > 1) {
      shownZoom.current = zoom;
      return;
    }
    if (zoomChanged) {
      shownZoom.current = zoom;
      instance.setView(point, zoom, { animate: true });
      return;
    }
    if (!previous || (previous.lat === center.lat && previous.lng === center.lng)) return;
    const bounds = instance.getBounds();
    if (Number.isFinite(bounds.getCenter().lat) && bounds.pad(-0.2).contains(point)) return;
    instance.panTo(point, { animate: true });
  }, [center.lat, center.lng, zoom, fit, markers.length]);

  useEffect(() => {
    // A hidden tab must not keep repainting, and a resized window needs to
    // invalidate the cached tile size.
    const instance = map.current;
    if (!instance) return;
    const onResize = () => instance.invalidateSize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  if (tileFailure) return <MapFallback center={center} markers={markers} route={route} />;

  return (
    <div className={cn("relative overflow-hidden", className)}>
      <div ref={host} className="cb-map size-full" role="img" aria-label={describe(center, markers, route)} />
      {interactive && <span className="sr-only">Map data from OpenStreetMap.</span>}
    </div>
  );
}

function markerHtml(marker: MapMarker): string {
  const cls = marker.kind === "meeting" ? "cb-marker cb-marker-meeting" : marker.kind === "self" ? "cb-marker cb-marker-self" : marker.kind === "stale" ? "cb-marker cb-marker-stale" : "cb-marker cb-marker-live";
  const initial = marker.initial ? escapeHtml(marker.initial) : "";
  const title = marker.title ? `data-title="${escapeHtml(marker.title)}"` : "";
  return `<span class="${cls}" ${title}>${initial}</span>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character);
}

function describe(center: GeoPoint, markers: MapMarker[], route: GeoPoint[]): string {
  const people = markers.filter((marker) => marker.kind !== "meeting").length;
  return `${people} shared position${people === 1 ? "" : "s"} near ${center.lat.toFixed(3)}, ${center.lng.toFixed(3)}${route.length > 1 ? `, with a ${route.length}-point route drawn` : ""}.`;
}

/** No tiles: still give the rider the place, the distance and a way out. */
function MapFallback({ center, markers, route }: { center: GeoPoint; markers: MapMarker[]; route: GeoPoint[] }) {
  const deep = `geo:${center.lat},${center.lng}?q=${center.lat},${center.lng}`;
  return (
    <div className="cb-map-fallback flex size-full flex-col justify-between gap-3 p-4">
      <div>
        <p className="cb-label">Map tiles unavailable</p>
        <p className="mt-1 text-sm text-muted-foreground">
          The meet point is still valid. Opening it in your maps app works offline once cached.
        </p>
      </div>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div>
          <dt className="cb-label">Coordinates</dt>
          <dd className="cb-num">{center.lat.toFixed(4)}, {center.lng.toFixed(4)}</dd>
        </div>
        <div>
          <dt className="cb-label">People sharing</dt>
          <dd className="cb-num">{markers.filter((marker) => marker.kind !== "meeting").length}</dd>
        </div>
        <div>
          <dt className="cb-label">Route points</dt>
          <dd className="cb-num">{route.length}</dd>
        </div>
      </dl>
      <a className="cb-card cb-card-hover inline-flex w-fit items-center gap-2 px-3 py-2 text-sm font-semibold" href={deep}>
        Open in maps app
      </a>
    </div>
  );
}

/** Distance from the meet point, used by the event and live pages. */
export function formatDistance(from: GeoPoint | null, to: GeoPoint): string {
  if (!from) return "";
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = radians(to.lat - from.lat);
  const dLng = radians(to.lng - from.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(from.lat)) * Math.cos(radians(to.lat)) * Math.sin(dLng / 2) ** 2;
  const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`;
}
