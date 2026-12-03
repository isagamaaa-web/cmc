import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

/**
 * Admin authentication endpoints.
 *
 * The PIN is verified entirely on the server. A successful login seals an
 * httpOnly, SameSite=Strict session cookie — the browser never learns or stores
 * the PIN, and every privileged server function reads the session instead.
 */

const Pin = z.string().regex(/^[0-9]{6}$/);

export const adminLogin = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ pin: Pin }).strict().parse(data))
  .handler(async ({ data }) => {
    const auth = await import("@/lib/staff-auth.server");

    const throttle = auth.loginThrottle();
    if (!throttle.ok) {
      return {
        ok: false as const,
        error: `Too many attempts. Try again in ${throttle.retryAfter} seconds.`,
      };
    }

    const valid = await auth.verifyStaffPin(data.pin);
    if (!valid) {
      await auth.recordAudit("login_failed");
      return { ok: false as const, error: "Incorrect PIN." };
    }

    await auth.beginAdminSession();
    await auth.recordAudit("login_success");
    return { ok: true as const };
  });

export const adminLogout = createServerFn({ method: "POST" }).handler(async () => {
  const auth = await import("@/lib/staff-auth.server");
  await auth.endAdminSession();
  return { ok: true as const };
});

/** Cheap session probe used by the staff portal before rendering any data. */
export const getAdminSession = createServerFn({ method: "GET" }).handler(async () => {
  const auth = await import("@/lib/staff-auth.server");
  return { ok: await auth.isAdmin() };
});
