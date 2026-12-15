import type { ApiErrorBody } from "./types";

/**
 * Same-origin client for the Cyclebook Edge Function.
 *
 * Session delivery is deliberately dual-channel: the Function sets an HttpOnly
 * cookie *and* returns a bearer token. The token rides in a custom header,
 * which survives the platform's default credential stripping if the cookie
 * channel is unavailable in a given deployment. `apiDiagnostics` reports which
 * channel the deployed runtime actually sees, so this is verifiable rather than
 * assumed.
 *
 * Writes are never silently replayed: a network failure after a mutation
 * produces `uncertain: true` so callers must re-read state instead of retrying.
 */

const BASE = "/functions/v1/app";
const TOKEN_KEY = "cyclebook.session";
const HEADER = "X-Cyclebook-Session";
/** The gateway's own code for "this site address is private". */
const GATEWAY_LOGIN = "sites_gateway_login_required";

/** Only a non-empty string counts as an error code; anything else is no code. */
function codeOf(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export type RequestOutcome = "ok" | "uncertain" | "rejected";

export class ApiError extends Error {
  code: string;
  status: number;
  /** The request may have reached the server; its effect is unknown. */
  uncertain: boolean;
  fields: Record<string, string>;

  constructor(code: string, status = 0, uncertain = false, fields: Record<string, string> = {}) {
    super(messages[code] ?? code);
    this.code = code;
    this.status = status;
    this.uncertain = uncertain;
    this.fields = fields;
  }
}

/** Human sentences for every code the Function can return. Never raw server text. */
const messages: Record<string, string> = {
  login_required: "Sign in to continue.",
  session_expired: "Your session expired. Sign in again.",
  not_found: "That is no longer here, or you do not have access to it.",
  forbidden: "You do not have access to do that.",
  invalid_input: "Check the highlighted fields and try again.",
  email_taken: "That email already has a Cyclebook account. Try signing in.",
  bad_credentials: "Email or password is not right.",
  weak_password: "Use at least 10 characters, including a letter and a number.",
  write_conflict: "Someone changed this at the same time. Reload before editing again.",
  idempotency_conflict: "That action does not match the one already recorded.",
  capacity_full: "That event is at its capacity limit.",
  already_responded: "Your response was already recorded.",
  already_recording: "You already have a ride recording. End it before starting another.",
  ride_closed: "That ride is closed, so it takes no more points.",
  not_a_member: "Join the group first.",
  rate_limited: "Too many attempts. Wait a moment and try again.",
  payload_too_large: "That is too long.",
  invalid_response: "Unexpected reply from the server. Reload to check the current state.",
  site_locked: "This site address is protected by Qoder sign-in. Sign in there, then reload.",
  network_error: "Connection interrupted. The result of that action is unknown.",
  offline: "You appear to be offline. Reconnect and try again.",
  backend_not_configured: "The data service is not set up for this site yet.",
  database_not_configured: "The data service is not set up for this site yet.",
  database_credential_rejected: "The data service is unavailable right now. Try again shortly.",
  storage_unavailable: "File service is unavailable right now.",
  service_unavailable: "Part of Cyclebook is unavailable right now. Try again shortly.",
};

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return messages[error.code] ?? error.message ?? messages.invalid_response;
  if (error instanceof Error) return error.message || messages.invalid_response;
  return messages.invalid_response;
}

export function getToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(value: string | null): void {
  try {
    if (value) window.localStorage.setItem(TOKEN_KEY, value);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* Private browsing: the HttpOnly cookie channel still carries the session. */
  }
}

let unauthorizedHandler: (() => void) | null = null;

/** Registered by the auth provider so one place decides what a 401 means. */
export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Public reads that must not send the session token. */
  anonymous?: boolean;
}

export async function apiCall<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const isWrite = method !== "GET";

  const url = new URL(BASE + path, window.location.origin);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const token = options.anonymous ? null : getToken();
  if (token) headers[HEADER] = token;
  if (isWrite) headers["Content-Type"] = "application/json";
  if (isWrite && options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

  let response: Response;
  try {
    response = await fetch(url.pathname + url.search, {
      method,
      headers,
      credentials: "same-origin",
      body: isWrite ? JSON.stringify(options.body ?? {}) : undefined,
      signal: options.signal ?? AbortSignal.timeout(method === "GET" ? 15_000 : 25_000),
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "AbortError" && options.signal?.aborted) throw cause;
    // A timeout or drop after the request left the device cannot be unwound.
    throw new ApiError(isWrite ? "network_error" : navigator.onLine === false ? "offline" : "network_error", 0, isWrite);
  }

  const contentType = response.headers.get("content-type") ?? "";
  // A gateway login page arrives as HTML with a 200; treat it as a failed call.
  if (!contentType.includes("application/json")) {
    if (response.status === 401) {
      unauthorizedHandler?.();
      throw new ApiError("login_required", 401);
    }
    throw new ApiError("invalid_response", response.status, isWrite);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError("invalid_response", response.status, isWrite);
  }

  if (!response.ok) {
    const payload = (body ?? {}) as ApiErrorBody;
    // Two envelopes can answer: the Function's `{ error }`, and the Sites gateway's
    // `{ code }` when a request is refused before the Function runs. Every call on a
    // private site takes the second path, so reading only the first turns "this
    // address needs a sign-in" into a bogus "unexpected reply from the server".
    const raw = codeOf(payload.error) ?? codeOf(payload.code) ?? "invalid_response";
    const locked = raw === GATEWAY_LOGIN;
    // A gateway refusal says nothing about the Cyclebook session, so it must not
    // discard it — the person is signed in, the address simply refused the call.
    if (!locked && (raw === "login_required" || response.status === 401)) unauthorizedHandler?.();
    throw new ApiError(locked ? "site_locked" : raw, response.status, response.status >= 500 || response.status === 408, payload.fields ?? {});
  }

  return body as T;
}

/**
 * Fetch a non-JSON body — today that is only a GPX track — with the same session header and the
 * same error vocabulary as `apiCall`.
 *
 * It is a separate function rather than a flag on `apiCall` because the whole of `apiCall` assumes
 * a JSON envelope: a `content-disposition` attachment is not a malformed reply, and treating it as
 * one would turn a working download into "unexpected reply from the server".
 */
export async function apiBlob(path: string, options: { query?: Record<string, string | number | undefined>; anonymous?: boolean } = {}): Promise<{ blob: Blob; filename: string | null }> {
  const url = new URL(BASE + path, window.location.origin);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = { Accept: "*/*" };
  const token = options.anonymous ? null : getToken();
  if (token) headers[HEADER] = token;

  let response: Response;
  try {
    response = await fetch(url.pathname + url.search, { method: "GET", headers, credentials: "same-origin", signal: AbortSignal.timeout(25_000) });
  } catch {
    throw new ApiError(navigator.onLine === false ? "offline" : "network_error", 0);
  }

  if (!response.ok) {
    // The body may be a gateway HTML page, so read the status rather than parse it.
    if (response.status === 401) {
      unauthorizedHandler?.();
      throw new ApiError("login_required", 401);
    }
    throw new ApiError(response.status === 403 ? "forbidden" : response.status === 404 ? "not_found" : "invalid_response", response.status);
  }

  const disposition = response.headers.get("content-disposition") ?? "";
  const named = /filename="?([^";]+)"?/i.exec(disposition);
  return { blob: await response.blob(), filename: named?.[1] ?? null };
}

/** Fresh UUID per intended write, retained by the caller for recovery. */
export function newKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export interface Diagnostics {
  ok: boolean;
  sees_cookie: boolean;
  sees_session_header: boolean;
  sees_authorization: boolean;
  runtime: string;
}

/**
 * Credential-free probe used by the status strip and by acceptance testing to
 * learn whether the deployed ingress forwards cookies, or only custom headers.
 */
export function apiDiagnostics(): Promise<Diagnostics> {
  return apiCall<Diagnostics>("/api/health", { anonymous: true });
}
