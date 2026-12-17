// @vitest-environment node

import { RendezVousError } from "@/lib/rdvsp/server";
import { WebinaireCalDavError } from "@/lib/webinaires/caldav";
import handler from "@/pages/api/communes/signup";
import type { NextApiRequest, NextApiResponse } from "next";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findOrganizationsWithOperators: vi.fn(),
  findRendezVousSlot: vi.fn(),
  startRendezVousBooking: vi.fn(),
  findUpcomingWebinaire: vi.fn(),
  invalidateWebinaires: vi.fn(),
  addWebinaireAttendee: vi.fn(),
  isWebinaireCalDavConfigured: vi.fn(),
  postToMessages: vi.fn(),
  isMessagesConfigured: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({ cache: {}, isExpired: () => false }));
vi.mock("@/lib/db", () => ({
  findOrganizationsWithOperators: mocks.findOrganizationsWithOperators,
}));
vi.mock("@/lib/messages", () => ({
  isMessagesConfigured: mocks.isMessagesConfigured,
  postToMessages: mocks.postToMessages,
}));
vi.mock("@/lib/rdvsp/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rdvsp/server")>()),
  findRendezVousSlot: mocks.findRendezVousSlot,
  startRendezVousBooking: mocks.startRendezVousBooking,
}));
vi.mock("@/lib/webinaires/server", () => ({
  findUpcomingWebinaire: mocks.findUpcomingWebinaire,
  invalidateWebinaires: mocks.invalidateWebinaires,
}));
vi.mock("@/lib/webinaires/caldav", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/webinaires/caldav")>()),
  addWebinaireAttendee: mocks.addWebinaireAttendee,
  isWebinaireCalDavConfigured: mocks.isWebinaireCalDavConfigured,
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
  captureMessage: mocks.captureMessage,
}));

const SLOT = {
  value: "2027-01-05 10:00:00 +0100",
  label: "05/01/2027 à 10h",
  startsAt: new Date("2027-01-05T09:00:00Z"),
  wizardPath: "/users/rdv_wizard_step/new?starts_at=2027-01-05",
};
const WEBINAIRE = {
  uid: "web-1",
  title: "Webinaire",
  start: new Date("2027-01-12T09:00:00Z"),
  end: new Date("2027-01-12T10:00:00Z"),
};
const COMMUNE = {
  siret: "21010004600015",
  name: "Ambérieu-en-Bugey",
  type: "commune",
  zipcode: "01500",
  phone: "0102030405",
  rcpnt: ["1.1", "1.2"],
  operators: [],
};

const VALID_BODY = {
  siret: COMMUNE.siret,
  name: "Martin",
  firstname: "Alice",
  role: "DGS",
  email: "alice@commune.fr",
  cgu_accepted: "yes",
};

let ipCounter = 0;

interface Result {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  body: Record<string, unknown> = {},
  { method = "POST", ip }: { method?: string; ip?: string } = {},
): Promise<Result> {
  const result: Result = { status: 0, body: {} };
  const res = {
    setHeader: vi.fn(),
    status(code: number) {
      result.status = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      result.body = payload;
      return res;
    },
  };
  const req = {
    method,
    headers: { "x-forwarded-for": ip ?? `10.0.0.${++ipCounter}` },
    socket: { remoteAddress: "127.0.0.1" },
    body: { ...VALID_BODY, ...body },
  };

  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return result;
}

const messageTexts = () => mocks.postToMessages.mock.calls.map(([, text]) => text as string);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.findOrganizationsWithOperators.mockResolvedValue(COMMUNE);
  mocks.isMessagesConfigured.mockReturnValue(true);
  mocks.postToMessages.mockResolvedValue({ ok: true, status: 200 });
  mocks.isWebinaireCalDavConfigured.mockReturnValue(true);
  mocks.findRendezVousSlot.mockResolvedValue(SLOT);
  mocks.findUpcomingWebinaire.mockResolvedValue(WEBINAIRE);
  mocks.startRendezVousBooking.mockResolvedValue({ token: "t".repeat(64), slotLabel: SLOT.label });
  mocks.addWebinaireAttendee.mockResolvedValue({ added: true });
});

describe("validation", () => {
  test("only accepts POST", async () => {
    expect((await call({}, { method: "GET" })).status).toBe(405);
  });

  test("rejects missing fields, a missing CGU consent and non-string values", async () => {
    expect((await call({ role: "" })).status).toBe(400);
    expect((await call({ cgu_accepted: "no" })).status).toBe(400);
    expect((await call({ name: { $ne: "" } })).status).toBe(400);
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });

  test.each([
    "not-an-email",
    "a@b",
    "a b@c.fr",
    "a@b.fr\r\nATTENDEE:mailto:evil@x.fr",
    `${"a".repeat(250)}@c.fr`,
  ])("rejects the email %j before anything is sent", async (email) => {
    const result = await call({ email });

    expect(result.status).toBe(400);
    expect(mocks.findOrganizationsWithOperators).not.toHaveBeenCalled();
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });

  test("answers 404 for an unknown SIRET", async () => {
    mocks.findOrganizationsWithOperators.mockResolvedValue(null);

    expect((await call()).status).toBe(404);
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });

  test("limits each IP to 5 signups per hour", async () => {
    const ip = "10.99.99.99";
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await call({}, { ip })).status).toBe(201);
    }
    expect((await call({}, { ip })).status).toBe(429);
  });

  test("refuses a rendez-vous for a collectivité that is not eligible", async () => {
    mocks.findOrganizationsWithOperators.mockResolvedValue({ ...COMMUNE, rcpnt: ["2.1"] });

    const result = await call({ rendezVous: SLOT.value });

    expect(result.status).toBe(400);
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });
});

describe("notification", () => {
  test("posts the signup to Messages and answers 201", async () => {
    const result = await call();

    expect(result).toEqual({
      status: 201,
      body: { success: true, message: "Inscription réussie !" },
    });
    expect(mocks.postToMessages).toHaveBeenCalledTimes(1);
    expect(mocks.postToMessages.mock.calls[0][0]).toBe("alice@commune.fr");
    expect(messageTexts()[0]).toContain("Collectivité (SIRET 21010004600015)");
  });

  test("fails, without calling the other services, when Messages refuses the signup", async () => {
    mocks.postToMessages.mockResolvedValue({ ok: false, status: 500 });

    const result = await call({ rendezVous: SLOT.value, webinaire: "web-1" });

    expect(result.status).toBe(500);
    expect(mocks.startRendezVousBooking).not.toHaveBeenCalled();
    expect(mocks.addWebinaireAttendee).not.toHaveBeenCalled();
    expect(mocks.captureMessage).toHaveBeenCalled();
  });

  test("fails when Messages is unreachable", async () => {
    mocks.postToMessages.mockRejectedValue(new TypeError("fetch failed"));

    expect((await call()).status).toBe(500);
  });

  test("fails in production when Messages is not configured", async () => {
    mocks.isMessagesConfigured.mockReturnValue(false);

    const result = await call();

    expect(result.status).toBe(500);
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "Messages API configuration missing",
      expect.anything(),
    );
  });

  test("notifies the team before the booking and the webinaire registration", async () => {
    await call({ rendezVous: SLOT.value });
    await call({ webinaire: "web-1" });

    const [messageOrder] = mocks.postToMessages.mock.invocationCallOrder;
    expect(messageOrder).toBeLessThan(mocks.startRendezVousBooking.mock.invocationCallOrder[0]);
    expect(messageOrder).toBeLessThan(mocks.addWebinaireAttendee.mock.invocationCallOrder[0]);
  });
});

describe("rendez-vous", () => {
  test("starts the booking and asks for the code", async () => {
    const result = await call({ rendezVous: SLOT.value });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      requiresCode: true,
      bookingToken: "t".repeat(64),
      slotLabel: SLOT.label,
    });
    expect(mocks.startRendezVousBooking).toHaveBeenCalledWith(
      expect.objectContaining({ slot: SLOT, email: "alice@commune.fr", phone: "0102030405" }),
    );
    expect(messageTexts()[0]).toContain(`Rendez-vous: ${SLOT.label}`);
  });

  test("sends the visitor back to fresh slots when the slot is unknown, before any notification", async () => {
    mocks.findRendezVousSlot.mockResolvedValue(null);

    const result = await call({ rendezVous: SLOT.value });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ refresh: true });
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });

  test("sends the visitor back to fresh slots when the slot is taken at the booking", async () => {
    mocks.startRendezVousBooking.mockRejectedValue(
      new RendezVousError("unavailable", "Ce créneau n'est plus disponible."),
    );

    const result = await call({ rendezVous: SLOT.value });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ refresh: true });
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  test("keeps the signup when RDV Service Public fails, and gives the team a manual task", async () => {
    mocks.startRendezVousBooking.mockRejectedValue(new RendezVousError("service", "boom"));

    const result = await call({ rendezVous: SLOT.value });

    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ success: true });
    expect(result.body).not.toHaveProperty("requiresCode");
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(RendezVousError),
      expect.objectContaining({ tags: expect.objectContaining({ target: "rendezvous" }) }),
    );
    expect(messageTexts()).toHaveLength(2);
    expect(messageTexts()[1]).toContain("alice@commune.fr");
    expect(messageTexts()[1]).toContain(`Rendez-vous à réserver à la main: ${SLOT.label}`);
  });

  test("keeps the signup when the slot lookup itself fails", async () => {
    mocks.findRendezVousSlot.mockRejectedValue(new Error("database down"));

    const result = await call({ rendezVous: SLOT.value });

    expect(result.status).toBe(201);
    expect(mocks.startRendezVousBooking).not.toHaveBeenCalled();
    expect(messageTexts()[0]).toContain(`Rendez-vous: ${SLOT.value}`);
    expect(messageTexts()[1]).toContain("à réserver à la main");
  });

  test("treats the 'no slot' choice as a plain signup", async () => {
    const result = await call({ rendezVous: "Aucun créneau ne me convient" });

    expect(result.status).toBe(201);
    expect(mocks.findRendezVousSlot).not.toHaveBeenCalled();
  });
});

describe("webinaire", () => {
  test("adds the visitor to the webinaire", async () => {
    const result = await call({ webinaire: "web-1" });

    expect(result.status).toBe(201);
    expect(mocks.addWebinaireAttendee).toHaveBeenCalledWith({
      uid: "web-1",
      email: "alice@commune.fr",
    });
    expect(result.body.webinaireLabel).toEqual(expect.stringContaining("12/01/2027"));
  });

  test("does not claim a registration when the visitor could not be added", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));

    const result = await call({ webinaire: "web-1" });

    expect(result.body).not.toHaveProperty("webinaireLabel");
  });

  test("sends the visitor back to fresh webinaires when the webinaire is unknown", async () => {
    mocks.findUpcomingWebinaire.mockResolvedValue(null);

    const result = await call({ webinaire: "gone" });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ refresh: true });
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });

  test("sends the visitor back to fresh webinaires when it is gone at the registration", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(
      new WebinaireCalDavError("unavailable", "Ce webinaire n'est plus disponible."),
    );

    const result = await call({ webinaire: "web-1" });

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ refresh: true });
    expect(mocks.captureException).not.toHaveBeenCalled();
    expect(mocks.invalidateWebinaires).toHaveBeenCalledTimes(1);
  });

  test("refuses a webinaire for a collectivité with a perimetre operator", async () => {
    mocks.findOrganizationsWithOperators.mockResolvedValue({
      ...COMMUNE,
      operators: [{ id: "op", name: "OPSN", isPerimetre: true, isAdherent: false }],
    });

    const result = await call({ webinaire: "web-1" });

    expect(result.status).toBe(400);
    expect(mocks.postToMessages).not.toHaveBeenCalled();
    expect(mocks.addWebinaireAttendee).not.toHaveBeenCalled();
  });

  test("keeps the signup when the calendar server fails, and gives the team a manual task", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));

    const result = await call({ webinaire: "web-1" });

    expect(result.status).toBe(201);
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(WebinaireCalDavError),
      expect.objectContaining({ tags: expect.objectContaining({ target: "webinaire" }) }),
    );
    expect(messageTexts()[1]).toContain("Webinaire à ajouter à la main");
  });

  test("keeps the signup when the calendar server is not configured", async () => {
    mocks.isWebinaireCalDavConfigured.mockReturnValue(false);

    const result = await call({ webinaire: "web-1" });

    expect(result.status).toBe(201);
    expect(mocks.addWebinaireAttendee).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalled();
    expect(messageTexts()[1]).toContain("Webinaire à ajouter à la main");
  });

  test("keeps the signup when the webinaire lookup fails", async () => {
    mocks.findUpcomingWebinaire.mockRejectedValue(new Error("database down"));

    const result = await call({ webinaire: "web-1" });

    expect(result.status).toBe(201);
    expect(mocks.addWebinaireAttendee).not.toHaveBeenCalled();
    expect(messageTexts()[1]).toContain("Webinaire à ajouter à la main: web-1");
  });
});

describe("manual follow-up", () => {
  test("does not fail the signup when the follow-up notification fails, and reports it", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));
    mocks.postToMessages
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockRejectedValueOnce(new TypeError("fetch failed"));

    expect((await call({ webinaire: "web-1" })).status).toBe(201);
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "Manual follow-up not delivered to the Messages API",
      expect.objectContaining({ level: "error" }),
    );
  });

  test("reports a refused follow-up notification too", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));
    mocks.postToMessages
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 503 });

    expect((await call({ webinaire: "web-1" })).status).toBe(201);
    expect(mocks.captureMessage).toHaveBeenCalledTimes(1);
  });

  test("reports nothing when the follow-up is delivered", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));

    await call({ webinaire: "web-1" });

    expect(mocks.captureMessage).not.toHaveBeenCalled();
  });

  test("still asks for the code when only the webinaire step failed", async () => {
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));

    const result = await call({ rendezVous: SLOT.value, webinaire: "web-1" });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ requiresCode: true });
    expect(messageTexts()).toHaveLength(2);
    expect(messageTexts()[1]).toContain("Webinaire à ajouter à la main");
  });

  test("lists both manual tasks in one message", async () => {
    mocks.startRendezVousBooking.mockRejectedValue(new RendezVousError("service", "boom"));
    mocks.addWebinaireAttendee.mockRejectedValue(new WebinaireCalDavError("service", "boom"));

    const result = await call({ rendezVous: SLOT.value, webinaire: "web-1" });

    expect(result.status).toBe(201);
    expect(messageTexts()).toHaveLength(2);
    expect(messageTexts()[1]).toContain("Rendez-vous à réserver à la main");
    expect(messageTexts()[1]).toContain("Webinaire à ajouter à la main");
  });
});
