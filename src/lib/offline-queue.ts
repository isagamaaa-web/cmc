import {
  addBooking,
  loadBookings,
  setBookingAccessToken,
  updateBooking,
  type StoredBooking,
} from "@/lib/bookings";
import { createAppointment } from "@/lib/appointments.functions";

/**
 * Offline submission queue.
 * Any booking that fails to persist (storage error, offline, crash) is parked
 * here and replayed automatically as soon as the device is online again.
 *
 * Reschedules are intentionally not replayed from the queue: the server must
 * verify the appointment status and the capability token live, so an offline
 * reschedule could otherwise overwrite a completed appointment.
 */

export type QueuedItem =
  | { id: string; kind: "booking"; at: string; payload: StoredBooking }
  | {
      id: string;
      kind: "reschedule";
      at: string;
      bookingId: string;
      payload: Partial<StoredBooking>;
    };

const QUEUE_KEY = "cmc_offline_queue";

function newId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function loadQueue(): QueuedItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as QueuedItem[]) : [];
  } catch {
    return [];
  }
}

function saveQueue(list: QueuedItem[]) {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}

export function queueBooking(payload: StoredBooking) {
  saveQueue([
    ...loadQueue(),
    { id: newId(), kind: "booking", at: new Date().toISOString(), payload },
  ]);
}

/** Kept for backward compatibility with older builds. */
export function queueReschedule(bookingId: string, payload: Partial<StoredBooking>) {
  saveQueue([
    ...loadQueue(),
    { id: newId(), kind: "reschedule", at: new Date().toISOString(), bookingId, payload },
  ]);
}

export function queueSize(): number {
  return loadQueue().length;
}

/** Replays every queued booking to the server. Items that still fail stay queued. */
export async function flushQueue(): Promise<{ synced: number; remaining: number }> {
  const items = loadQueue();
  if (!items.length) return { synced: 0, remaining: 0 };

  const still: QueuedItem[] = [];
  let synced = 0;

  for (const item of items) {
    if (item.kind !== "booking") {
      // Legacy reschedule items cannot be replayed safely; drop them.
      console.warn("[offline-queue] Discarding a queued reschedule; please reschedule online.");
      continue;
    }

    try {
      // Keep the local copy, but never duplicate it.
      if (!loadBookings().some((b) => b.id === item.payload.id)) addBooking(item.payload);
      const local = loadBookings().find((b) => b.id === item.payload.id);
      if (local && item.payload.accessToken && !local.accessToken) {
        updateBooking(item.payload.id, { accessToken: item.payload.accessToken });
      }

      const result = await createAppointment({
        data: {
          id: item.payload.id,
          name: item.payload.name,
          phone: item.payload.phone,
          email: item.payload.email ?? "",
          date: item.payload.date,
          service: item.payload.service,
          notes: item.payload.notes ?? "",
        },
      });
      if (!result.ok) throw new Error(result.error);

      // The server issues the capability token; store it so this device can
      // still reschedule the booking later.
      setBookingAccessToken(item.payload.id, result.token);
      synced++;
    } catch {
      still.push(item);
    }
  }

  saveQueue(still);
  return { synced, remaining: still.length };
}
