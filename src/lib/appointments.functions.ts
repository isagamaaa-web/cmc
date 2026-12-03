import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Database } from "@/integrations/supabase/types";
import { ALL_SERVICES } from "@/lib/clinic-data";

/**
 * Appointment persistence.
 *
 * Everything runs through server functions so the browser never needs a direct
 * connection to Supabase. The server holds the service-role credentials, which
 * means bookings keep working even when the patient's device cannot reach the
 * Supabase host directly (a common cause of the "you are offline" false alarm).
 *
 * Access rules:
 *  - Booking is public but rate-limited.
 *  - Reading/writing one appointment requires the capability token issued when
 *    the booking was created (or claimed with the phone number on file).
 *  - Staff operations require the sealed admin session cookie.
 */

export type AppointmentRow = Database["public"]["Tables"]["appointments"]["Row"];

const ID = z.string().uuid();
const PHONE = z
  .string()
  .trim()
  .regex(/^\+251[0-9]{9}$/, "Phone must be +251 followed by 9 digits");
const EMAIL = z.string().trim().email().max(120);
const SERVICE = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => ALL_SERVICES.includes(value), "Unknown service");

function dateInRange(value: string): boolean {
  const today = new Date().toISOString().slice(0, 10);
  const max = new Date();
  max.setDate(max.getDate() + 60);
  return value >= today && value <= max.toISOString().slice(0, 10);
}

const DATE = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
  .refine(dateInRange, "Date must be between today and 60 days ahead");
const TOKEN = z.string().trim().min(1).max(200);

const bookingInput = z.object({
  id: ID.optional(),
  name: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(/^[\p{L}\p{M}\s.'-]+$/u, "Name contains unsupported characters"),
  phone: PHONE,
  email: EMAIL.optional().or(z.literal("")),
  date: DATE,
  service: SERVICE,
  notes: z.string().trim().max(500).optional().or(z.literal("")),
});

const rescheduleInput = z.object({
  id: ID,
  token: TOKEN,
  phone: PHONE,
  date: DATE,
  service: SERVICE,
});

/**
 * The Supabase host can be flaky on some networks. Retry transient failures a
 * few times before giving up, so a single dropped connection doesn't surface as
 * "offline" or lose a booking.
 */
async function retryRequest<T>(
  run: () => Promise<T>,
  shouldRetry: (value: T) => boolean,
  attempts = 4,
): Promise<T> {
  let value = await run();
  for (let i = 1; i < attempts && shouldRetry(value); i++) {
    await new Promise((resolve) => setTimeout(resolve, 400 * i));
    value = await run();
  }
  return value;
}

const hasError = (result: { error: unknown }) => !!result.error;

/** Request-scoped rate limiting keyed by the client address. */
async function limit(bucket: string, max: number, windowMs: number) {
  const [{ getRequest }, { clientIp, rateLimit }] = await Promise.all([
    import("@tanstack/react-start/server"),
    import("@/lib/security.server"),
  ]);
  let ip = "unknown";
  try {
    ip = clientIp(getRequest().headers);
  } catch {
    /* fall back to the shared bucket */
  }
  return rateLimit(`${bucket}:${ip}`, max, windowMs);
}

function normalizePhone(value: string | null | undefined): string {
  return (value ?? "").replace(/[^0-9]/g, "");
}

/** Folds the optional email into the free-text notes column (the table has no email column). */
function composeNotes(email?: string, notes?: string): string | null {
  const parts: string[] = [];
  if (email?.trim()) parts.push(`Email: ${email.trim()}`);
  if (notes?.trim()) parts.push(notes.trim());
  return parts.length ? parts.join("\n") : null;
}

export const createAppointment = createServerFn({ method: "POST" })
  .validator((data: unknown) => bookingInput.parse(data))
  .handler(async ({ data }) => {
    const gate = await limit("booking", 10, 10 * 60_000);
    if (!gate.ok) {
      return {
        ok: false as const,
        error: `Too many booking attempts. Please try again in ${gate.retryAfter} seconds.`,
      };
    }

    const [{ supabaseAdmin }, { appointmentToken }] = await Promise.all([
      import("@/integrations/supabase/client.server"),
      import("@/lib/security.server"),
    ]);

    const id = data.id ?? crypto.randomUUID();
    const { error } = await retryRequest(
      async () =>
        await supabaseAdmin.from("appointments").insert({
          id,
          patient_name: data.name,
          phone: data.phone,
          appointment_date: data.date,
          service: data.service,
          status: "pending",
          notes: composeNotes(data.email, data.notes),
        }),
      hasError,
    );

    if (error) {
      // A retry of an already-saved booking (same id) counts as success, but the
      // capability token is only released when the phone number also matches.
      if ((error as { code?: string }).code === "23505") {
        const { data: existing } = await supabaseAdmin
          .from("appointments")
          .select("phone")
          .eq("id", id)
          .maybeSingle();
        if (
          normalizePhone((existing as { phone?: string } | null)?.phone) ===
          normalizePhone(data.phone)
        ) {
          return { ok: true as const, id, token: await appointmentToken(id) };
        }
      }
      console.error("[appointments] insert failed:", error.message);
      return { ok: false as const, error: "Could not save the appointment. Please try again." };
    }

    return { ok: true as const, id, token: await appointmentToken(id) };
  });

/**
 * Patient-safe status lookup used by the reschedule page. An invalid token is
 * indistinguishable from a missing appointment, so the endpoint cannot be used
 * to enumerate bookings.
 */
export const getAppointmentStatus = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ id: ID, token: TOKEN }).parse(data))
  .handler(async ({ data }) => {
    const gate = await limit("status", 60, 60_000);
    if (!gate.ok) {
      return { ok: false as const, error: "Too many checks. Please try again shortly." };
    }

    const { verifyAppointmentToken } = await import("@/lib/security.server");
    if (!(await verifyAppointmentToken(data.id, data.token))) {
      return { ok: true as const, found: false as const, status: null };
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: row, error } = await retryRequest(
      async () =>
        await supabaseAdmin
          .from("appointments")
          .select("id,status")
          .eq("id", data.id)
          .maybeSingle(),
      hasError,
    );

    if (error) {
      console.error("[appointments] status check failed:", error.message);
      return { ok: false as const, error: "Could not check the appointment status." };
    }
    if (!row) return { ok: true as const, found: false as const, status: null };

    const status = (row as { status?: string | null }).status ?? "pending";
    return { ok: true as const, found: true as const, status: status.toLowerCase() };
  });

/**
 * One-time ownership upgrade for bookings created before capability tokens
 * existed. The caller must prove it knows the phone number already stored on
 * the appointment; success returns the same token a new booking would receive.
 */
export const claimAppointment = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ id: ID, phone: PHONE }).parse(data))
  .handler(async ({ data }) => {
    const [{ getRequest }, { clientIp, rateLimit, appointmentToken }] = await Promise.all([
      import("@tanstack/react-start/server"),
      import("@/lib/security.server"),
    ]);

    let ip = "unknown";
    try {
      ip = clientIp(getRequest().headers);
    } catch {
      /* shared bucket */
    }
    const byIp = rateLimit(`claim:ip:${ip}`, 10, 60_000);
    if (!byIp.ok) {
      return { ok: false as const, error: "Too many attempts. Please try again shortly." };
    }
    const byId = rateLimit(`claim:id:${data.id}`, 5, 60_000);
    if (!byId.ok) {
      return { ok: false as const, error: "Too many attempts. Please try again shortly." };
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: row, error } = await retryRequest(
      async () =>
        await supabaseAdmin
          .from("appointments")
          .select("id,phone,status")
          .eq("id", data.id)
          .maybeSingle(),
      hasError,
    );

    if (error) {
      console.error("[appointments] claim read failed:", error.message);
      return { ok: false as const, error: "Could not verify the appointment." };
    }
    if (!row) {
      return {
        ok: false as const,
        code: "not_found" as const,
        error: "No appointment found. Please book an appointment first.",
      };
    }
    if (normalizePhone((row as { phone?: string }).phone) !== normalizePhone(data.phone)) {
      return {
        ok: false as const,
        code: "forbidden" as const,
        error: "We couldn't verify this appointment. Please book a new appointment.",
      };
    }

    return {
      ok: true as const,
      token: await appointmentToken(data.id),
      status: (((row as { status?: string | null }).status ?? "pending") + "").toLowerCase(),
    };
  });

export const rescheduleAppointment = createServerFn({ method: "POST" })
  .validator((data: unknown) => rescheduleInput.parse(data))
  .handler(async ({ data }) => {
    const gate = await limit("reschedule", 20, 60_000);
    if (!gate.ok) {
      return { ok: false as const, error: "Too many attempts. Please try again shortly." };
    }

    const { verifyAppointmentToken } = await import("@/lib/security.server");
    if (!(await verifyAppointmentToken(data.id, data.token))) {
      return {
        ok: false as const,
        code: "forbidden" as const,
        error: "We couldn't verify this appointment. Please book a new appointment.",
      };
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Rescheduling is only valid for an appointment that still exists and has
    // not been completed by staff. This check is server-side so it cannot be
    // bypassed from the browser.
    const { data: current, error: readError } = await retryRequest(
      async () =>
        await supabaseAdmin
          .from("appointments")
          .select("id,status")
          .eq("id", data.id)
          .maybeSingle(),
      hasError,
    );

    if (readError) {
      console.error("[appointments] reschedule status check failed:", readError.message);
      return { ok: false as const, error: "Could not check the appointment. Please try again." };
    }
    if (!current) {
      return {
        ok: false as const,
        code: "not_found" as const,
        error: "No appointment found. Please book an appointment first.",
      };
    }

    const status = ((current as { status?: string | null }).status ?? "").toLowerCase();
    if (status === "done") {
      return {
        ok: false as const,
        code: "done" as const,
        error: "This appointment is marked done. Please book a new appointment.",
      };
    }

    const { data: rows, error } = await retryRequest(
      async () =>
        await supabaseAdmin
          .from("appointments")
          .update({
            phone: data.phone,
            appointment_date: data.date,
            service: data.service,
          })
          .eq("id", data.id)
          .or("status.is.null,status.neq.done")
          .select("id"),
      hasError,
    );

    if (error) {
      console.error("[appointments] reschedule failed:", error.message);
      return { ok: false as const, error: "Could not update the appointment. Please try again." };
    }
    if (!rows?.length) {
      // The row may have been marked done or deleted between the read and the
      // update. Re-read once so the UI can give the correct instruction.
      const { data: after, error: afterError } = await retryRequest(
        async () =>
          await supabaseAdmin
            .from("appointments")
            .select("id,status")
            .eq("id", data.id)
            .maybeSingle(),
        hasError,
      );
      if (afterError) {
        console.error("[appointments] reschedule re-check failed:", afterError.message);
        return { ok: false as const, error: "Could not update the appointment. Please try again." };
      }
      if (!after) {
        return {
          ok: false as const,
          code: "not_found" as const,
          error: "No appointment found. Please book an appointment first.",
        };
      }
      if (((after as { status?: string | null }).status ?? "").toLowerCase() === "done") {
        return {
          ok: false as const,
          code: "done" as const,
          error: "This appointment is marked done. Please book a new appointment.",
        };
      }
      return { ok: false as const, error: "Could not update the appointment. Please try again." };
    }
    return { ok: true as const, synced: true };
  });

/** Staff-only. Requires the sealed admin session; never accepts a PIN. */
export const listAppointments = createServerFn({ method: "POST" }).handler(async () => {
  const auth = await import("@/lib/staff-auth.server");
  if (!(await auth.isAdmin())) {
    return { ok: false as const, error: "Unauthorized.", rows: [] as AppointmentRow[] };
  }

  const gate = await limit("admin-list", 60, 60_000);
  if (!gate.ok) {
    return {
      ok: false as const,
      error: "Too many requests. Please try again shortly.",
      rows: [] as AppointmentRow[],
    };
  }

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data, error } = await retryRequest(
    async () =>
      await supabaseAdmin
        .from("appointments")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(2000),
    hasError,
  );

  if (error) {
    console.error("[appointments] list failed:", error.message);
    return {
      ok: false as const,
      error: "Could not load appointments from the server.",
      rows: [] as AppointmentRow[],
    };
  }
  return { ok: true as const, rows: (data ?? []) as AppointmentRow[] };
});

export const setAppointmentDone = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ id: ID, done: z.boolean() }).parse(data))
  .handler(async ({ data }) => {
    const auth = await import("@/lib/staff-auth.server");
    if (!(await auth.isAdmin())) {
      return { ok: false as const, error: "Please sign in again to make changes." };
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: rows, error } = await retryRequest(
      async () =>
        await supabaseAdmin
          .from("appointments")
          .update({ status: data.done ? "done" : "pending" })
          .eq("id", data.id)
          .select("id"),
      hasError,
    );

    if (error) {
      console.error("[appointments] status update failed:", error.message);
      return { ok: false as const, error: "Could not update the appointment status." };
    }
    if (!rows?.length) return { ok: false as const, error: "Appointment not found." };

    await auth.recordAudit(data.done ? "appointment_done" : "appointment_reopened", data.id);
    return { ok: true as const };
  });

export const deleteAppointment = createServerFn({ method: "POST" })
  .validator((data: unknown) => z.object({ id: ID }).parse(data))
  .handler(async ({ data }) => {
    const auth = await import("@/lib/staff-auth.server");
    if (!(await auth.isAdmin())) {
      return { ok: false as const, error: "Please sign in again to make changes." };
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: rows, error } = await retryRequest(
      async () => await supabaseAdmin.from("appointments").delete().eq("id", data.id).select("id"),
      hasError,
    );

    if (error) {
      console.error("[appointments] delete failed:", error.message);
      return { ok: false as const, error: "Could not delete the appointment." };
    }
    if (!rows?.length) return { ok: false as const, error: "Appointment not found." };

    await auth.recordAudit("appointment_deleted", data.id);
    return { ok: true as const };
  });

/** Changes the staff PIN. Requires a live admin session plus the current PIN. */
export const setStaffPin = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    z
      .object({
        currentPin: z.string().regex(/^[0-9]{6}$/),
        newPin: z.string().regex(/^[0-9]{6}$/),
      })
      .parse(data),
  )
  .handler(async ({ data }) => {
    const auth = await import("@/lib/staff-auth.server");
    if (!(await auth.isAdmin())) {
      return { ok: false as const, error: "Please sign in again to change the PIN." };
    }

    const gate = await limit("set-pin", 5, 10 * 60_000);
    if (!gate.ok) {
      return { ok: false as const, error: "Too many attempts. Try again shortly." };
    }
    if (!(await auth.verifyStaffPin(data.currentPin))) {
      return { ok: false as const, error: "Current PIN is incorrect." };
    }
    if (!(await auth.setStaffPinHash(data.newPin))) {
      return { ok: false as const, error: "Could not save the new PIN. Please try again." };
    }

    await auth.recordAudit("pin_changed");
    return { ok: true as const };
  });
