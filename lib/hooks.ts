import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeError } from "./api";
import { haversineMeters } from "./format";
import type { GeoPoint } from "./types";

/**
 * Shared behaviour hooks: background polling that respects the tab, live
 * connection state, and a geolocation provider that never asks the operating
 * system for permission until the person has chosen to share.
 */

/**
 * One read-only data loader for every page. `deps` are the primitive keys that
 * make the call meaningful (an id, a filter); the loader is re-run when they
 * change, and a superseded response is dropped rather than painted.
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const saved = useRef(fn);
  saved.current = fn;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    saved
      .current()
      .then((value) => {
        if (cancelled) return;
        setData(value);
        setLoading(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(describeError(cause));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return useMemo(() => ({ data, error, loading, reload, setData }), [data, error, loading, reload]);
}


/**
 * Polls while the tab is visible and the browser reports a connection. Pausing
 * on a hidden tab is the main battery saving on a phone riding between
 * coverage, so the first tick after returning is immediate.
 */
export function usePoll(fn: () => void, intervalMs: number, enabled: boolean): void {
  const saved = useRef(fn);
  saved.current = fn;

  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    let cancelled = false;

    const tick = () => {
      if (cancelled) return;
      if (document.visibilityState === "visible" && navigator.onLine !== false) void saved.current();
    };

    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        tick();
        schedule();
      }, intervalMs);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        tick();
        schedule();
      }
    };

    tick();
    schedule();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, enabled]);
}

/** Re-runs `fn` on an interval while `enabled`, without the visibility gate. */
export function useInterval(fn: () => void, intervalMs: number, enabled = true): void {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => void saved.current(), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs, enabled]);
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(navigator.onLine !== false);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

export type GeoStatus = "idle" | "requesting" | "granted" | "denied" | "unsupported" | "unavailable";

interface GeoState {
  status: GeoStatus;
  point: GeoPoint | null;
  /** metres; the device's own estimate of horizontal accuracy. */
  accuracy: number | null;
  heading: number | null;
  speedKph: number | null;
  updatedAt: number | null;
  /** True when the browser reports the permission as already refused. */
  permanentlyDenied: boolean;
  request: () => Promise<GeoPoint | null>;
  watch: (on: boolean) => void;
  error: string | null;
}

/** Whether the browser lets us read the geolocation permission before prompting. */
function canQueryPermission(): boolean {
  return typeof navigator !== "undefined" && Boolean(navigator.permissions?.query);
}

/**
 * One place that owns the geolocation lifecycle. `request()` must be called
 * from a user gesture so the browser's prompt follows an on-screen explanation
 * rather than appearing cold on a first visit.
 */
export function useGeo(): GeoState {
  const supported = typeof navigator !== "undefined" && "geolocation" in navigator;
  const [status, setStatus] = useState<GeoStatus>(supported ? "idle" : "unsupported");
  const [point, setPoint] = useState<GeoPoint | null>(null);
  const [accuracy, setAccuracy] = useState<number | null>(null);
  const [heading, setHeading] = useState<number | null>(null);
  const [speedKph, setSpeedKph] = useState<number | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [permanentlyDenied, setPermanentlyDenied] = useState(false);
  const watchId = useRef<number | null>(null);

  useEffect(() => {
    if (!canQueryPermission()) return;
    let cancelled = false;
    navigator.permissions!
      .query({ name: "geolocation" as PermissionName })
      .then((result) => {
        if (cancelled) return;
        if (result.state === "denied") {
          setStatus("denied");
          setPermanentlyDenied(true);
        } else if (result.state === "granted") {
          setStatus("granted");
        }
        result.onchange = () => {
          if (result.state === "denied") {
            setPermanentlyDenied(true);
            setStatus("denied");
          } else if (result.state === "granted") {
            setStatus("granted");
          }
        };
      })
      .catch(() => {
        /* Not all browsers expose the permission; the prompt path still works. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const applyPosition = useCallback((position: GeolocationPosition) => {
    const coords = position.coords;
    setPoint({ lat: coords.latitude, lng: coords.longitude });
    setAccuracy(Number.isFinite(coords.accuracy) ? coords.accuracy : null);
    // Heading arrives in radians and speed in m/s; both are null when the device
    // cannot estimate them, which is not the same as zero.
    setHeading(coords.heading != null && Number.isFinite(coords.heading) ? (coords.heading * 180) / Math.PI : null);
    setSpeedKph(coords.speed != null && Number.isFinite(coords.speed) && coords.speed >= 0 ? coords.speed * 3.6 : null);
    setUpdatedAt(Date.now());
    setStatus("granted");
    setError(null);
  }, []);

  const request = useCallback(async () => {
    if (!supported) {
      setStatus("unsupported");
      setError("unsupported");
      return null;
    }
    setStatus("requesting");
    setError(null);
    return new Promise<GeoPoint | null>((resolve) => {
      let settled = false;
      const finish = (value: GeoPoint | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      navigator.geolocation.getCurrentPosition(
        (position) => {
          applyPosition(position);
          finish({ lat: position.coords.latitude, lng: position.coords.longitude });
        },
        (geoError) => {
          if (geoError.code === geoError.PERMISSION_DENIED) {
            setStatus("denied");
            setPermanentlyDenied(true);
            setError("denied");
          } else if (geoError.code === geoError.TIMEOUT) {
            setStatus("unavailable");
            setError("timeout");
          } else {
            setStatus("unavailable");
            setError("unavailable");
          }
          finish(null);
        },
        { enableHighAccuracy: true, timeout: 12_000, maximumAge: 30_000 },
      );
      // A device with no GPS fix can leave the callback pending indefinitely.
      // getCurrentPosition cannot be cancelled, so the caller is released after
      // 15s and a position that arrives late only updates the state it reports.
      window.setTimeout(() => {
        if (settled) return;
        setStatus("unavailable");
        setError("timeout");
        finish(null);
      }, 15_000);
    });
  }, [supported, applyPosition]);

  const watch = useCallback(
    (on: boolean) => {
      if (!supported) return;
      if (watchId.current !== null) {
        navigator.geolocation.clearWatch(watchId.current);
        watchId.current = null;
      }
      if (!on) return;
      watchId.current = navigator.geolocation.watchPosition(
        applyPosition,
        (geoError) => {
          if (geoError.code === geoError.PERMISSION_DENIED) {
            setStatus("denied");
            setPermanentlyDenied(true);
            setError("denied");
          } else {
            setStatus("unavailable");
            setError("unavailable");
          }
        },
        { enableHighAccuracy: true, timeout: 20_000, maximumAge: 5_000 },
      );
    },
    [supported, applyPosition],
  );

  useEffect(
    () => () => {
      if (watchId.current !== null) navigator.geolocation.clearWatch(watchId.current);
    },
    [],
  );

  return useMemo(
    () => ({ status, point, accuracy, heading, speedKph, updatedAt, permanentlyDenied, request, watch, error }),
    [status, point, accuracy, heading, speedKph, updatedAt, permanentlyDenied, request, watch, error],
  );
}

/** Distance in km from the viewer to an event's meeting point. */
export function distanceKm(from: GeoPoint | null, to: { lat: number | null; lng: number | null } | null | undefined): number | null {
  if (!from || !to || to.lat === null || to.lng === null) return null;
  return haversineMeters(from, { lat: to.lat, lng: to.lng }) / 1000;
}

/**
 * Remembers the last known location in localStorage so "near you" works before
 * the person has agreed to share, and offline. Only written after an explicit
 * grant, and cleared with the rest of the device state on sign-out.
 */
const LAST_KNOWN = "cyclebook.last_location";

export function readCachedLocation(): GeoPoint | null {
  try {
    const raw = window.localStorage.getItem(LAST_KNOWN);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { lat?: unknown; lng?: unknown };
    if (typeof parsed.lat === "number" && typeof parsed.lng === "number") return { lat: parsed.lat, lng: parsed.lng };
  } catch {
    /* ignore malformed cache */
  }
  return null;
}

export function writeCachedLocation(point: GeoPoint): void {
  try {
    window.localStorage.setItem(LAST_KNOWN, JSON.stringify(point));
  } catch {
    /* ignore quota / private mode */
  }
}

export function clearCachedLocation(): void {
  try {
    window.localStorage.removeItem(LAST_KNOWN);
  } catch {
    /* ignore */
  }
}
