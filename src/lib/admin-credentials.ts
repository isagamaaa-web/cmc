import { ADMIN_EMAIL } from "@/lib/clinic-data";

/**
 * Device-local admin *email* preference.
 *
 * This is not a security boundary: it only decides when the PIN dialog opens.
 * Authentication itself happens on the server (see staff-auth.server.ts), and
 * the PIN is never stored in the browser.
 */

const CRED_KEY = "cmc_admin_cred";

export const DEFAULT_ADMIN_EMAIL = ADMIN_EMAIL;

export function getAdminEmail(): string {
  if (typeof window === "undefined") return DEFAULT_ADMIN_EMAIL;
  try {
    const raw = localStorage.getItem(CRED_KEY);
    if (!raw) return DEFAULT_ADMIN_EMAIL;
    const parsed = JSON.parse(raw) as { email?: unknown };
    return typeof parsed.email === "string" && parsed.email.trim()
      ? parsed.email.trim().toLowerCase()
      : DEFAULT_ADMIN_EMAIL;
  } catch {
    return DEFAULT_ADMIN_EMAIL;
  }
}

export function isAdminEmail(email: string): boolean {
  return email.trim().toLowerCase() === getAdminEmail().trim().toLowerCase();
}

export function setAdminEmail(email: string): void {
  try {
    localStorage.setItem(
      CRED_KEY,
      JSON.stringify({ email: email.trim().toLowerCase(), updatedAt: new Date().toISOString() }),
    );
  } catch {
    /* ignore */
  }
}
