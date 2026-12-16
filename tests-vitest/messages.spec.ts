// @vitest-environment node

import { isMessagesConfigured, postToMessages } from "@/lib/messages";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

beforeEach(() => {
  vi.stubEnv("SIGNUP_MESSAGES_API_ENDPOINT", "https://messages.example.test/api/");
  vi.stubEnv("SIGNUP_MESSAGES_CHANNEL_ID", "channel-1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("isMessagesConfigured", () => {
  test("needs both the endpoint and the channel", () => {
    expect(isMessagesConfigured()).toBe(true);

    vi.stubEnv("SIGNUP_MESSAGES_CHANNEL_ID", "");
    expect(isMessagesConfigured()).toBe(false);

    vi.stubEnv("SIGNUP_MESSAGES_CHANNEL_ID", "channel-1");
    vi.stubEnv("SIGNUP_MESSAGES_API_ENDPOINT", "");
    expect(isMessagesConfigured()).toBe(false);
  });
});

describe("postToMessages", () => {
  test("posts the message to the channel", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await postToMessages("alice@commune.fr", "Bonjour");

    expect(response.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://messages.example.test/api/deliver/");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      "X-Channel-ID": "channel-1",
    });
    expect(JSON.parse(init.body)).toEqual({ email: "alice@commune.fr", textBody: "Bonjour" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test("retries once after a 5xx", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await postToMessages("alice@commune.fr", "Bonjour");

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("returns the last response when the 5xx persists", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("boom", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await postToMessages("alice@commune.fr", "Bonjour");

    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("does not retry a 4xx", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("nope", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    const response = await postToMessages("alice@commune.fr", "Bonjour");

    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("retries once after a network error", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(postToMessages("alice@commune.fr", "Bonjour")).resolves.toMatchObject({
      status: 200,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("throws when both attempts fail on the network", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(postToMessages("alice@commune.fr", "Bonjour")).rejects.toThrow("fetch failed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("throws without a request when Messages is not configured", async () => {
    vi.stubEnv("SIGNUP_MESSAGES_API_ENDPOINT", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(postToMessages("alice@commune.fr", "Bonjour")).rejects.toThrow("not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
