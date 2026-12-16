const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 2;

export function isMessagesConfigured(): boolean {
  return Boolean(
    process.env.SIGNUP_MESSAGES_API_ENDPOINT && process.env.SIGNUP_MESSAGES_CHANNEL_ID,
  );
}

/**
 * Delivers a message to the team channel. One retry on a network error, a
 * timeout or a 5xx. Throws when both attempts fail on the network or when
 * Messages is not configured.
 */
export async function postToMessages(email: string, textBody: string): Promise<Response> {
  const endpoint = process.env.SIGNUP_MESSAGES_API_ENDPOINT;
  const channelId = process.env.SIGNUP_MESSAGES_CHANNEL_ID;
  if (!endpoint || !channelId) {
    throw new Error(
      "SIGNUP_MESSAGES_API_ENDPOINT or SIGNUP_MESSAGES_CHANNEL_ID is not configured.",
    );
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(`${endpoint}deliver/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Channel-ID": channelId,
        },
        body: JSON.stringify({ email, textBody }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status < 500 || attempt === MAX_ATTEMPTS - 1) return response;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
