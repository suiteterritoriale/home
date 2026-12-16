import { isMessagesConfigured, postToMessages } from "@/lib/messages";
import {
  confirmRendezVousBooking,
  getRendezVousErrorStatus,
  RendezVousError,
} from "@/lib/rdvsp/server";
import * as Sentry from "@sentry/nextjs";
import type { NextApiRequest, NextApiResponse } from "next";
import { RateLimiterMemory } from "rate-limiter-flexible";

interface ConfirmRequestBody {
  token?: string;
  code?: string;
}

type ConfirmResponse = {
  success: boolean;
  message?: string;
  slotLabel?: string;
  /** The proposed slots are outdated: the page must reload them. */
  refresh?: boolean;
  /** The booking is not made: the team will book it by hand. */
  manual?: boolean;
};

const MAX_REQUESTS_PER_HOUR = 20;
const rateLimiter = new RateLimiterMemory({
  points: MAX_REQUESTS_PER_HOUR,
  duration: 60 * 60,
});

const TOKEN_REGEX = /^[a-f0-9]{64}$/i;
const CODE_REGEX = /^\d{6}$/;

const getIp = (req: NextApiRequest): string => {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
};

export default async function handler(req: NextApiRequest, res: NextApiResponse<ConfirmResponse>) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).json({ success: false, message: `Méthode ${req.method} non autorisée` });
  }

  const ip = getIp(req);
  try {
    await rateLimiter.consume(ip);
  } catch (rateLimiterRes) {
    let retrySeconds = 1;
    if (
      typeof rateLimiterRes === "object" &&
      rateLimiterRes !== null &&
      "msBeforeNext" in rateLimiterRes &&
      typeof rateLimiterRes.msBeforeNext === "number"
    ) {
      retrySeconds = Math.ceil(rateLimiterRes.msBeforeNext / 1000);
    }
    res.setHeader("Retry-After", String(retrySeconds));
    return res
      .status(429)
      .json({ success: false, message: "Trop de tentatives. Veuillez réessayer plus tard." });
  }

  const body = (req.body ?? {}) as ConfirmRequestBody;
  const token = typeof body.token === "string" ? body.token.trim() : "";
  const code = typeof body.code === "string" ? body.code.trim() : "";

  if (!TOKEN_REGEX.test(token)) {
    return res.status(400).json({
      success: false,
      message: "Demande de rendez-vous invalide. Veuillez sélectionner à nouveau un créneau.",
    });
  }
  if (!CODE_REGEX.test(code)) {
    return res.status(400).json({
      success: false,
      message: "Veuillez saisir le code à 6 chiffres reçu par email.",
    });
  }

  try {
    const result = await confirmRendezVousBooking({ token: token.toLowerCase(), code });
    return res.status(200).json({
      success: true,
      message: "Rendez-vous confirmé !",
      slotLabel: result.slotLabel,
    });
  } catch (error) {
    console.error("Rendez-vous confirmation API Error:", error);

    // The code was accepted but the booking failed: tell the team, and show the visitor
    // the "request received" screen, since a retry would need a new code.
    if (error instanceof RendezVousError && error.code === "manual" && error.booking) {
      Sentry.captureException(error, {
        tags: { api_route: "/api/communes/rendezvous/confirm" },
      });
      if (isMessagesConfigured()) {
        let delivered = false;
        try {
          const response = await postToMessages(
            error.booking.email,
            `Action manuelle requise: le rendez-vous du ${error.booking.slotLabel} n'a pas pu être réservé automatiquement pour ${error.booking.email}. Le code de connexion a été validé, la réservation est à faire à la main sur RDV Service Public.`,
          );
          delivered = response.ok;
        } catch (messagesError) {
          console.error("Failed to post the manual follow-up to Messages API:", messagesError);
        }
        if (!delivered) {
          Sentry.captureMessage("Manual follow-up not delivered to the Messages API", {
            level: "error",
            extra: { booking: error.booking },
            tags: { api_route: "/api/communes/rendezvous/confirm", target: "messages" },
          });
        }
      }
      return res.status(200).json({ success: true, manual: true, message: error.message });
    }

    // Wrong, expired or unavailable are user-side outcomes, not worth a Sentry event.
    if (error instanceof RendezVousError && error.code !== "service") {
      return res.status(getRendezVousErrorStatus(error.code)).json({
        success: false,
        message: error.message,
        refresh: error.code === "unavailable",
      });
    }

    Sentry.captureException(error, {
      tags: { api_route: "/api/communes/rendezvous/confirm" },
    });

    if (error instanceof RendezVousError) {
      return res.status(getRendezVousErrorStatus(error.code)).json({
        success: false,
        message: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message:
        "Erreur lors de la confirmation du rendez-vous. Veuillez réessayer plus tard ou nous contacter.",
    });
  }
}
