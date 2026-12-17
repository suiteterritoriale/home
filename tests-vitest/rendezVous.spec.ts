// @vitest-environment node
import {
  groupRendezVousSlotsByDay,
  hasRendezVousCriteria,
  NO_SLOT_VALUE,
  parseRendezVousNextPagePath,
  parseRendezVousSlots,
} from "@/lib/rdvsp";
import {
  confirmRendezVousBooking,
  findRendezVousSlot,
  getRendezVousErrorStatus,
  getRendezVousSlots,
  RendezVousError,
  startRendezVousBooking,
} from "@/lib/rdvsp/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const cacheState = vi.hoisted(() => ({
  store: new Map<string, { value: Buffer; created_at: Date }>(),
}));

vi.mock("@/lib/cache", () => ({
  cache: {
    get: async (key: string) => cacheState.store.get(key) ?? null,
    set: async (key: string, value: Buffer) => {
      cacheState.store.set(key, { value, created_at: new Date() });
    },
    delete: async (key: string) => {
      cacheState.store.delete(key);
    },
    deleteExpired: async (prefix: string, ttlSeconds: number) => {
      for (const [key, entry] of cacheState.store) {
        if (key.startsWith(prefix) && Date.now() > entry.created_at.getTime() + ttlSeconds * 1000) {
          cacheState.store.delete(key);
        }
      }
    },
  },
  isExpired: (entry: { created_at: Date }, expirySeconds: number) =>
    Date.now() > entry.created_at.getTime() + expirySeconds * 1000,
}));

const sentry = vi.hoisted(() => ({ captureMessage: vi.fn() }));

vi.mock("@sentry/nextjs", () => sentry);

const BOOKING_URL =
  "https://rdv.numerique.gouv.fr/prendre_rdv?departement=&motif_name_with_location_type=rendez_vous_activation_des_services_de_la_suite_territoriale-visio&public_link_organisation_id=4504";
const BASE_URL = "https://rdv.numerique.gouv.fr";
const WIZARD_PATH =
  "/users/rdv_wizard_step/new?motif_id=42&starts_at=2027-01-05+10%3A00%3A00+%2B0100&public_link_organisation_id=4504";
const SLOT_LABEL = "05/01/2027 à 10h";

const SLOTS_HTML = `
  <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2026-12-16+09%3A00%3A00+%2B0100&amp;public_link_organisation_id=4504">Accepter</a>
  <a href="https://rdv.numerique.gouv.fr/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2026-12-16+09%3A00%3A00+%2B0100&amp;public_link_organisation_id=4504">09:00</a>
  <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2026-12-15+14%3A30%3A00+%2B0100">14:30</a>
  <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2026-12-14+14%3A30%3A00+%2B0100">14:30</a>
  <a href="https://evil.example/users/rdv_wizard_step/new?starts_at=2026-12-18+09%3A00%3A00+%2B0100">Externe</a>
  <a href="/users/sign_in?starts_at=2026-12-19+09%3A00%3A00+%2B0100">Autre page</a>
`;

const WIZARD_HTML = `<!doctype html>
<html>
  <head><meta name="csrf-token" content="csrf-wizard"></head>
  <body>
    <form action="/users/rdv_wizard_step?motif_id=42&amp;starts_at=2027-01-05+10%3A00%3A00+%2B0100&amp;public_link_organisation_id=4504" method="post">
      <input type="hidden" name="authenticity_token" value="old-form-token" />
      <input type="hidden" name="selected_users[]" value="existing_relative_3" />
      <input type="hidden" name="rdv[starts_at]" value="2027-01-05 10:00:00 +0100" />
      <input type="hidden" name="rdv[motif_id]" value="42" />
      <input type="hidden" name="rdv[user_ids]" value="7" />
      <input type="hidden" name="rdv[public_link_organisation_id]" value="4504" />
      <input type="text" name="user[first_name]" value="" />
      <button type="submit">Confirmer mon RDV</button>
    </form>
  </body>
</html>`;

const metaHtml = (csrf: string) => `<!doctype html>
<html>
  <head><meta name="csrf-token" content="${csrf}"></head>
  <body><p>Formulaire</p></body>
</html>`;

const htmlResponse = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", ...headers },
  });

const redirectResponse = (location: string, headers: Record<string, string> = {}) =>
  new Response("", {
    status: 302,
    headers: { Location: location, ...headers },
  });

interface MockFetchCall {
  url: URL;
  method: string;
  headers: Headers;
  body: URLSearchParams;
}

interface MockStep {
  check?: (call: MockFetchCall) => void;
  respond: () => Response;
}

let queue: MockStep[] = [];
let calls: MockFetchCall[] = [];
const fetchMock = vi.fn();

beforeEach(() => {
  cacheState.store.clear();
  sentry.captureMessage.mockReset();
  queue = [];
  calls = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: MockFetchCall = {
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: new URLSearchParams(typeof init?.body === "string" ? init.body : ""),
    };
    const step = queue.shift();
    if (!step) {
      throw new Error(`Unexpected fetch: ${call.method} ${call.url.toString()}`);
    }
    calls.push(call);
    step.check?.(call);
    return step.respond();
  });
  vi.stubGlobal("fetch", fetchMock);
  process.env.SIGNUP_RDVSP_URL = BOOKING_URL;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function seedBookingState(token: string): void {
  cacheState.store.set(`rendezVous:booking:${token}`, {
    value: Buffer.from(
      JSON.stringify({
        cookies: { "_rdv-sp_session": "seeded" },
        wizardUrl: `${BASE_URL}${WIZARD_PATH}`,
        email: "alice@commune.fr",
        firstName: "Alice",
        lastName: "Martin",
        phone: "0102030405",
        slotValue: "2027-01-05 10:00:00 +0100",
        slotLabel: SLOT_LABEL,
      }),
      "utf8",
    ),
    created_at: new Date(),
  });
}

test("checks the RPNT criteria for one-to-one rendez-vous", () => {
  expect(hasRendezVousCriteria(["1.1", "1.2"], "a@mairie.com")).toBe(true);
  expect(hasRendezVousCriteria(["1.1"], "a@mairie.fr")).toBe(false);
  expect(hasRendezVousCriteria(["1.2"], "a@mairie.fr")).toBe(false);
  expect(hasRendezVousCriteria(["2.2"], "a@mairie.fr")).toBe(true);
  expect(hasRendezVousCriteria(["2.2"], null)).toBe(true);
  expect(hasRendezVousCriteria(["2.2"], "a@mairie.COM")).toBe(false);
  expect(hasRendezVousCriteria(["1.2", "3.0"], "a@mairie.fr")).toBe(false);
  expect(hasRendezVousCriteria([], "a@mairie.fr")).toBe(false);
  expect(hasRendezVousCriteria(null, null)).toBe(false);
  expect(NO_SLOT_VALUE).toBe("Aucun créneau ne me convient");
});

test("parses upcoming slots, dedupes them and ignores other links", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const slots = parseRendezVousSlots(SLOTS_HTML, { baseUrl: BOOKING_URL, now });

  expect(slots.map(({ value, label }) => ({ value, label }))).toEqual([
    { value: "2026-12-15 14:30:00 +0100", label: "15/12/2026 à 14h30" },
    { value: "2026-12-16 09:00:00 +0100", label: "16/12/2026 à 09h" },
  ]);
  expect(new URL(slots[1].wizardPath, BASE_URL).searchParams.get("starts_at")).toBe(slots[1].value);
  expect(slots[1].wizardPath).toContain("public_link_organisation_id=4504");
});

test("extracts next-week pagination and groups slots into day columns", () => {
  const withNext =
    SLOTS_HTML +
    `<a aria-label="semaine suivante" href="/prendre_rdv?autofocus=first&amp;date=2026-12-22&amp;public_link_organisation_id=4504">sem. prochaine</a>`;

  expect(parseRendezVousNextPagePath(withNext, BOOKING_URL)).toBe(
    "/prendre_rdv?autofocus=first&date=2026-12-22&public_link_organisation_id=4504",
  );

  const slots = [
    { value: "2026-12-16 16:45:00 +0100", label: "16/12/2026 à 16h45" },
    { value: "2026-12-21 10:00:00 +0100", label: "21/12/2026 à 10h" },
    { value: "2026-12-21 15:45:00 +0100", label: "21/12/2026 à 15h45" },
  ];
  const days = groupRendezVousSlotsByDay(slots, 2);

  expect(days).toEqual([
    {
      key: "2026-12-16",
      label: "Mer. 16 déc.",
      slots: [
        {
          value: "2026-12-16 16:45:00 +0100",
          label: "16/12/2026 à 16h45",
          timeLabel: "16h45",
        },
      ],
    },
    {
      key: "2026-12-21",
      label: "Lun. 21 déc.",
      slots: [
        {
          value: "2026-12-21 10:00:00 +0100",
          label: "21/12/2026 à 10h",
          timeLabel: "10h",
        },
        {
          value: "2026-12-21 15:45:00 +0100",
          label: "21/12/2026 à 15h45",
          timeLabel: "15h45",
        },
      ],
    },
  ]);
  expect(groupRendezVousSlotsByDay(slots, 1)).toHaveLength(1);
});

test("follows next-week links until six days of slots are available", async () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const page1 = `
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-04+10%3A00%3A00+%2B0100">10:00</a>
    <a aria-label="semaine suivante" href="/prendre_rdv?autofocus=first&amp;date=2027-01-11&amp;departement=&amp;public_link_organisation_id=4504">sem. prochaine</a>
  `;
  const page2 = `
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-05+10%3A00%3A00+%2B0100">10:00</a>
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-06+10%3A00%3A00+%2B0100">10:00</a>
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-07+10%3A00%3A00+%2B0100">10:00</a>
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-08+10%3A00%3A00+%2B0100">10:00</a>
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-09+10%3A00%3A00+%2B0100">10:00</a>
    <a aria-label="semaine suivante" href="/prendre_rdv?date=2027-01-18">sem. prochaine</a>
  `;
  queue.push({ respond: () => htmlResponse(page1) }, { respond: () => htmlResponse(page2) });

  const slots = await getRendezVousSlots(true, now);

  expect(calls).toHaveLength(2);
  expect(calls[1].url.searchParams.get("date")).toBe("2027-01-11");
  expect(slots.map(({ value }) => value)).toEqual([
    "2027-01-04 10:00:00 +0100",
    "2027-01-05 10:00:00 +0100",
    "2027-01-06 10:00:00 +0100",
    "2027-01-07 10:00:00 +0100",
    "2027-01-08 10:00:00 +0100",
    "2027-01-09 10:00:00 +0100",
  ]);
  expect(groupRendezVousSlotsByDay(slots)).toHaveLength(6);
});

test("fetches at most 4 week pages", async () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const weekPage = (day: number, nextDate: string) => `
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-0${day}+10%3A00%3A00+%2B0100">10:00</a>
    <a aria-label="semaine suivante" href="/prendre_rdv?date=${nextDate}">sem. prochaine</a>
  `;
  for (let week = 1; week <= 6; week++) {
    queue.push({ respond: () => htmlResponse(weekPage(week, `2027-02-0${week}`)) });
  }

  const slots = await getRendezVousSlots(true, now);

  expect(calls).toHaveLength(4);
  expect(slots).toHaveLength(4);
});

test("reports an empty slot list to Sentry, without failing", async () => {
  const now = new Date("2026-12-15T10:00:00Z");
  queue.push({ respond: () => htmlResponse("<html><body>Nouvelle mise en page</body></html>") });

  await expect(getRendezVousSlots(true, now)).resolves.toEqual([]);

  expect(sentry.captureMessage).toHaveBeenCalledTimes(1);
  expect(sentry.captureMessage).toHaveBeenCalledWith(
    "No rendez-vous slot found on the RDV Service Public page",
    expect.objectContaining({ level: "warning" }),
  );
});

test("does not report to Sentry when slots are found", async () => {
  queue.push({ respond: () => htmlResponse(SLOTS_HTML) });

  await getRendezVousSlots(true, new Date("2026-12-15T10:00:00Z"));

  expect(sentry.captureMessage).not.toHaveBeenCalled();
});

test("caches slots and falls back to the stale cache when fetching fails", async () => {
  const now = new Date("2026-12-15T10:00:00Z");
  queue.push({ respond: () => htmlResponse(SLOTS_HTML) });

  const first = await getRendezVousSlots(false, now);
  expect(first.map(({ label }) => label)).toEqual(["15/12/2026 à 14h30", "16/12/2026 à 09h"]);
  expect(calls).toHaveLength(1);

  const second = await getRendezVousSlots(false, now);
  expect(second.map(({ label }) => label)).toEqual(["15/12/2026 à 14h30", "16/12/2026 à 09h"]);
  expect(calls).toHaveLength(1);

  const cachedEntry = cacheState.store.get("rendezVous:slots:v2:" + BOOKING_URL);
  expect(cachedEntry).toBeDefined();
  cachedEntry!.created_at = new Date(Date.now() - 3600 * 1000);

  queue.push({
    respond: () => {
      throw new Error("network down");
    },
  });
  const stale = await getRendezVousSlots(false, now);
  expect(stale.map(({ label }) => label)).toEqual(["15/12/2026 à 14h30", "16/12/2026 à 09h"]);
  expect(calls).toHaveLength(2);
});

test("starts a booking by requesting a login code, then confirms it with the wizard form", async () => {
  const slot = {
    value: "2027-01-05 10:00:00 +0100",
    label: SLOT_LABEL,
    startsAt: new Date("2027-01-05T09:00:00Z"),
    wizardPath: WIZARD_PATH,
  };

  queue.push(
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/rdv_wizard_step/new");
      },
      respond: () =>
        redirectResponse("/users/sign_in", {
          "Set-Cookie": "_rdv-sp_session=initial; path=/; httponly",
        }),
    },
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/sign_in");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=initial");
      },
      respond: () => htmlResponse(metaHtml("csrf-signin")),
    },
    {
      check: (call) => {
        expect(call.method).toBe("POST");
        expect(call.url.pathname).toBe("/users/login_codes");
        expect(call.headers.get("origin")).toBe(BASE_URL);
        expect(call.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=initial");
        expect(call.body.get("authenticity_token")).toBe("csrf-signin");
        expect(call.body.get("behaviour")).toBe("upsert_user");
        expect(call.body.get("login_code_request_form[first_name]")).toBe("Alice");
        expect(call.body.get("login_code_request_form[last_name]")).toBe("Martin");
        expect(call.body.get("login_code_request_form[email]")).toBe("alice@commune.fr");
      },
      respond: () =>
        redirectResponse("/users/sessions_by_code/new?email=alice%40commune.fr", {
          "Set-Cookie": "_rdv-sp_session=after-login-request; path=/",
        }),
    },
  );

  const booking = await startRendezVousBooking({
    slot,
    firstName: "Alice",
    lastName: "Martin",
    email: "alice@commune.fr",
    phone: "0102030405",
  });

  expect(booking.token).toMatch(/^[a-f0-9]{64}$/);
  expect(booking.slotLabel).toBe(SLOT_LABEL);
  expect(calls).toHaveLength(3);

  queue.push(
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/sessions_by_code/new");
        expect(call.url.searchParams.get("email")).toBe("alice@commune.fr");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=after-login-request");
      },
      respond: () => htmlResponse(metaHtml("csrf-code")),
    },
    {
      check: (call) => {
        expect(call.method).toBe("POST");
        expect(call.url.pathname).toBe("/users/sessions_by_code");
        expect(call.headers.get("origin")).toBe(BASE_URL);
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=after-login-request");
        expect(call.body.get("authenticity_token")).toBe("csrf-code");
        expect(call.body.get("login_code[email]")).toBe("alice@commune.fr");
        expect(call.body.get("login_code[code]")).toBe("123456");
      },
      respond: () =>
        redirectResponse(WIZARD_PATH, {
          "Set-Cookie": "_rdv-sp_session=logged-in; path=/",
        }),
    },
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/rdv_wizard_step/new");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=logged-in");
      },
      respond: () => htmlResponse(WIZARD_HTML),
    },
    {
      check: (call) => {
        expect(call.method).toBe("POST");
        expect(call.url.pathname).toBe("/users/rdv_wizard_step");
        expect(call.url.searchParams.get("motif_id")).toBe("42");
        expect(call.url.searchParams.get("public_link_organisation_id")).toBe("4504");
        expect(call.headers.get("origin")).toBe(BASE_URL);
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=logged-in");
        expect(call.body.getAll("authenticity_token")).toEqual(["csrf-wizard"]);
        expect(call.body.getAll("selected_users[]")).toEqual(["current_user"]);
        expect(call.body.get("rdv[starts_at]")).toBe("2027-01-05 10:00:00 +0100");
        expect(call.body.get("rdv[motif_id]")).toBe("42");
        expect(call.body.get("rdv[user_ids]")).toBe("7");
        expect(call.body.get("rdv[public_link_organisation_id]")).toBe("4504");
        expect(call.body.get("user[first_name]")).toBe("Alice");
        expect(call.body.get("user[last_name]")).toBe("Martin");
        expect(call.body.get("user[phone_number]")).toBe("0102030405");
        expect(call.body.get("user[notify_by_email]")).toBe("1");
        expect(call.body.get("user[notify_by_sms]")).toBe("0");
      },
      respond: () => redirectResponse("/users/rdvs/123"),
    },
  );

  const confirmed = await confirmRendezVousBooking({ token: booking.token, code: "123456" });
  expect(confirmed.slotLabel).toBe(SLOT_LABEL);
  expect(calls).toHaveLength(7);
  expect(queue).toHaveLength(0);
  expect([...cacheState.store.keys()].some((key) => key.startsWith("rendezVous:booking:"))).toBe(
    false,
  );
});

test("accepts a recent-login-code error as the code having been sent", async () => {
  queue.push(
    {
      respond: () =>
        redirectResponse("/users/sign_in", {
          "Set-Cookie": "_rdv-sp_session=initial; path=/",
        }),
    },
    { respond: () => htmlResponse(metaHtml("csrf-signin")) },
    {
      respond: () =>
        htmlResponse(
          "<p>Un code a été envoyé à alice@commune.fr il y a moins de deux minutes.</p>",
        ),
    },
  );

  const booking = await startRendezVousBooking({
    slot: {
      value: "2027-01-05 10:00:00 +0100",
      label: SLOT_LABEL,
      startsAt: new Date("2027-01-05T09:00:00Z"),
      wizardPath: WIZARD_PATH,
    },
    firstName: "Alice",
    lastName: "Martin",
    email: "alice@commune.fr",
  });

  expect(booking.token).toMatch(/^[a-f0-9]{64}$/);
  expect(calls).toHaveLength(3);
});

test("returns an invalid_code error when the code is refused, keeping the booking state", async () => {
  const token = "a".repeat(64);
  seedBookingState(token);

  queue.push(
    { respond: () => htmlResponse(metaHtml("csrf-code")) },
    { respond: () => htmlResponse("<p>Le code est invalide.</p>") },
  );

  await expect(confirmRendezVousBooking({ token, code: "000000" })).rejects.toMatchObject({
    code: "invalid_code",
  });
  expect(getRendezVousErrorStatus("invalid_code")).toBe(400);
  expect(cacheState.store.has(`rendezVous:booking:${token}`)).toBe(true);
});

test("returns an expired error when the booking token is unknown", async () => {
  await expect(
    confirmRendezVousBooking({ token: "b".repeat(64), code: "123456" }),
  ).rejects.toBeInstanceOf(RendezVousError);
  expect(calls).toHaveLength(0);
});

test("stops for the team when several fiches exist for the email, without choosing one", async () => {
  const token = "c".repeat(64);
  seedBookingState(token);

  const form = (userId: string) => `
    <form action="/users/sessions_by_code/choix_fiche_usager" method="post">
      <input type="hidden" name="authenticity_token" value="ignored" />
      <input type="hidden" name="user_id" value="${userId}" />
    </form>`;
  queue.push(
    { respond: () => htmlResponse(metaHtml("csrf-code")) },
    { respond: () => redirectResponse("/users/sessions_by_code/liste_fiches_usagers") },
    {
      respond: () =>
        htmlResponse(
          `<html><head><meta name="csrf-token" content="csrf-list"></head><body>${form("17")}${form("18")}</body></html>`,
        ),
    },
  );

  await expect(confirmRendezVousBooking({ token, code: "123456" })).rejects.toMatchObject({
    code: "manual",
    booking: { email: "alice@commune.fr", slotLabel: SLOT_LABEL },
  });
  expect(calls).toHaveLength(3);
  expect(queue).toHaveLength(0);
});

test("selects the fiche when only one exists for the email", async () => {
  const token = "c".repeat(64);
  seedBookingState(token);

  queue.push(
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/sessions_by_code/new");
      },
      respond: () => htmlResponse(metaHtml("csrf-code")),
    },
    {
      check: (call) => {
        expect(call.method).toBe("POST");
        expect(call.url.pathname).toBe("/users/sessions_by_code");
        expect(call.body.get("authenticity_token")).toBe("csrf-code");
        expect(call.body.get("login_code[email]")).toBe("alice@commune.fr");
        expect(call.body.get("login_code[code]")).toBe("123456");
      },
      respond: () =>
        redirectResponse("/users/sessions_by_code/liste_fiches_usagers", {
          "Set-Cookie": "_rdv-sp_session=multi; path=/",
        }),
    },
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/sessions_by_code/liste_fiches_usagers");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=multi");
      },
      respond: () =>
        htmlResponse(
          `<html>
            <head><meta name="csrf-token" content="csrf-list"></head>
            <body>
              <form action="/users/sign_out" method="post"><input type="hidden" name="authenticity_token" value="logout" /></form>
              <form action="/users/sessions_by_code/choix_fiche_usager" method="post">
                <input type="hidden" name="authenticity_token" value="ignored" />
                <input type="hidden" name="user_id" value="17" />
              </form>
            </body>
          </html>`,
        ),
    },
    {
      check: (call) => {
        expect(call.method).toBe("POST");
        expect(call.url.pathname).toBe("/users/sessions_by_code/choix_fiche_usager");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=multi");
        expect(call.body.get("authenticity_token")).toBe("csrf-list");
        expect(call.body.get("user_id")).toBe("17");
      },
      respond: () =>
        redirectResponse(WIZARD_PATH, {
          "Set-Cookie": "_rdv-sp_session=single; path=/",
        }),
    },
    {
      check: (call) => {
        expect(call.method).toBe("GET");
        expect(call.url.pathname).toBe("/users/rdv_wizard_step/new");
        expect(call.headers.get("cookie")).toContain("_rdv-sp_session=single");
      },
      respond: () => htmlResponse(WIZARD_HTML),
    },
    {
      check: (call) => {
        expect(call.method).toBe("POST");
        expect(call.url.pathname).toBe("/users/rdv_wizard_step");
        expect(call.body.get("user[first_name]")).toBe("Alice");
      },
      respond: () => redirectResponse("/users/rdvs/456"),
    },
  );

  const confirmed = await confirmRendezVousBooking({ token, code: "123456" });
  expect(confirmed.slotLabel).toBe(SLOT_LABEL);
  expect(calls).toHaveLength(6);
  expect(queue).toHaveLength(0);
});

const SLOT_CACHE_KEY = `rendezVous:slots:v2:${BOOKING_URL}`;

function seedSlotCache(): void {
  cacheState.store.set(SLOT_CACHE_KEY, { value: Buffer.from(SLOTS_HTML), created_at: new Date() });
}

test("looks an unknown slot up with a single request on its week, then empties the slot cache", async () => {
  seedSlotCache();
  const value = "2027-01-05 10:00:00 +0100";
  queue.push({
    check: (call) => expect(call.url.searchParams.get("date")).toBe("2027-01-05"),
    respond: () =>
      htmlResponse(
        `<a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-05+10%3A00%3A00+%2B0100">10:00</a>`,
      ),
  });

  expect((await findRendezVousSlot(value))?.value).toBe(value);
  expect(calls).toHaveLength(1);
  expect(cacheState.store.has(SLOT_CACHE_KEY)).toBe(true);

  queue.push({ respond: () => htmlResponse("<p>Aucun créneau</p>") });
  expect(await findRendezVousSlot("2027-01-06 10:00:00 +0100")).toBeNull();
  expect(cacheState.store.has(SLOT_CACHE_KEY)).toBe(false);
});

test("a slot that is gone when starting a booking empties the slot cache", async () => {
  seedSlotCache();
  queue.push(
    { respond: () => redirectResponse("/prendre_rdv?date=2027-01-05") },
    {
      respond: () => htmlResponse(SLOTS_HTML),
    },
  );

  await expect(
    startRendezVousBooking({
      slot: {
        value: "2027-01-05 10:00:00 +0100",
        label: SLOT_LABEL,
        startsAt: new Date("2027-01-05T09:00:00Z"),
        wizardPath: WIZARD_PATH,
      },
      firstName: "Alice",
      lastName: "Martin",
      email: "alice@commune.fr",
    }),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(cacheState.store.has(SLOT_CACHE_KEY)).toBe(false);
});

test("a booking that fails after the code is accepted becomes a manual task", async () => {
  const token = "f".repeat(64);
  seedBookingState(token);
  queue.push(
    { respond: () => htmlResponse(metaHtml("csrf-code")) },
    { respond: () => redirectResponse(WIZARD_PATH) },
    { respond: () => htmlResponse("<p>Nouvelle mise en page</p>") },
  );

  await expect(confirmRendezVousBooking({ token, code: "123456" })).rejects.toMatchObject({
    code: "manual",
    booking: { email: "alice@commune.fr", slotLabel: SLOT_LABEL },
  });
});

test("a slot taken after the code is accepted stays unavailable, not manual", async () => {
  const token = "f".repeat(64);
  seedBookingState(token);
  queue.push(
    { respond: () => htmlResponse(metaHtml("csrf-code")) },
    { respond: () => redirectResponse(WIZARD_PATH) },
    { respond: () => redirectResponse("/prendre_rdv") },
  );

  await expect(confirmRendezVousBooking({ token, code: "123456" })).rejects.toMatchObject({
    code: "unavailable",
  });
});

test("a slot taken before the code is confirmed empties the slot cache", async () => {
  seedSlotCache();
  const token = "d".repeat(64);
  seedBookingState(token);
  queue.push({ respond: () => redirectResponse("/prendre_rdv") });

  await expect(confirmRendezVousBooking({ token, code: "123456" })).rejects.toMatchObject({
    code: "unavailable",
  });
  expect(cacheState.store.has(SLOT_CACHE_KEY)).toBe(false);
});

test("starting a booking purges the expired booking states", async () => {
  seedBookingState("e".repeat(64));
  cacheState.store.get(`rendezVous:booking:${"e".repeat(64)}`)!.created_at = new Date(
    Date.now() - 3600 * 1000,
  );
  seedBookingState("f".repeat(64));
  queue.push(
    { respond: () => redirectResponse("/prendre_rdv") },
    {
      respond: () => htmlResponse(SLOTS_HTML),
    },
  );

  await expect(
    startRendezVousBooking({
      slot: {
        value: "2027-01-05 10:00:00 +0100",
        label: SLOT_LABEL,
        startsAt: new Date("2027-01-05T09:00:00Z"),
        wizardPath: WIZARD_PATH,
      },
      firstName: "Alice",
      lastName: "Martin",
      email: "alice@commune.fr",
    }),
  ).rejects.toBeInstanceOf(RendezVousError);

  expect(cacheState.store.has(`rendezVous:booking:${"e".repeat(64)}`)).toBe(false);
  expect(cacheState.store.has(`rendezVous:booking:${"f".repeat(64)}`)).toBe(true);
});

test("a failed week lookup is a service error, not a vanished slot", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  seedSlotCache();
  queue.push({ respond: () => new Response("down", { status: 503 }) });

  await expect(findRendezVousSlot("2027-02-01 10:00:00 +0100")).rejects.toMatchObject({
    code: "service",
  });
  expect(cacheState.store.has(SLOT_CACHE_KEY)).toBe(true);
});

describe("when a later week page fails to load", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  const page1 = `
    <a href="/users/rdv_wizard_step/new?motif_id=42&amp;starts_at=2027-01-04+10%3A00%3A00+%2B0100">10:00</a>
    <a aria-label="semaine suivante" href="/prendre_rdv?date=2027-01-11">sem. prochaine</a>
  `;

  test("keeps the older cached listing instead of storing a partial one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    seedSlotCache();
    cacheState.store.get(SLOT_CACHE_KEY)!.created_at = new Date(Date.now() - 3600 * 1000);
    queue.push(
      { respond: () => htmlResponse(page1) },
      { respond: () => new Response("down", { status: 503 }) },
    );

    const slots = await getRendezVousSlots(false, now);

    expect(slots.map(({ value }) => value)).toEqual([
      "2026-12-15 14:30:00 +0100",
      "2026-12-16 09:00:00 +0100",
    ]);
    expect(cacheState.store.get(SLOT_CACHE_KEY)?.value.toString()).toBe(SLOTS_HTML);
  });

  test("prefers the partial fresh listing when the older copy has no slot left", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    seedSlotCache();
    cacheState.store.get(SLOT_CACHE_KEY)!.created_at = new Date(Date.now() - 3600 * 1000);
    queue.push(
      { respond: () => htmlResponse(page1) },
      { respond: () => new Response("down", { status: 503 }) },
    );

    const slots = await getRendezVousSlots(false, new Date("2027-01-01T10:00:00Z"));

    expect(slots.map(({ value }) => value)).toEqual(["2027-01-04 10:00:00 +0100"]);
    expect(cacheState.store.get(SLOT_CACHE_KEY)?.value.toString()).toBe(SLOTS_HTML);
  });

  test("shows the partial listing without caching it when nothing was cached", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    queue.push(
      { respond: () => htmlResponse(page1) },
      { respond: () => new Response("down", { status: 503 }) },
    );

    const slots = await getRendezVousSlots(true, now);

    expect(slots.map(({ value }) => value)).toEqual(["2027-01-04 10:00:00 +0100"]);
    expect(cacheState.store.has(SLOT_CACHE_KEY)).toBe(false);
  });
});

test("a booking redirect counts even when its body cannot be read", async () => {
  const token = "9".repeat(64);
  seedBookingState(token);
  const brokenBody = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("connection reset"));
        },
      }),
      { status: 302, headers: { Location: "/users/rdvs/789" } },
    );
  queue.push(
    { respond: () => htmlResponse(metaHtml("csrf-code")) },
    { respond: () => redirectResponse(WIZARD_PATH) },
    { respond: () => htmlResponse(WIZARD_HTML) },
    { respond: brokenBody },
  );

  const confirmed = await confirmRendezVousBooking({ token, code: "123456" });

  expect(confirmed.slotLabel).toBe(SLOT_LABEL);
  expect(cacheState.store.has(`rendezVous:booking:${token}`)).toBe(false);
});

describe("SIGNUP_RDVSP_URL protocol", () => {
  test("refuses plain HTTP to a remote host", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.SIGNUP_RDVSP_URL = BOOKING_URL.replace("https:", "http:");

    await expect(getRendezVousSlots(true)).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test("accepts plain HTTP to a local mock outside production", async () => {
    process.env.SIGNUP_RDVSP_URL = "http://localhost:9104/prendre_rdv";
    queue.push({ respond: () => htmlResponse(SLOTS_HTML) });

    await getRendezVousSlots(true, new Date("2026-12-15T10:00:00Z"));

    expect(calls).toHaveLength(1);
  });
});

test("a pending confirmation stops when the operator removes the setting", async () => {
  const token = "8".repeat(64);
  seedBookingState(token);
  delete process.env.SIGNUP_RDVSP_URL;

  await expect(confirmRendezVousBooking({ token, code: "123456" })).rejects.toMatchObject({
    code: "expired",
  });
  expect(calls).toHaveLength(0);
});

test("a pending confirmation stops when the setting points to another origin", async () => {
  const token = "7".repeat(64);
  seedBookingState(token);
  process.env.SIGNUP_RDVSP_URL = "https://rdv.other.example/prendre_rdv";

  await expect(confirmRendezVousBooking({ token, code: "123456" })).rejects.toMatchObject({
    code: "expired",
  });
  expect(calls).toHaveLength(0);
});
