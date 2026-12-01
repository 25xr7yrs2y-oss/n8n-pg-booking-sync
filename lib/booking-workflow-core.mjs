const MINUTE_MS = 60_000;
const SLOT_GRID_MS = 15 * MINUTE_MS;
const SEARCH_WINDOW_MS = 168 * 60 * MINUTE_MS;
const BOOKING_CONSTRAINT = "bookings_no_overlapping_active_slots";
const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,128}$/;
const CRM_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const INTERNATIONAL_PHONE = /^\+[1-9][0-9]{7,14}$/;
const SLOT_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/;

function epochMilliseconds(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value);
  return NaN;
}

function requestedTimestamp(value) {
  if (typeof value !== "string") return NaN;
  const match = SLOT_TIMESTAMP.exec(value);
  if (!match || match[1] === "0000") return NaN;
  const [, year, month, day] = match;
  const midnight = new Date(`${year}-${month}-${day}T00:00:00Z`);
  if (midnight.getUTCDate() !== Number(day)) return NaN;
  return Date.parse(value);
}

function validDuration(minutes) {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440;
}

function isoTime(milliseconds) {
  return new Date(milliseconds).toISOString();
}

function alignToGrid(milliseconds) {
  return Math.ceil(milliseconds / SLOT_GRID_MS) * SLOT_GRID_MS;
}

function trimAsciiWhitespace(value) {
  return typeof value === "string" ? value.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "") : "";
}

function normalizeCrmDetails(details) {
  if (!details || typeof details !== "object") return null;
  const name = trimAsciiWhitespace(details.name);
  const phone = typeof details.phone === "string" ? details.phone.replace(/[ \t\n\r\f\v().-]/g, "") : "";
  const serviceKey = trimAsciiWhitespace(details.serviceKey);
  const resourceId = trimAsciiWhitespace(details.resourceId);
  if (!name || [...name].length > 120 || !INTERNATIONAL_PHONE.test(phone)) return null;
  if (!CRM_KEY.test(serviceKey) || !CRM_KEY.test(resourceId)) return null;
  return { name, phone, serviceKey: serviceKey.toLowerCase(), resourceId: resourceId.toLowerCase() };
}

export function buildCrmPayload(details) {
  const normalized = normalizeCrmDetails(details);
  if (!normalized) throw new TypeError("Invalid contact or service details");
  const { name, phone, resourceId, serviceKey } = normalized;
  return {
    contact: { idempotencyKey: phone, name, phone },
    lead: { idempotencyKey: `${phone}:${resourceId}:${serviceKey}`, resourceId, serviceKey },
  };
}

export function overlaps(left, right) {
  const start = Math.max(epochMilliseconds(left.startsAt), epochMilliseconds(right.startsAt));
  const end = Math.min(epochMilliseconds(left.endsAt), epochMilliseconds(right.endsAt));
  return start < end;
}

export function isBookingConflict(error) {
  return error?.code === "23P01" && error.constraint === BOOKING_CONSTRAINT;
}

export function findAlternativeSlots({ requestedStartsAt, durationMinutes, bookings, now = new Date(), limit = 3 }) {
  const requested = epochMilliseconds(requestedStartsAt);
  const current = epochMilliseconds(now);
  if (!Number.isFinite(requested) || !Number.isFinite(current) || !validDuration(durationMinutes)) {
    throw new RangeError("An alternative search requires valid times and duration");
  }
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid alternative limit");

  const duration = durationMinutes * MINUTE_MS;
  const nextGridStart = (Math.floor(requested / SLOT_GRID_MS) + 1) * SLOT_GRID_MS;
  let start = Math.max(nextGridStart, alignToGrid(current));
  const deadline = Math.max(requested, current) + SEARCH_WINDOW_MS;
  const active = bookings
    .filter(({ status }) => status !== "cancelled")
    .map(({ startsAt, endsAt }) => ({ start: epochMilliseconds(startsAt), end: epochMilliseconds(endsAt) }))
    .sort((first, second) => first.start - second.start);
  const alternatives = [];
  let bookingIndex = 0;

  while (start + duration <= deadline && alternatives.length < limit) {
    while (bookingIndex < active.length && active[bookingIndex].end <= start) bookingIndex++;

    const booking = active[bookingIndex];
    if (booking && booking.start < start + duration) {
      start = alignToGrid(booking.end);
      continue;
    }

    alternatives.push({ startsAt: isoTime(start), endsAt: isoTime(start + duration) });
    start += SLOT_GRID_MS;
  }

  return alternatives;
}

function emptySession(version) {
  return {
    status: "awaiting_details",
    version,
    name: null,
    phone: null,
    serviceKey: null,
    resourceId: null,
    durationMinutes: null,
    requestedStartsAt: null,
    bookingId: null,
    alternatives: [],
  };
}

function successful(session) {
  return { outcome: session.status, session, replayed: false };
}

function invalid(session, reason) {
  return { outcome: "invalid_action", session, replayed: false, reason };
}

async function reserve(tx, session, sessionKey, start, readClock) {
  const startsAt = isoTime(start);
  const endsAt = isoTime(start + session.durationMinutes * MINUTE_MS);
  const { contact, lead } = buildCrmPayload(session);
  const contactId = await tx.upsertContact(contact);
  const leadId = await tx.upsertLead({ ...lead, contactId });
  const updated = { ...session, requestedStartsAt: startsAt, version: session.version + 1 };

  let bookingId;
  try {
    bookingId = await tx.insertBooking({ sessionKey, resourceId: session.resourceId, startsAt, endsAt, leadId });
  } catch (error) {
    if (!isBookingConflict(error)) throw error;
    const alternatives = findAlternativeSlots({
      requestedStartsAt: startsAt,
      durationMinutes: session.durationMinutes,
      bookings: await tx.listBookings(session.resourceId),
      now: new Date(readClock()),
    });
    return successful({ ...updated, status: "awaiting_alternative_slot", alternatives });
  }

  return successful({ ...updated, status: "confirmed", bookingId: String(bookingId), alternatives: [] });
}

async function transition(tx, session, event, readClock) {
  if (event.action === "start") {
    if (!session || session.status === "cancelled") {
      return successful(emptySession((session?.version ?? 0) + 1));
    }
    return successful(session);
  }
  if (!session) return invalid(null, "session_not_started");

  switch (event.action) {
    case "details": {
      if (session.status !== "awaiting_details") return invalid(session, "invalid_transition");
      const details = normalizeCrmDetails(event);
      if (!details || !validDuration(event.durationMinutes)) return invalid(session, "invalid_details");
      return successful({
        ...session,
        ...details,
        durationMinutes: event.durationMinutes,
        status: "awaiting_slot",
        version: session.version + 1,
      });
    }
    case "request_slot": {
      if (session.status !== "awaiting_slot" && session.status !== "awaiting_alternative_slot") {
        return invalid(session, "invalid_transition");
      }
      const start = requestedTimestamp(event.startsAt);
      if (!Number.isFinite(start) || start < readClock()) return invalid(session, "invalid_start_time");
      return reserve(tx, session, event.sessionKey, start, readClock);
    }
    case "select_alternative": {
      if (session.status !== "awaiting_alternative_slot" || event.version !== session.version
          || !Number.isSafeInteger(event.optionIndex) || event.optionIndex < 0) {
        return invalid(session, "stale_alternative");
      }
      const alternative = session.alternatives[event.optionIndex];
      if (!alternative) return invalid(session, "stale_alternative");
      const start = epochMilliseconds(alternative.startsAt);
      if (start < readClock()) return invalid(session, "expired_alternative");
      return reserve(tx, session, event.sessionKey, start, readClock);
    }
    case "cancel": {
      if (session.status === "cancelled") return successful(session);
      if (session.bookingId !== null) await tx.cancelBooking(session.bookingId);
      return successful({ ...session, status: "cancelled", alternatives: [], version: session.version + 1 });
    }
    default:
      return invalid(session, "unsupported_action");
  }
}

/**
 * The store runs each withSession callback under a per-session lock in one
 * transaction. Its tx handle supplies getSession(), saveSession(session),
 * getEvent(eventId), saveEvent(eventId, result), upsertContact(contact),
 * upsertLead(lead), insertBooking(booking), listBookings(resourceId), and
 * cancelBooking(bookingId). Reads of missing records return null, and each
 * upsert and insert returns its row ID. Upserts use the supplied business keys.
 * Native PostgreSQL adapters must serialize writes for each resource before
 * the CRM upserts and booking insert to avoid deadlocks during GiST exclusion
 * checks. They isolate insertBooking in a savepoint so a handled constraint
 * error leaves the outer transaction usable.
 */
export async function applyBookingEvent(store, event, { now } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)
      || typeof event.sessionKey !== "string" || !IDENTIFIER.test(event.sessionKey)
      || typeof event.eventId !== "string" || !IDENTIFIER.test(event.eventId)) {
    return invalid(null, "invalid_event");
  }
  const fixedNow = now === undefined ? undefined : epochMilliseconds(now);
  if (fixedNow !== undefined && !Number.isFinite(fixedNow)) throw new RangeError("Invalid event clock");
  const readClock = () => fixedNow ?? Date.now();

  return store.withSession(event.sessionKey, async (tx) => {
    const previous = await tx.getEvent(event.eventId);
    if (previous) return { ...previous, replayed: true };

    const session = (await tx.getSession()) ?? null;
    const result = await transition(tx, session, event, readClock);
    if (result.session !== session) await tx.saveSession(result.session);
    await tx.saveEvent(event.eventId, result);
    return result;
  });
}
