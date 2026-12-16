// @vitest-environment node

import {
  findUpcomingWebinaire,
  getUpcomingWebinaireSlots,
  getUpcomingWebinaires,
} from "@/lib/webinaires/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  store: new Map<string, { value: Buffer; created_at: Date }>(),
  fetchUpcomingWebinaireIcs: vi.fn(),
  isWebinaireCalDavConfigured: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({
  cache: {
    get: async (key: string) => mocks.store.get(key) ?? null,
    set: async (key: string, value: Buffer) => {
      mocks.store.set(key, { value, created_at: new Date() });
    },
  },
  isExpired: (entry: { created_at: Date }, expirySeconds: number) =>
    Date.now() > entry.created_at.getTime() + expirySeconds * 1000,
}));
vi.mock("@/lib/webinaires/caldav", () => ({
  fetchUpcomingWebinaireIcs: mocks.fetchUpcomingWebinaireIcs,
  isWebinaireCalDavConfigured: mocks.isWebinaireCalDavConfigured,
}));

const NOW = new Date("2026-12-14T00:00:00Z");

const event = (uid: string, start: string, extra: string[] = []) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    "DTSTAMP:20261201T100000Z",
    `DTSTART:${start}`,
    `DTEND:${start.replace("T09", "T10")}`,
    `SUMMARY:Webinaire ${uid}`,
    "ORGANIZER:mailto:equipe@example.com",
    "ATTENDEE;PARTSTAT=ACCEPTED:mailto:secret.guest@example.com",
    ...extra,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

const CALENDAR = [
  event("web-2", "20270202T090000Z"),
  event("web-1", "20270105T090000Z"),
  event("web-cancelled", "20270110T090000Z", ["STATUS:CANCELLED"]),
];

const CACHE_KEY = "webinaires:caldav:https://cal.example.test/caldav/webinaires/";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.store.clear();
  vi.stubEnv("WEBINAIRES_CALDAV_URL", "https://cal.example.test/caldav/webinaires/");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.isWebinaireCalDavConfigured.mockReturnValue(true);
  mocks.fetchUpcomingWebinaireIcs.mockResolvedValue(CALENDAR);
});

describe("getUpcomingWebinaires", () => {
  test("lists the upcoming webinaires of the calendar, sorted, without the cancelled ones", async () => {
    const webinaires = await getUpcomingWebinaires(false, NOW);

    expect(webinaires.map(({ uid }) => uid)).toEqual(["web-1", "web-2"]);
    expect(mocks.fetchUpcomingWebinaireIcs).toHaveBeenCalledWith(NOW, 10000);
  });

  test("returns nothing, without a request, when the calendar is not configured", async () => {
    mocks.isWebinaireCalDavConfigured.mockReturnValue(false);

    await expect(getUpcomingWebinaires(false, NOW)).resolves.toEqual([]);
    expect(mocks.fetchUpcomingWebinaireIcs).not.toHaveBeenCalled();
  });

  test("caches the fields of the form only, never the calendar data", async () => {
    await getUpcomingWebinaires(false, NOW);

    const stored = mocks.store.get(CACHE_KEY)!.value.toString("utf8");
    expect(JSON.parse(stored)).toEqual([
      {
        uid: "web-2",
        title: "Webinaire web-2",
        start: "2027-02-02T09:00:00.000Z",
        end: "2027-02-02T10:00:00.000Z",
      },
      {
        uid: "web-1",
        title: "Webinaire web-1",
        start: "2027-01-05T09:00:00.000Z",
        end: "2027-01-05T10:00:00.000Z",
      },
    ]);
    expect(stored).not.toContain("secret.guest");
    expect(stored).not.toContain("equipe@example.com");
  });

  test("serves the cache without a request while it is fresh", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockClear();

    const webinaires = await getUpcomingWebinaires(false, NOW);

    expect(webinaires.map(({ uid }) => uid)).toEqual(["web-1", "web-2"]);
    expect(webinaires[0].start).toBeInstanceOf(Date);
    expect(mocks.fetchUpcomingWebinaireIcs).not.toHaveBeenCalled();
  });

  test("fetches again once the cache is older than an hour, with a shorter timeout", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.store.get(CACHE_KEY)!.created_at = new Date(Date.now() - 2 * 3600 * 1000);
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([event("web-3", "20270302T090000Z")]);

    const webinaires = await getUpcomingWebinaires(false, NOW);

    expect(webinaires.map(({ uid }) => uid)).toEqual(["web-3"]);
    expect(mocks.fetchUpcomingWebinaireIcs).toHaveBeenLastCalledWith(NOW, 5000);
  });

  test("bypasses a fresh cache when asked to refresh", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([event("web-3", "20270302T090000Z")]);

    const webinaires = await getUpcomingWebinaires(true, NOW);

    expect(webinaires.map(({ uid }) => uid)).toEqual(["web-3"]);
  });

  test("falls back to the stale cache when the calendar fails", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.store.get(CACHE_KEY)!.created_at = new Date(Date.now() - 2 * 3600 * 1000);
    mocks.fetchUpcomingWebinaireIcs.mockRejectedValue(new Error("calendar down"));

    const webinaires = await getUpcomingWebinaires(false, NOW);

    expect(webinaires.map(({ uid }) => uid)).toEqual(["web-1", "web-2"]);
  });

  test("returns nothing when the calendar fails and nothing is cached", async () => {
    mocks.fetchUpcomingWebinaireIcs.mockRejectedValue(new Error("calendar down"));

    await expect(getUpcomingWebinaires(false, NOW)).resolves.toEqual([]);
  });

  test("returns nothing when the calendar data cannot be read and nothing is cached", async () => {
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue(["BEGIN:VCALENDAR\r\nBEGIN:VEVENT"]);

    await expect(getUpcomingWebinaires(false, NOW)).resolves.toEqual([]);
  });

  test("ignores an unreadable cache entry and fetches again", async () => {
    mocks.store.set(CACHE_KEY, { value: Buffer.from("not json"), created_at: new Date() });

    const webinaires = await getUpcomingWebinaires(false, NOW);

    expect(webinaires.map(({ uid }) => uid)).toEqual(["web-1", "web-2"]);
  });

  test("returns every upcoming webinaire, the display limit applies to the slots", async () => {
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue(
      [1, 2, 3, 4, 5, 6].map((day) => event(`web-${day}`, `2027010${day}T090000Z`)),
    );

    expect(await getUpcomingWebinaires(false, NOW)).toHaveLength(6);
    expect(await getUpcomingWebinaireSlots(false, NOW)).toHaveLength(4);
  });
});

describe("getUpcomingWebinaireSlots", () => {
  test("lists a session once even when the calendar holds it under two UIDs", async () => {
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([
      event("web-b", "20270105T090000Z"),
      event("web-a", "20270105T090000Z", ["SUMMARY:Webinaire web-b"]),
    ]);

    const slots = await getUpcomingWebinaireSlots(false, NOW);

    expect(slots).toHaveLength(1);
  });

  test("formats the slots in Paris time", async () => {
    await expect(getUpcomingWebinaireSlots(false, NOW)).resolves.toEqual([
      { value: "web-1", label: "05/01/2027 à 10h" },
      { value: "web-2", label: "02/02/2027 à 10h" },
    ]);
  });
});

describe("findUpcomingWebinaire", () => {
  test("finds a webinaire of the cached list without refreshing", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockClear();

    const found = await findUpcomingWebinaire("web-2", NOW);

    expect(found?.uid).toBe("web-2");
    expect(mocks.fetchUpcomingWebinaireIcs).not.toHaveBeenCalled();
  });

  test("refreshes the list once for an unknown webinaire", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockClear();

    await expect(findUpcomingWebinaire("unknown", NOW)).resolves.toBeNull();
    expect(mocks.fetchUpcomingWebinaireIcs).toHaveBeenCalledTimes(1);
  });

  test("finds a webinaire that appeared in the calendar after the last fetch", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([
      ...CALENDAR,
      event("web-new", "20270401T090000Z"),
    ]);

    const found = await findUpcomingWebinaire("web-new", NOW);

    expect(found?.uid).toBe("web-new");
  });

  test("trusts the cached list: a webinaire removed since is reported by the registration itself", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([event("web-2", "20270202T090000Z")]);

    const found = await findUpcomingWebinaire("web-1", NOW);

    expect(found?.uid).toBe("web-1");
    expect(mocks.fetchUpcomingWebinaireIcs).toHaveBeenCalledTimes(1);
  });

  test("does not find a webinaire absent from the cache and from the calendar", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([event("web-2", "20270202T090000Z")]);

    await expect(findUpcomingWebinaire("web-9", NOW)).resolves.toBeNull();
  });

  test("finds the UID of a duplicate session that is not listed on the form", async () => {
    mocks.fetchUpcomingWebinaireIcs.mockResolvedValue([
      event("web-b", "20270105T090000Z"),
      event("web-a", "20270105T090000Z", ["SUMMARY:Webinaire web-b"]),
    ]);

    expect((await getUpcomingWebinaireSlots(false, NOW)).map(({ value }) => value)).toEqual([
      "web-a",
    ]);
    expect((await findUpcomingWebinaire("web-b", NOW))?.uid).toBe("web-b");
  });

  test("throws, instead of reporting an absence, when the calendar cannot answer", async () => {
    mocks.fetchUpcomingWebinaireIcs.mockRejectedValue(new Error("calendar down"));

    await expect(findUpcomingWebinaire("web-1", NOW)).rejects.toThrow();
  });

  test("throws when the refresh for an unknown webinaire fails", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.fetchUpcomingWebinaireIcs.mockRejectedValue(new Error("calendar down"));

    await expect(findUpcomingWebinaire("unknown", NOW)).rejects.toThrow();
  });

  test("still answers from a stale cache when the calendar is down", async () => {
    await getUpcomingWebinaires(false, NOW);
    mocks.store.get(CACHE_KEY)!.created_at = new Date(Date.now() - 2 * 3600 * 1000);
    mocks.fetchUpcomingWebinaireIcs.mockRejectedValue(new Error("calendar down"));

    expect((await findUpcomingWebinaire("web-2", NOW))?.uid).toBe("web-2");
  });

  test("returns null without a request when the calendar is not configured", async () => {
    mocks.isWebinaireCalDavConfigured.mockReturnValue(false);

    await expect(findUpcomingWebinaire("web-1", NOW)).resolves.toBeNull();
    expect(mocks.fetchUpcomingWebinaireIcs).not.toHaveBeenCalled();
  });
});
