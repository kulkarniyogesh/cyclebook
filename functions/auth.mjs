/**
 * Cyclebook application identity primitives.
 *
 * Cyclebook owns its own accounts: an email + password pair registered by the
 * visitor, separate from any platform session. Passwords use PBKDF2-SHA256
 * through WebCrypto, which exists in both the Deno Function runtime and Node,
 * so this module is shared by the deployed Function and the local fixture
 * server without a second implementation.
 *
 * Chosen parameters: 150 000 iterations of PBKDF2-SHA256 over a 16-byte random
 * salt, stored alongside the iteration count so a future increase can still
 * verify old hashes. A per-account failure counter with a lockout window slows
 * credential stuffing, which is the realistic threat for a small public club
 * site; it is not a substitute for a managed identity provider.
 */

const PBKDF2_ITERATIONS = 150_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const TOKEN_BYTES = 32;
const SESSION_DAYS = 60;

const encoder = new TextEncoder();

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(value) {
  if (typeof value !== "string" || !/^[0-9a-f]*$/i.test(value) || value.length % 2 !== 0) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function randomBase64Url(byteLength) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function derive(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations }, key, HASH_BYTES * 8);
  return toHex(bits);
}

/** Fixed-length digest comparison without an early exit on the first mismatch. */
function digestEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, PBKDF2_ITERATIONS);
  return { algo: "pbkdf2_sha256", iterations: PBKDF2_ITERATIONS, salt: toHex(salt), hash };
}

/**
 * Verifies a candidate password. Returns `{ ok }`, plus `needs_rehash` when the
 * stored work factor is below the current one so sign-in can upgrade it.
 */
export async function verifyPassword(password, record) {
  if (!record || record.algo !== "pbkdf2_sha256") return { ok: false };
  const saltBytes = fromHex(record.salt);
  const iterations = Number(record.iterations);
  if (!saltBytes || !Number.isInteger(iterations) || iterations < 1_000) return { ok: false };
  const candidate = await derive(password, saltBytes, iterations);
  return { ok: digestEquals(candidate, String(record.hash)), needs_rehash: iterations < PBKDF2_ITERATIONS };
}

export function newSessionToken() {
  return randomBase64Url(TOKEN_BYTES);
}

/** Sessions are stored as a digest so a database read cannot mint a cookie. */
export async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return toHex(digest);
}

export function sessionExpiry(now = Date.now()) {
  return new Date(now + SESSION_DAYS * 86_400_000).toISOString();
}

export const SESSION_COOKIE = "__Host-cb_session";
export const SESSION_HEADER = "x-cyclebook-session";
export const SESSION_MAX_AGE = SESSION_DAYS * 86_400;

/**
 * `__Host-` requires Secure + Path=/ with no Domain attribute, which requires
 * HTTPS. Local development over plain HTTP cannot set it, so a plain name is
 * used only when the request is not on a secure origin.
 */
export function cookieFor(token, secure) {
  const base = `Max-Age=${SESSION_MAX_AGE}; Path=/; HttpOnly; SameSite=Lax`;
  const name = secure ? SESSION_COOKIE : "cb_session";
  return `${name}=${token}; ${secure ? `Secure; ${base}` : base}`;
}

export function readCookie(cookieHeader, name) {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

/** Shape checks only; the route decides whether an account may be created. */
export function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length < 5 || trimmed.length > 254) return null;
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(trimmed)) return null;
  return trimmed;
}

export function passwordProblem(password) {
  if (typeof password !== "string") return "weak_password";
  if (password.length < 10 || password.length > 200) return "weak_password";
  if (!/[A-Za-z]/.test(password)) return "weak_password";
  if (!/[0-9]/.test(password)) return "weak_password";
  return null;
}

export function normalizeName(value, fallback = "") {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/\s+/g, " ").trim().slice(0, 60);
  return cleaned || fallback;
}
