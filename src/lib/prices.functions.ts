import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

/**
 * Shared (cross-device) service pricing.
 * Reads are public; writes require the staff PIN, verified server-side against
 * a hash stored in a table that is unreadable by the Data API roles.
 */

export type PriceRow = { title: string; price: string };

const TITLE = z.string().trim().min(2).max(120);
const PRICE = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[0-9A-Za-z ,.\-–—/+()ETBetb]*$/, "Price contains unsupported characters");

export const listPrices = createServerFn({ method: "GET" }).handler(async () => {
  const { getDataClient } = await import("@/lib/integrations.server");
  const { data, error } = await (
    await getDataClient()
  )
    .from("service_prices")
    .select("title, price")
    .order("title");
  if (error) return [] as PriceRow[];
  return (data ?? []) as PriceRow[];
});

// Write access requires a live admin session plus the current staff PIN.
export const updatePrices = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        pin: z.string().regex(/^[0-9]{6}$/),
        updates: z
          .array(z.object({ title: TITLE, price: PRICE }))
          .min(1)
          .max(50),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const [{ getRequest }, { clientIp, rateLimit }, auth] = await Promise.all([
      import("@tanstack/react-start/server"),
      import("@/lib/security.server"),
      import("@/lib/staff-auth.server"),
    ]);

    if (!(await auth.isAdmin())) {
      return { ok: false as const, error: "Please sign in again." };
    }

    let ip = "unknown";
    try {
      ip = clientIp(getRequest().headers);
    } catch {
      /* shared bucket */
    }
    const gate = rateLimit(`prices:${ip}`, 10, 60_000);
    if (!gate.ok) {
      return { ok: false as const, error: "Too many attempts. Try again shortly." };
    }

    if (!(await auth.verifyStaffPin(data.pin))) {
      return { ok: false as const, error: "Incorrect staff PIN." };
    }

    const { getDataClient } = await import("@/lib/integrations.server");
    const dataDb = await getDataClient();

    const rows = data.updates.map((u) => ({
      title: u.title,
      price: u.price,
      updated_at: new Date().toISOString(),
    }));
    const { error } = await dataDb.from("service_prices").upsert(rows, {
      onConflict: "title",
    });
    if (error) return { ok: false as const, error: "Could not save prices. Try again." };

    await auth.recordAudit("prices_updated", null, `${rows.length} row(s)`);
    return { ok: true as const, saved: rows.length };
  });
