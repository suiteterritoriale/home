// @vitest-environment node

import { RendezVousError } from "@/lib/rdvsp/server";
import handler from "@/pages/api/communes/rendezvous/confirm";
import type { NextApiRequest, NextApiResponse } from "next";
import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  confirmRendezVousBooking: vi.fn(),
  postToMessages: vi.fn(),
  isMessagesConfigured: vi.fn(),
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({ cache: {}, isExpired: () => false }));
vi.mock("@/lib/messages", () => ({
  isMessagesConfigured: mocks.isMessagesConfigured,
  postToMessages: mocks.postToMessages,
}));
vi.mock("@/lib/rdvsp/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rdvsp/server")>()),
  confirmRendezVousBooking: mocks.confirmRendezVousBooking,
}));
vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
  captureMessage: mocks.captureMessage,
}));

const TOKEN = "a".repeat(64);
let ipCounter = 0;

interface Result {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  body: Record<string, unknown> = { token: TOKEN, code: "123456" },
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
    headers: { "x-forwarded-for": ip ?? `10.1.0.${++ipCounter}` },
    socket: { remoteAddress: "127.0.0.1" },
    body,
  };

  await handler(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return result;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.isMessagesConfigured.mockReturnValue(true);
  mocks.postToMessages.mockResolvedValue({ ok: true, status: 200 });
});

describe("request checks", () => {
  test("only accepts POST", async () => {
    expect((await call({}, { method: "GET" })).status).toBe(405);
  });

  test("rejects a malformed token or code without calling RDV Service Public", async () => {
    expect((await call({ token: "abc", code: "123456" })).status).toBe(400);
    expect((await call({ token: TOKEN, code: "12345" })).status).toBe(400);
    expect((await call({ token: TOKEN, code: "abcdef" })).status).toBe(400);
    expect((await call({ token: { $ne: "" }, code: "123456" })).status).toBe(400);
    expect(mocks.confirmRendezVousBooking).not.toHaveBeenCalled();
  });

  test("limits each IP to 20 attempts per hour", async () => {
    mocks.confirmRendezVousBooking.mockResolvedValue({ slotLabel: "x" });
    const ip = "10.98.98.98";
    for (let attempt = 0; attempt < 20; attempt++) {
      expect((await call(undefined, { ip })).status).toBe(200);
    }
    expect((await call(undefined, { ip })).status).toBe(429);
  });
});

describe("confirmation", () => {
  test("confirms the booking with the lowercased token", async () => {
    mocks.confirmRendezVousBooking.mockResolvedValue({ slotLabel: "05/01/2027 à 10h" });

    const result = await call({ token: TOKEN.toUpperCase(), code: "123456" });

    expect(result).toEqual({
      status: 200,
      body: { success: true, message: "Rendez-vous confirmé !", slotLabel: "05/01/2027 à 10h" },
    });
    expect(mocks.confirmRendezVousBooking).toHaveBeenCalledWith({ token: TOKEN, code: "123456" });
  });

  test.each([
    ["invalid_code", 400, false],
    ["expired", 410, false],
    ["unavailable", 409, true],
  ] as const)("answers %s with status %i and no Sentry event", async (code, status, refresh) => {
    mocks.confirmRendezVousBooking.mockRejectedValue(new RendezVousError(code, "message"));

    const result = await call();

    expect(result.status).toBe(status);
    expect(result.body).toMatchObject({ success: false, message: "message", refresh });
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  test("reports a service failure to Sentry and answers 502", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(new RendezVousError("service", "boom"));

    const result = await call();

    expect(result.status).toBe(502);
    expect(result.body).toMatchObject({ success: false, message: "boom" });
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
  });

  test("reports an unexpected error to Sentry and answers 500", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(new Error("unexpected"));

    const result = await call();

    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ success: false });
    expect(result.body.message).not.toContain("unexpected");
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
  });
});

describe("booking that fails after the code is accepted", () => {
  const manualError = () =>
    new RendezVousError("manual", "Votre demande est enregistrée.", {
      email: "alice@commune.fr",
      slotLabel: "05/01/2027 à 10h",
    });

  test("shows the visitor a success, tells the team and reports to Sentry", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(manualError());

    const result = await call();

    expect(result).toEqual({
      status: 200,
      body: { success: true, manual: true, message: "Votre demande est enregistrée." },
    });
    expect(mocks.captureException).toHaveBeenCalledTimes(1);
    expect(mocks.postToMessages).toHaveBeenCalledTimes(1);
    const [email, text] = mocks.postToMessages.mock.calls[0];
    expect(email).toBe("alice@commune.fr");
    expect(text).toContain("05/01/2027 à 10h");
    expect(text).toContain("alice@commune.fr");
  });

  test("still succeeds when the team notification fails, and reports that it was not delivered", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(manualError());
    mocks.postToMessages.mockRejectedValue(new TypeError("fetch failed"));

    expect((await call()).status).toBe(200);
    expect(mocks.captureMessage).toHaveBeenCalledWith(
      "Manual follow-up not delivered to the Messages API",
      expect.objectContaining({ level: "error" }),
    );
  });

  test("reports a refused notification too, not only a thrown one", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(manualError());
    mocks.postToMessages.mockResolvedValue({ ok: false, status: 500 });

    expect((await call()).status).toBe(200);
    expect(mocks.captureMessage).toHaveBeenCalledTimes(1);
  });

  test("does not report anything when the notification is delivered", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(manualError());

    await call();

    expect(mocks.captureMessage).not.toHaveBeenCalled();
  });

  test("still succeeds when Messages is not configured", async () => {
    mocks.confirmRendezVousBooking.mockRejectedValue(manualError());
    mocks.isMessagesConfigured.mockReturnValue(false);

    expect((await call()).status).toBe(200);
    expect(mocks.postToMessages).not.toHaveBeenCalled();
  });
});
