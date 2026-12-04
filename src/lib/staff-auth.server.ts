/**
 * Server-only staff authentication.
 *
 * The PIN is verified against a PBKDF2 hash stored in the service-role-only
 * `app_settings` table. A successful login seals an httpOnly admin session
 * cookie, so no PIN ever has to live in browser storage or travel with every
 * admin request.
 */

import { deleteCookie, getCookie, getRequest, setCookie } from "@tanstack/react-start/server";
import { clientIp, constantTimeEqual, hmacHex, rateLimit, sha256Hex } from "@/lib/security.server";

const PIN_SETTING_KEY = "staff_pin_hash";
const LEGACY_SALT = "cmc::staff::v1::";
const LEGACY_DEFAULT_PIN = "999950";
const PBKDF2_ITERATIONS = 210_000;
const SESSION_NAME = "cmc_admin";
const SESSION_TTL_SECONDS = 60 * 60 * 8;

/* ------------------------------- session -------------------------------- */

type AdminSession = { admin: true; exp: number };

function encodeBase64Url(value: string): string {
  return btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value: string): string | null {
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/");
    return atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  } catch {
    return null;
  }
}

async function sealSession(session: AdminSession): Promise<string> {
  const payload = encodeBase64Url(JSON.stringify(session));
  const signature = await hmacHex(`admin-session:${payload}`);
  return `${payload}.${signature}`;
}

async function readSession(): Promise<AdminSession | null> {
  const raw = getCookie(SESSION_NAME);
  if (!raw) return null;

  const [payload, signature, ...rest] = raw.split(".");
  if (!payload || !signature || rest.length) return null;

  const expected = await hmacHex(`admin-session:${payload}`);
  if (!constantTimeEqual(expected, signature)) return null;

  const decoded = decodeBase64Url(payload);
  if (!decoded) return null;

  try {
    const session = JSON.parse(decoded) as Partial<AdminSession>;
    if (session.admin !== true) return null;
    if (typeof session.exp !== "number" || session.exp * 1000 <= Date.now()) return null;
    return { admin: true, exp: session.exp };
  } catch {
    return null;
  }
}

const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: "strict" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: SESSION_TTL_SECONDS,
};

export async function isAdmin(): Promise<boolean> {
  try {
    return (await readSession()) !== null;
  } catch (error) {
    console.error("[auth] Could not read the admin session:", error);
    return false;
  }
}

export async function beginAdminSession(): Promise<void> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  setCookie(SESSION_NAME, await sealSession({ admin: true, exp }), SESSION_COOKIE_OPTIONS);
}

export async function endAdminSession(): Promise<void> {
  deleteCookie(SESSION_NAME, {
    path: "/",
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
  });
}

/* -------------------------------- hashing -------------------------------- */

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function derivePin(
  pin: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPin(pin: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derivePin(pin, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(hash)}`;
}

async function verifyPinHash(stored: string, pin: string): Promise<boolean> {
  if (stored.startsWith("pbkdf2$")) {
    const parts = stored.split("$");
    if (parts.length !== 4) return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations < 100_000) return false;
    try {
      const expected = fromBase64(parts[3]!);
      const actual = await derivePin(pin, fromBase64(parts[2]!), iterations);
      if (expected.length !== actual.length) return false;
      let diff = 0;
      for (let i = 0; i < expected.length; i += 1) {
        diff |= expected[i]! ^ actual[i]!;
      }
      return diff === 0;
    } catch {
      return false;
    }
  }

  // Legacy unsalted SHA-256 hash. A successful login upgrades it in place.
  return constantTimeEqual(await sha256Hex(LEGACY_SALT + pin), stored);
}

/* -------------------------------- storage -------------------------------- */

/**
 * The Supabase host can drop a connection intermittently. Retry transient
 * failures so a blip doesn't lock staff out of their own portal.
 */
async function withDbRetry<T extends { error: unknown }>(
  run: () => Promise<T>,
  attempts = 4,
): Promise<T> {
  let last: T | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await run();
      if (!result.error) return result;
      last = result;
    } catch (error) {
      if (attempt === attempts) throw error;
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  return last as T;
}

async function readPinHash(): Promise<{ ok: boolean; stored: string }> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await withDbRetry(
      async () =>
        await supabaseAdmin
          .from("app_settings")
          .select("value")
          .eq("key", PIN_SETTING_KEY)
          .maybeSingle(),
    );
    if (error) {
      console.error("[auth] Could not read the staff PIN:", error.message);
      return { ok: false, stored: "" };
    }
    return { ok: true, stored: (data as { value?: string } | null)?.value ?? "" };
  } catch (error) {
    console.error("[auth] Staff PIN store unavailable:", error);
    return { ok: false, stored: "" };
  }
}

export async function savePinHash(hash: string): Promise<boolean> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await withDbRetry(
      async () =>
        await supabaseAdmin
          .from("app_settings")
          .upsert(
            { key: PIN_SETTING_KEY, value: hash, updated_at: new Date().toISOString() },
            { onConflict: "key" },
          ),
    );
    if (error) {
      console.error("[auth] Could not save the staff PIN:", error.message);
      return false;
    }
    return true;
  } catch (error) {
    console.error("[auth] Could not save the staff PIN:", error);
    return false;
  }
}

export async function setStaffPinHash(pin: string): Promise<boolean> {
  return savePinHash(await hashPin(pin));
}

/* ------------------------------ verification ----------------------------- */

/**
 * Verifies the staff PIN. Fails closed: a database error, a missing hash, or
 * the old published `999950` hash always denies access. On a fresh database the
 * secret `ADMIN_STAFF_PIN` environment variable is the only bootstrap path.
 */
export async function verifyStaffPin(pin: string): Promise<boolean> {
  if (!/^[0-9]{6}$/.test(pin)) return false;

  const { ok, stored } = await readPinHash();
  if (!ok) return false;

  const envPin = process.env["ADMIN_STAFF_PIN"]?.trim() ?? "";
  const retiredDefaultHash = await sha256Hex(LEGACY_SALT + LEGACY_DEFAULT_PIN);
  const isRetiredDefault = stored === retiredDefaultHash;

  if (stored && !isRetiredDefault) {
    const valid = await verifyPinHash(stored, pin);
    if (valid && !stored.startsWith("pbkdf2$")) {
      await savePinHash(await hashPin(pin));
    }
    return valid;
  }

  if (!envPin || envPin === LEGACY_DEFAULT_PIN) {
    console.warn("[auth] No usable staff PIN configured. Set ADMIN_STAFF_PIN to bootstrap access.");
    return false;
  }
  if (!constantTimeEqual(envPin, pin)) return false;
  return setStaffPinHash(pin);
}

/** Per-IP plus a global cap so rotating addresses does not make guessing cheap. */
export function loginThrottle(): { ok: boolean; retryAfter: number } {
  let ip = "unknown";
  try {
    ip = clientIp(getRequest().headers);
  } catch {
    /* keep the shared bucket */
  }

  const byIp = rateLimit(`admin-login:ip:${ip}`, 8, 10 * 60_000);
  if (!byIp.ok) return byIp;

  const global = rateLimit("admin-login:global", 60, 10 * 60_000);
  if (!global.ok) return global;

  return { ok: true, retryAfter: 0 };
}

/* --------------------------------- audit --------------------------------- */

/**
 * Writes to the service-role-only `admin_audit` table. Failures are logged and
 * ignored so a missing migration can never break staff actions.
 */
export async function recordAudit(
  action: string,
  targetId?: string | null,
  detail?: string | null,
): Promise<void> {
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from("admin_audit").insert({
      action,
      target_id: targetId ?? null,
      detail: detail ?? null,
    });
    if (error) {
      console.warn("[audit] Could not record action:", action, error.message);
    }
  } catch (error) {
    console.warn(
      "[audit] Could not record action:",
      action,
      error instanceof Error ? error.message : String(error),
    );
  }
}
