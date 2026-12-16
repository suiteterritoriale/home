import { convertIcsCalendar, type IcsEvent, type Line } from "ts-ics";
import { fetchCalendarObjects, updateCalendarObject } from "tsdav";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_UPDATE_ATTEMPTS = 3;
const RETRY_DELAY_MIN_MS = 1_000;
const RETRY_DELAY_MAX_MS = 2_000;

/** Asks the calendar server to show each guest only itself and the organizer. */
const HIDE_ATTENDEES_PROPERTY = "X-JMAP-HIDE-ATTENDEES";

export type WebinaireCalDavErrorCode = "invalid_email" | "unavailable" | "service";

const STATUS_BY_ERROR_CODE: Record<WebinaireCalDavErrorCode, number> = {
  invalid_email: 400,
  unavailable: 409,
  service: 502,
};

export class WebinaireCalDavError extends Error {
  constructor(
    public readonly code: WebinaireCalDavErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WebinaireCalDavError";
  }
}

export function getWebinaireCalDavErrorStatus(code: WebinaireCalDavErrorCode): number {
  return STATUS_BY_ERROR_CODE[code] ?? 502;
}

interface CalDavConfig {
  calendarUrl: URL;
  username: string;
  password: string;
}

export interface AddWebinaireAttendeeInput {
  uid: string;
  email: string;
}

export interface AddWebinaireAttendeeResult {
  added: boolean;
}

interface CalendarEventResource {
  url: URL;
  etag: string;
  ics: string;
}

function readConfig(): CalDavConfig | null {
  const rawUrl = process.env.WEBINAIRES_CALDAV_URL?.trim();
  const username = process.env.WEBINAIRES_CALDAV_USERNAME?.trim();
  const password = process.env.WEBINAIRES_CALDAV_PASSWORD?.trim();
  if (!rawUrl || !username || !password) return null;

  try {
    const calendarUrl = new URL(rawUrl);
    // The credentials are sent with every request: HTTPS only, plain HTTP just for a local mock.
    const isLocalMock =
      calendarUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(calendarUrl.hostname) &&
      process.env.NODE_ENV !== "production";
    if (calendarUrl.protocol !== "https:" && !isLocalMock) return null;
    if (!calendarUrl.pathname.endsWith("/")) calendarUrl.pathname += "/";
    return { calendarUrl, username, password };
  } catch {
    return null;
  }
}

export function isWebinaireCalDavConfigured(): boolean {
  return readConfig() !== null;
}

function requireConfig(): CalDavConfig {
  const config = readConfig();
  if (!config) {
    throw new WebinaireCalDavError(
      "service",
      "Le service d'inscription au webinaire est momentanément indisponible. Veuillez réessayer plus tard.",
    );
  }
  return config;
}

function serviceError(status?: number): WebinaireCalDavError {
  if (status) {
    console.error(`Unexpected webinaire CalDAV response status ${status}.`);
  }
  return new WebinaireCalDavError(
    "service",
    "Le service d'inscription au webinaire est momentanément indisponible. Veuillez réessayer plus tard.",
  );
}

function unavailableError(): WebinaireCalDavError {
  return new WebinaireCalDavError(
    "unavailable",
    "Ce webinaire n'est plus disponible. Veuillez en sélectionner un autre.",
  );
}

/** The fetch given to tsdav: adds the credentials and a timeout, and maps network failures. */
function createCalDavFetch(
  config: CalDavConfig,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): typeof fetch {
  const authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`, "utf8").toString("base64")}`;

  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", authorization);

    try {
      return await fetch(input, {
        ...init,
        headers,
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      console.error(
        `Webinaire CalDAV request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw serviceError();
    }
  };
}

/** Plain address only: no whitespace, quotes, separators or control characters. */
export function isValidEmail(email: string): boolean {
  const normalized = email.trim();
  return (
    normalized.length > 0 &&
    normalized.length <= 254 &&
    /^[^\s@<>",;:]+@[^\s@<>",;:]+\.[^\s@<>",;:]+$/.test(normalized)
  );
}

function normalizeEmail(email: string): string {
  if (!isValidEmail(email)) {
    throw new WebinaireCalDavError("invalid_email", "L'adresse email fournie est invalide.");
  }
  return email.trim();
}

function validateUid(uid: string): string {
  const normalized = uid.trim();
  if (!normalized || normalized.length > 512 || /[\r\n\0]/.test(normalized)) {
    throw unavailableError();
  }
  return normalized;
}

function foldIcsLine(line: string): string {
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const character of line) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (currentBytes + characterBytes > 75) {
      chunks.push(current);
      current = ` ${character}`;
      currentBytes = 1 + characterBytes;
    } else {
      current += character;
      currentBytes += characterBytes;
    }
  }

  chunks.push(current);
  return chunks.join("\r\n");
}

type CalDavEvent = IcsEvent<{ hideAttendees: string }>;

function parseEvents(ics: string): CalDavEvent[] {
  try {
    const calendar = convertIcsCalendar<{ hideAttendees: string }>(undefined, ics, {
      nonStandard: {
        hideAttendees: {
          name: HIDE_ATTENDEES_PROPERTY,
          convert: (line: Line) => line.value,
        },
      },
    });
    return calendar.events ?? [];
  } catch (error) {
    console.error(
      `Unreadable webinaire calendar data: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw serviceError();
  }
}

function decodeMailto(email: string): string {
  try {
    return decodeURIComponent(email).trim().toLowerCase();
  } catch {
    return email.trim().toLowerCase();
  }
}

function hasAttendee(event: CalDavEvent, email: string): boolean {
  return (event.attendees ?? []).some((attendee) => decodeMailto(attendee.email) === email);
}

function hidesAttendees(event: CalDavEvent): boolean {
  return event.nonStandard?.hideAttendees?.trim().toUpperCase() === "TRUE";
}

/**
 * Adds the attendee, and the property that hides the guest list, to every VEVENT of
 * the meeting (a moved occurrence shares the UID). Only lines are inserted, so
 * everything else in the stored event, including properties unknown to us, is kept.
 */
export function addAttendeeToIcs(
  ics: string,
  uid: string,
  email: string,
): { ics: string; added: boolean } {
  const normalizedUid = validateUid(uid);
  const normalizedEmail = normalizeEmail(email);
  const lookupEmail = normalizedEmail.toLowerCase();

  const events = parseEvents(ics);
  const targets = events.flatMap((event, index) =>
    event.uid === normalizedUid ? [{ event, index }] : [],
  );
  if (targets.length === 0) throw unavailableError();
  // A cancelled session is gone: do not invite anyone to it.
  if (targets.every(({ event }) => event.status === "CANCELLED")) throw unavailableError();

  if (targets.every(({ event }) => hasAttendee(event, lookupEmail))) {
    return { ics, added: false };
  }

  const lines = ics.split(/\r\n|\n|\r/);
  while (lines.at(-1) === "") lines.pop();

  const endLines = lines.flatMap((line, index) => (/^END:VEVENT$/i.test(line) ? [index] : []));
  if (endLines.length !== events.length) {
    console.error("Webinaire calendar data has a VEVENT the parser does not list.");
    throw serviceError();
  }

  // Bottom up, so the indexes of the lines still to patch stay valid.
  for (const { event, index } of [...targets].reverse()) {
    const inserted: string[] = [];
    if (!hasAttendee(event, lookupEmail)) {
      // A URI: characters with a meaning in it are escaped, so that decoding it once gives
      // back the submitted address (ordinary addresses are unchanged).
      const uriAddress = normalizedEmail.replace(/[%?#]/g, (c) => encodeURIComponent(c));
      inserted.push(
        foldIcsLine(
          `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${uriAddress}`,
        ),
      );
    }
    if (!hidesAttendees(event)) {
      inserted.push(`${HIDE_ATTENDEES_PROPERTY}:TRUE`);
    }
    lines.splice(endLines[index], 0, ...inserted);
  }

  const updated = `${lines.join("\r\n")}\r\n`;

  // Check that the inserted lines landed on the right events.
  const reparsed = parseEvents(updated);
  const valid =
    reparsed.length === events.length &&
    reparsed.every(
      (event) =>
        event.uid !== normalizedUid || (hasAttendee(event, lookupEmail) && hidesAttendees(event)),
    );
  if (!valid) {
    console.error("Webinaire calendar update did not apply as expected.");
    throw serviceError();
  }

  return { ics: updated, added: true };
}

function uidFilter(uid: string) {
  return [
    {
      "comp-filter": {
        _attributes: { name: "VCALENDAR" },
        "comp-filter": {
          _attributes: { name: "VEVENT" },
          "prop-filter": {
            _attributes: { name: "UID" },
            "text-match": { _attributes: { collation: "i;octet" }, _text: uid },
          },
        },
      },
    },
  ];
}

/** One calendar query, with the calendar data in the same response. */
async function queryCalendar(
  config: CalDavConfig,
  calDavFetch: typeof fetch,
  query: { filters?: ReturnType<typeof uidFilter>; timeRange?: { start: string; end: string } },
): Promise<{ url: URL; etag: string | undefined; ics: string }[]> {
  let objects;
  try {
    objects = await fetchCalendarObjects({
      calendar: { url: config.calendarUrl.toString() },
      ...query,
      useMultiGet: false,
      fetch: calDavFetch,
    });
  } catch (error) {
    if (error instanceof WebinaireCalDavError) throw error;
    console.error(
      `Webinaire CalDAV query failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw serviceError();
  }

  // Only what lives inside the configured calendar.
  return objects.flatMap((object) => {
    if (typeof object.data !== "string") return [];
    const url = new URL(object.url);
    if (
      url.origin !== config.calendarUrl.origin ||
      !url.pathname.startsWith(config.calendarUrl.pathname)
    ) {
      return [];
    }
    return [{ url, etag: object.etag || undefined, ics: object.data }];
  });
}

async function fetchEvent(
  config: CalDavConfig,
  calDavFetch: typeof fetch,
  uid: string,
): Promise<CalendarEventResource> {
  const objects = await queryCalendar(config, calDavFetch, { filters: uidFilter(uid) });

  // The server matches the UID as a substring: keep the exact one.
  for (const { url, etag, ics } of objects) {
    if (!etag) continue;

    let events: CalDavEvent[];
    try {
      events = parseEvents(ics);
    } catch {
      continue;
    }
    if (events.some((event) => event.uid === uid)) {
      return { url, etag, ics };
    }
  }

  throw unavailableError();
}

const UPCOMING_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;

/** The calendar data (ICS) of the events from `now` on, up to a year ahead. */
export async function fetchUpcomingWebinaireIcs(
  now: Date = new Date(),
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<string[]> {
  const config = requireConfig();
  const objects = await queryCalendar(config, createCalDavFetch(config, timeoutMs), {
    timeRange: {
      start: now.toISOString(),
      end: new Date(now.getTime() + UPCOMING_WINDOW_MS).toISOString(),
    },
  });
  return objects.map(({ ics }) => ics);
}

function wait(minMs: number, maxMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, minMs + Math.random() * (maxMs - minMs)));
}

export async function addWebinaireAttendee(
  input: AddWebinaireAttendeeInput,
): Promise<AddWebinaireAttendeeResult> {
  const config = requireConfig();
  const uid = validateUid(input.uid);
  const email = normalizeEmail(input.email);
  const calDavFetch = createCalDavFetch(config);

  for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
    const resource = await fetchEvent(config, calDavFetch, uid);
    const update = addAttendeeToIcs(resource.ics, uid, email);
    if (!update.added) return { added: false };

    const response = await updateCalendarObject({
      calendarObject: { url: resource.url.toString(), etag: resource.etag, data: update.ics },
      fetch: calDavFetch,
    });

    if (response.status === 412 && attempt < MAX_UPDATE_ATTEMPTS - 1) {
      // Concurrent signup: wait a random delay so the competing requests spread out.
      await wait(RETRY_DELAY_MIN_MS, RETRY_DELAY_MAX_MS);
      continue;
    }
    if (!response.ok) throw serviceError(response.status);

    return { added: true };
  }

  throw serviceError();
}
