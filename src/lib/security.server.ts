/**
 * Server-only security primitives.
 *
 * Never import this module from client-reachable code (routes, components or a
 * top-level import in `*.functions.ts`). Server functions import it lazily
 * inside the handler so it is stripped from the browser bundle.
 */

const encoder = new TextEncoder();

export function bytesToHex(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** Length-independent comparison so timing cannot reveal how much matched. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(digest);
}

/**
 * High-entropy secret used to sign capability tokens and to seal the admin
 * session cookie. The dedicated variable wins; the service-role key is also
 * server-only and high-entropy, so it is a safe fallback.
 */
export function serverSecret(): string {
  const secret =
    process.env["ADMIN_SESSION_SECRET"]?.trim() ||
    process.env["SUPABASE_SERVICE_ROLE_KEY"]?.trim() ||
    "";
  if (secret.length < 32) {
    throw new Error("Missing high-entropy ADMIN_SESSION_SECRET.");
  }
  return secret;
}

let hmacKeyPromise: Promise<CryptoKey> | undefined;

async function hmacKey(): Promise<CryptoKey> {
  hmacKeyPromise ??= (async () => {
    // Derive a fixed-length key so a short env value is still usable.
    const digest = await crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`cmc::hmac::v2::${serverSecret()}`),
    );
    return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
  })();
  return hmacKeyPromise;
}

export async function hmacHex(message: string): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(), encoder.encode(message));
  return bytesToHex(signature);
}

/**
 * Capability token for one appointment. It is returned only to the device that
 * created the booking (or proved ownership of an older booking), so knowing an
 * appointment UUID is no longer enough to reschedule it.
 */
export async function appointmentToken(id: string): Promise<string> {
  return (await hmacHex(`appointment:${id}`)).slice(0, 43);
}

export async function verifyAppointmentToken(id: string, token: unknown): Promise<boolean> {
  if (typeof token !== "string" || !/^[a-f0-9]{43}$/.test(token)) return false;
  return constantTimeEqual(await appointmentToken(id), token);
}

/* ----------------------------- rate limiting ----------------------------- */

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export function rateLimit(
  key: string,
  max: number,
  windowMs: number,
): { ok: boolean; retryAfter: number } {
  const now = Date.now();
  if (buckets.size > 20_000) {
    for (const [bucketKey, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(bucketKey);
    }
  }

  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, retryAfter: 0 };
  }

  current.count += 1;
  if (current.count > max) {
    return {
      ok: false,
      retryAfter: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
    };
  }
  return { ok: true, retryAfter: 0 };
}

/**
 * Best-effort client identity.
 *
 * On managed platforms the platform-injected header wins. Otherwise we take the
 * LAST `X-Forwarded-For` hop — the one appended by our own edge — so a caller
 * cannot rotate the limiter key by prepending a spoofed address.
 */
export function clientIp(headers: Headers): string {
  const candidates = [
    headers.get("x-vercel-forwarded-for"),
    headers.get("cf-connecting-ip"),
    headers.get("x-real-ip"),
  ];
  for (const candidate of candidates) {
    if (candidate?.trim()) return candidate.split(",")[0]!.trim();
  }

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length) return parts[parts.length - 1]!;
  }
  return "unknown";
}

/* --------------------------- outbound URL safety --------------------------- */

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

function isPrivateIp(host: string): boolean {
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  const v6 = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!v6.includes(":")) return false;
  if (v6 === "::" || v6 === "::1") return true;
  if (v6.startsWith("fc") || v6.startsWith("fd")) return true; // unique local
  if (v6.startsWith("fe80") || v6.startsWith("fec0")) return true; // link/site local

  // IPv4-mapped/compatible forms, e.g. ::ffff:7f00:1 or ::7f00:1. The URL parser
  // expands dotted forms; these hex forms must be converted before checking.
  const mapped = v6.match(/^(?:::ffff:|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = Number.parseInt(mapped[1]!, 16);
    const lo = Number.parseInt(mapped[2]!, 16);
    return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (v6.startsWith("::ffff:")) return isPrivateIp(v6.slice(7));
  return false;
}

/**
 * Validates an operator-supplied outbound URL. Only public HTTPS endpoints are
 * allowed; loopback, private ranges, link-local and cloud-metadata hosts are
 * rejected to prevent server-side request forgery.
 */
export function safeOutboundUrl(
  raw: string,
  options: { allowHost?: (host: string) => boolean } = {},
): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }

  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || BLOCKED_HOSTS.has(host)) return null;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    return null;
  }
  if (isPrivateIp(host)) return null;
  if (options.allowHost && !options.allowHost(host)) return null;

  return url;
}

export function isSupabaseHost(host: string): boolean {
  return host === "supabase.co" || host.endsWith(".supabase.co");
}
