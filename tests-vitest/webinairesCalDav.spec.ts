// @vitest-environment node

import {
  addAttendeeToIcs,
  addWebinaireAttendee,
  fetchUpcomingWebinaireIcs,
  isWebinaireCalDavConfigured,
  WebinaireCalDavError,
} from "@/lib/webinaires/caldav";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const CALENDAR_URL = new URL("https://cal.example.test/caldav/calendars/users/test/webinaires/");
const EVENT_URL = new URL("webinaire-1.ics", CALENDAR_URL);
const USERNAME = "test@example.com";
const PASSWORD = "channel-id-token";
const HIDE = "X-JMAP-HIDE-ATTENDEES:TRUE";

const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:webinaire-1",
  "DTSTAMP:20261201T100000Z",
  "DTSTART:20270105T090000Z",
  "DTEND:20270105T100000Z",
  "SUMMARY:Webinaire",
  "ORGANIZER;CN=Equipe:mailto:contact@example.com",
  "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:existing",
  " @example.com",
  "X-CUSTOM-THING;FOO=bar:baz",
  "BEGIN:VALARM",
  "ACTION:EMAIL",
  "TRIGGER:-PT30M",
  "SUMMARY:Rappel",
  "DESCRIPTION:Rappel",
  "ATTENDEE:mailto:alarm@example.com",
  "END:VALARM",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

/** A moved occurrence of the same meeting, and an unrelated event. */
const ICS_WITH_OVERRIDE = [
  ...ICS.split("\r\n").slice(0, -1),
  "BEGIN:VEVENT",
  "UID:webinaire-1",
  "RECURRENCE-ID:20270106T090000Z",
  "DTSTAMP:20261201T100000Z",
  "DTSTART:20270106T140000Z",
  "DTEND:20270106T150000Z",
  "ORGANIZER;CN=Equipe:mailto:contact@example.com",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:other",
  "DTSTAMP:20261201T100000Z",
  "DTSTART:20270107T090000Z",
  "DTEND:20270107T100000Z",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

function unfold(ics: string): string[] {
  return ics.replace(/\r\n[ \t]/g, "").split("\r\n");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

function multistatus(ics: string, etag = '"etag-1"', href = EVENT_URL.pathname): Response {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>${href}</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>${escapeXml(etag)}</d:getetag>
        <c:calendar-data>${escapeXml(ics).replace(/\r/g, "&#13;")}</c:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`;
  return new Response(xml, { status: 207, headers: { "Content-Type": "application/xml" } });
}

const emptyMultistatus = () =>
  new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>', {
    status: 207,
    headers: { "Content-Type": "application/xml" },
  });

function configureCalDav(): void {
  vi.stubEnv("WEBINAIRES_CALDAV_URL", CALENDAR_URL.toString());
  vi.stubEnv("WEBINAIRES_CALDAV_USERNAME", USERNAME);
  vi.stubEnv("WEBINAIRES_CALDAV_PASSWORD", PASSWORD);
}

const expectedAuthorization = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString("base64")}`;

function header(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

beforeEach(() => {
  configureCalDav();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("addAttendeeToIcs", () => {
  test("adds an attendee before END:VEVENT without duplicating existing attendees", () => {
    const first = addAttendeeToIcs(ICS, "webinaire-1", "New@Example.com");

    expect(first.added).toBe(true);
    expect(unfold(first.ics)).toContain(
      "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:New@Example.com",
    );
    expect(first.ics.endsWith("\r\n")).toBe(true);

    const second = addAttendeeToIcs(first.ics, "webinaire-1", "new@example.com");
    expect(second.added).toBe(false);
    expect(second.ics).toBe(first.ics);
  });

  test("keeps every other line as it was, including unknown X- properties and alarms", () => {
    const result = addAttendeeToIcs(ICS, "webinaire-1", "new@example.com");

    const kept = result.ics.split("\r\n").filter((line) => ICS.split("\r\n").includes(line));
    expect(kept).toEqual(ICS.split("\r\n"));
    expect(unfold(result.ics)).toContain("X-CUSTOM-THING;FOO=bar:baz");
  });

  test("asks the server to hide the attendees from each other, once", () => {
    const first = addAttendeeToIcs(ICS, "webinaire-1", "new@example.com");
    expect(unfold(first.ics).filter((line) => line === HIDE)).toHaveLength(1);

    const second = addAttendeeToIcs(first.ics, "webinaire-1", "other@example.com");
    expect(second.added).toBe(true);
    expect(unfold(second.ics).filter((line) => line === HIDE)).toHaveLength(1);
  });

  test("patches every VEVENT of the meeting and leaves other events alone", () => {
    const result = unfold(
      addAttendeeToIcs(ICS_WITH_OVERRIDE, "webinaire-1", "new@example.com").ics,
    );

    expect(result.filter((line) => line === HIDE)).toHaveLength(2);
    expect(result.filter((line) => line.endsWith("mailto:new@example.com"))).toHaveLength(2);

    const other = result.indexOf("UID:other");
    expect(result.slice(other, result.indexOf("END:VEVENT", other))).not.toContain(HIDE);
  });

  test("does not take the attendee of an alarm for a guest of the event", () => {
    const result = addAttendeeToIcs(ICS, "webinaire-1", "alarm@example.com");

    expect(result.added).toBe(true);
  });

  test("rejects an invalid email before any request", () => {
    expect(() => addAttendeeToIcs(ICS, "webinaire-1", "not-an-email")).toThrowError(
      WebinaireCalDavError,
    );
  });

  test("rejects an unknown event", () => {
    expect(() => addAttendeeToIcs(ICS, "unknown", "new@example.com")).toThrowError(
      WebinaireCalDavError,
    );
  });

  test("treats a cancelled session as unavailable, even for a guest already on it", () => {
    const cancelled = ICS.replace("SUMMARY:Webinaire", "STATUS:CANCELLED\r\nSUMMARY:Webinaire");

    for (const email of ["new@example.com", "existing@example.com"]) {
      expect(() => addAttendeeToIcs(cancelled, "webinaire-1", email)).toThrowError(
        expect.objectContaining({ code: "unavailable" }),
      );
    }
  });

  test.each([
    ["john%41@example.com", "john%2541@example.com"],
    ["a?b@example.com", "a%3Fb@example.com"],
    ["a#b@example.com", "a%23b@example.com"],
    ["first.last+tag@example.com", "first.last+tag@example.com"],
  ])("writes %s as a URI that decodes back to it", (email, written) => {
    const first = addAttendeeToIcs(ICS, "webinaire-1", email);

    expect(unfold(first.ics)).toContain(
      `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${written}`,
    );
    expect(addAttendeeToIcs(first.ics, "webinaire-1", email).added).toBe(false);
  });
});

describe("CalDAV URL protocol", () => {
  test("refuses plain HTTP to a remote host, before any credentials are sent", async () => {
    vi.stubEnv("WEBINAIRES_CALDAV_URL", "http://cal.example.test/caldav/webinaires/");
    vi.stubGlobal("fetch", vi.fn());

    expect(isWebinaireCalDavConfigured()).toBe(false);
    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "service" });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("accepts plain HTTP to a local mock outside production", () => {
    vi.stubEnv("WEBINAIRES_CALDAV_URL", "http://localhost:9103/cal/");

    expect(isWebinaireCalDavConfigured()).toBe(true);
  });

  test("refuses even a local plain HTTP URL in production", () => {
    vi.stubEnv("WEBINAIRES_CALDAV_URL", "http://localhost:9103/cal/");
    vi.stubEnv("NODE_ENV", "production");

    expect(isWebinaireCalDavConfigured()).toBe(false);
  });
});

describe("fetchUpcomingWebinaireIcs", () => {
  const NOW = new Date("2026-12-16T10:00:00Z");

  const objects = (...entries: { ics: string; href: string }[]) => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${entries
      .map(
        ({ ics, href }) => `
  <d:response>
    <d:href>${href}</d:href>
    <d:propstat>
      <d:prop>
        <d:getetag>&quot;e&quot;</d:getetag>
        <c:calendar-data>${escapeXml(ics).replace(/\r/g, "&#13;")}</c:calendar-data>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`,
      )
      .join("")}
</d:multistatus>`;
    return new Response(xml, { status: 207, headers: { "Content-Type": "application/xml" } });
  };

  test("asks for the events from now to a year ahead in one request", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      objects(
        { ics: ICS, href: "/caldav/calendars/users/test/webinaires/webinaire-1.ics" },
        {
          ics: ICS.replace("UID:webinaire-1", "UID:webinaire-2"),
          href: "/caldav/calendars/users/test/webinaires/webinaire-2.ics",
        },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const icsList = await fetchUpcomingWebinaireIcs(NOW);

    expect(icsList).toHaveLength(2);
    expect(icsList[0]).toContain("UID:webinaire-1");
    expect(icsList[1]).toContain("UID:webinaire-2");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url.toString()).toBe(CALENDAR_URL.toString());
    expect(init.method).toBe("REPORT");
    expect(header(init, "Authorization")).toBe(expectedAuthorization);
    expect(init.body).toContain("<c:calendar-data/>");
    expect(init.body).toContain('<c:comp-filter name="VEVENT">');
    expect(init.body).toContain('<c:time-range start="20261216T100000Z" end="20271217T100000Z"/>');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test("ignores resources outside the configured calendar", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(objects({ ics: ICS, href: "/caldav/calendars/users/other/e.ics" })),
    );

    await expect(fetchUpcomingWebinaireIcs(NOW)).resolves.toEqual([]);
  });

  test("returns an empty list for an empty calendar", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(emptyMultistatus()));

    await expect(fetchUpcomingWebinaireIcs(NOW)).resolves.toEqual([]);
  });

  test("maps a server error and a network failure to a service error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("oops", { status: 500 })));
    await expect(fetchUpcomingWebinaireIcs(NOW)).rejects.toMatchObject({ code: "service" });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")));
    await expect(fetchUpcomingWebinaireIcs(NOW)).rejects.toMatchObject({ code: "service" });
  });

  test("reports a missing configuration without a request", async () => {
    vi.stubEnv("WEBINAIRES_CALDAV_URL", "");
    vi.stubGlobal("fetch", vi.fn());

    await expect(fetchUpcomingWebinaireIcs(NOW)).rejects.toMatchObject({ code: "service" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("addWebinaireAttendee", () => {
  test("reports a missing configuration", async () => {
    vi.stubEnv("WEBINAIRES_CALDAV_URL", "");
    vi.stubGlobal("fetch", vi.fn());

    expect(isWebinaireCalDavConfigured()).toBe(false);
    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "service" });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("queries the event once, then PUTs it with the attendee and the hide property", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(multistatus(ICS))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).resolves.toEqual({ added: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [reportUrl, reportInit] = fetchMock.mock.calls[0];
    expect(reportUrl.toString()).toBe(CALENDAR_URL.toString());
    expect(reportInit.method).toBe("REPORT");
    expect(header(reportInit, "Authorization")).toBe(expectedAuthorization);
    expect(header(reportInit, "Depth")).toBe("1");
    expect(reportInit.body).toContain("<c:calendar-data/>");
    expect(reportInit.body).toContain(
      '<c:text-match collation="i;octet">webinaire-1</c:text-match>',
    );

    const [putUrl, putInit] = fetchMock.mock.calls[1];
    expect(putUrl.toString()).toBe(EVENT_URL.toString());
    expect(putInit.method).toBe("PUT");
    expect(header(putInit, "Authorization")).toBe(expectedAuthorization);
    expect(header(putInit, "Content-Type")).toBe("text/calendar; charset=utf-8");
    expect(header(putInit, "If-Match")).toBe('"etag-1"');

    const body = unfold(putInit.body);
    expect(body).toContain(
      "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:new@example.com",
    );
    expect(body).toContain(HIDE);
    expect(body).toContain("X-CUSTOM-THING;FOO=bar:baz");
  });

  test("escapes the UID in the query", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(emptyMultistatus());
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addWebinaireAttendee({ uid: "uid&<>'\"", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "unavailable" });

    expect(fetchMock.mock.calls[0][1].body).toContain("uid&amp;&lt;&gt;'\"</c:text-match>");
  });

  test("does not PUT when the attendee is already present", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(multistatus(ICS));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "existing@example.com" }),
    ).resolves.toEqual({ added: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("ignores an event whose UID only contains the requested one", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(multistatus(ICS.replace("UID:webinaire-1", "UID:webinaire-10")));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("ignores resources outside the configured calendar", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(multistatus(ICS, '"etag-1"', "/caldav/calendars/users/other/e.ics"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });

  test("maps a missing event to an unavailable error", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(emptyMultistatus());
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("maps a network failure and a server error to a service error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")));
    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "service" });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("oops", { status: 500 })));
    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "service" });
  });

  test("maps a rejected PUT to a service error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(multistatus(ICS))
        .mockResolvedValueOnce(new Response(null, { status: 403 })),
    );

    await expect(
      addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" }),
    ).rejects.toMatchObject({ code: "service" });
  });

  describe("412 precondition failures", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    test("retries after a 1 to 2 s delay, with the fresh ETag", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(multistatus(ICS))
        .mockResolvedValueOnce(new Response(null, { status: 412 }))
        .mockResolvedValueOnce(multistatus(ICS, '"etag-2"'))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetchMock);

      const result = addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" });

      await vi.advanceTimersByTimeAsync(900);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_200);

      await expect(result).resolves.toEqual({ added: true });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(header(fetchMock.mock.calls[3][1], "If-Match")).toBe('"etag-2"');
    });

    test("gives up after 3 attempts", async () => {
      const fetchMock = vi
        .fn()
        .mockImplementation(async (_url, init: RequestInit) =>
          init.method === "REPORT" ? multistatus(ICS) : new Response(null, { status: 412 }),
        );
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "error").mockImplementation(() => {});

      const result = addWebinaireAttendee({ uid: "webinaire-1", email: "new@example.com" });
      const assertion = expect(result).rejects.toMatchObject({ code: "service" });
      await vi.advanceTimersByTimeAsync(5_000);

      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(6);
    });
  });
});
