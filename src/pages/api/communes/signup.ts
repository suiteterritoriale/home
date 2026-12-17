import { findOrganizationsWithOperators } from "@/lib/db";
import { isMessagesConfigured, postToMessages } from "@/lib/messages";
import { hasRendezVousCriteria, NO_SLOT_VALUE } from "@/lib/rdvsp";
import {
  findRendezVousSlot,
  getRendezVousErrorStatus,
  RendezVousError,
  startRendezVousBooking,
  type StartRendezVousBookingResult,
} from "@/lib/rdvsp/server";
import { formatWebinaireSlot } from "@/lib/webinaires";
import {
  addWebinaireAttendee,
  getWebinaireCalDavErrorStatus,
  isValidEmail,
  isWebinaireCalDavConfigured,
  WebinaireCalDavError,
} from "@/lib/webinaires/caldav";
import { findUpcomingWebinaire, invalidateWebinaires } from "@/lib/webinaires/server";
import * as Sentry from "@sentry/nextjs";
import type { NextApiRequest, NextApiResponse } from "next";
import { RateLimiterMemory } from "rate-limiter-flexible";

interface SignUpRequestBody {
  siret: string;
  name: string;
  firstname: string;
  email: string;
  role: string;
  cgu_accepted: "yes";
  precisions?: string;
  webinaire?: string;
  rendezVous?: string;
  operatorId?: string;
}

type SignUpResponse = {
  success: boolean;
  message?: string;
  requiresCode?: boolean;
  bookingToken?: string;
  slotLabel?: string;
  /** Set when the visitor was added to a webinaire: its invitation is emailed. */
  webinaireLabel?: string;
  /** The proposed slots are outdated: the page must reload them. */
  refresh?: boolean;
};

const MAX_REQUESTS_PER_HOUR = 5;
const rateLimiter = new RateLimiterMemory({
  points: MAX_REQUESTS_PER_HOUR,
  duration: 60 * 60,
});

const getIp = (req: NextApiRequest): string => {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
};

const MAX_FIELD_LENGTH = 1024;

export default async function handler(req: NextApiRequest, res: NextApiResponse<SignUpResponse>) {
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).json({ success: false, message: `Méthode ${req.method} non autorisée` });
  }

  // Rate limiting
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

  const {
    siret,
    name,
    firstname,
    role,
    email,
    precisions,
    webinaire,
    rendezVous,
    cgu_accepted,
    operatorId,
  }: SignUpRequestBody = req.body;

  // Validation
  const requiredFields: (keyof SignUpRequestBody)[] = [
    "siret",
    "name",
    "firstname",
    "role",
    "email",
    "cgu_accepted",
  ];
  const missingFields = requiredFields.filter(
    (field) => req.body[field] === undefined || req.body[field] === "",
  );

  if (missingFields.length > 0) {
    return res.status(400).json({
      success: false,
      message: `Champs obligatoires manquants: ${missingFields.join(", ")}`,
    });
  }

  if (cgu_accepted !== "yes") {
    return res.status(400).json({
      success: false,
      message: "Vous devez accepter les Conditions Générales d'Utilisation.",
    });
  }

  for (const field of ["siret", "name", "firstname", "role", "email"] as const) {
    if (typeof req.body[field] !== "string") {
      return res.status(400).json({
        success: false,
        message: `Le champ ${field} est invalide.`,
      });
    }
  }

  if (!isValidEmail(email)) {
    return res.status(400).json({
      success: false,
      message: "L'adresse email fournie est invalide.",
    });
  }

  const fieldsToValidateLength: (keyof SignUpRequestBody)[] = [
    "siret",
    "name",
    "firstname",
    "role",
    "email",
    "precisions",
    "webinaire",
    "rendezVous",
  ];
  for (const field of fieldsToValidateLength) {
    const value = req.body[field];
    if (value && typeof value === "string" && value.length > MAX_FIELD_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Le champ ${field} dépasse la longueur maximale autorisée de ${MAX_FIELD_LENGTH} caractères.`,
      });
    }
  }

  let recordToAdd: Record<string, string | number> | null = null;

  try {
    const commune = await findOrganizationsWithOperators(siret);
    if (!commune) {
      Sentry.captureMessage("Commune not found during signup", {
        level: "warning",
        extra: { siret },
      });
      return res
        .status(404)
        .json({ success: false, message: "Collectivité non trouvée pour le SIRET fourni." });
    }

    const fullName = firstname ? `${firstname} ${name}` : name;

    // Resolve operator info from form selection
    const selectedOperator = operatorId
      ? (commune.operators || []).find((op) => op.id === operatorId)
      : null;
    const opsnName = selectedOperator?.name || "";
    const membreOpsn = selectedOperator ? (selectedOperator.isAdherent ? "Oui" : "Non") : "";

    const rendezVousSelection = typeof rendezVous === "string" ? rendezVous.trim() : "";
    const selectedRendezVousSlot =
      rendezVousSelection && rendezVousSelection !== NO_SLOT_VALUE ? rendezVousSelection : null;

    if (selectedRendezVousSlot) {
      const hasPerimetreOperator = (commune.operators || []).some((op) => op.isPerimetre);
      if (hasPerimetreOperator || !hasRendezVousCriteria(commune.rcpnt, commune.email_official)) {
        return res.status(400).json({
          success: false,
          message:
            "La prise de rendez-vous individuel n'est pas disponible pour cette collectivité.",
        });
      }
    }

    // The signup is recorded by the Messages notification below. A failure of
    // the booking or webinaire services must not fail it: the team handles
    // those by hand. Only a slot that is no longer available goes back to the user.
    const manualFollowUps: string[] = [];
    const degrade = (target: string, error: unknown, followUp: string) => {
      console.error(`Signup ${target} step failed:`, error);
      Sentry.captureException(error, {
        extra: { requestBody: req.body, signupRecordAttempt: recordToAdd },
        tags: { api_route: "/api/communes/signup", target },
      });
      manualFollowUps.push(followUp);
    };

    let rendezVousSlot: Awaited<ReturnType<typeof findRendezVousSlot>> = null;
    let rendezVousLookupFailed = false;
    if (selectedRendezVousSlot) {
      try {
        rendezVousSlot = await findRendezVousSlot(selectedRendezVousSlot);
      } catch (error) {
        rendezVousLookupFailed = true;
        degrade("rendezvous", error, `Rendez-vous à réserver à la main: ${selectedRendezVousSlot}`);
      }
    }
    if (selectedRendezVousSlot && !rendezVousSlot && !rendezVousLookupFailed) {
      return res.status(409).json({
        success: false,
        message: "Ce créneau n'est plus disponible. Veuillez en sélectionner un autre.",
        refresh: true,
      });
    }

    const webinaireSelection = typeof webinaire === "string" ? webinaire.trim() : "";
    if (
      webinaireSelection &&
      webinaireSelection !== NO_SLOT_VALUE &&
      (commune.operators || []).some((op) => op.isPerimetre)
    ) {
      return res.status(400).json({
        success: false,
        message: "L'inscription à un webinaire n'est pas disponible pour cette collectivité.",
      });
    }
    let selectedWebinaire: Awaited<ReturnType<typeof findUpcomingWebinaire>> = null;
    let webinaireLookupFailed = false;
    if (webinaireSelection && webinaireSelection !== NO_SLOT_VALUE) {
      try {
        selectedWebinaire = await findUpcomingWebinaire(webinaireSelection);
      } catch (error) {
        webinaireLookupFailed = true;
        degrade("webinaire", error, `Webinaire à ajouter à la main: ${webinaireSelection}`);
      }
    }

    if (
      webinaireSelection &&
      webinaireSelection !== NO_SLOT_VALUE &&
      !selectedWebinaire &&
      !webinaireLookupFailed
    ) {
      return res.status(409).json({
        success: false,
        message: "Ce webinaire n'est plus disponible. Veuillez en sélectionner un autre.",
        refresh: true,
      });
    }

    const webinaireLabel = selectedWebinaire
      ? formatWebinaireSlot(selectedWebinaire).label
      : webinaireSelection;

    recordToAdd = {
      Nom: fullName,
      Prenom: firstname || "",
      Mail: email,
      Fonction: role,
      Structure: commune.name,
      SIRET: commune.siret,
      Telephone: commune.phone || "",
      ...(commune.type === "commune" ? { CP: commune.zipcode || "" } : {}),
      OPSN: opsnName,
      Membre_OPSN: membreOpsn,
      RendezVous: rendezVousSlot?.label || rendezVousSelection || webinaireLabel || "",
      Precisions: precisions || "",
      IP: ip,
    };

    const messagesConfigured = isMessagesConfigured();

    if (!messagesConfigured) {
      if (process.env.NODE_ENV === "development") {
        console.warn(
          "SIGNUP_MESSAGES_API_ENDPOINT or SIGNUP_MESSAGES_CHANNEL_ID is not configured; skipping Messages API in development.",
        );
      } else {
        console.error(
          "SIGNUP_MESSAGES_API_ENDPOINT or SIGNUP_MESSAGES_CHANNEL_ID is not configured.",
        );
        Sentry.captureMessage("Messages API configuration missing", {
          level: "error",
          extra: { requestBody: req.body },
        });
        return res.status(500).json({
          success: false,
          message:
            "Erreur de configuration serveur. Veuillez réessayer plus tard ou nous contacter.",
        });
      }
    }

    const textBody = [
      `Nouvelle inscription depuis le formulaire de contact`,
      ``,
      `Collectivité (SIRET ${recordToAdd.SIRET}): ${recordToAdd.Structure}`,
      `Nom: ${recordToAdd.Nom}`,
      `Email: ${recordToAdd.Mail}`,
      `Fonction: ${recordToAdd.Fonction}`,
      `Téléphone: ${recordToAdd.Telephone || "Inconnu"}`,
      recordToAdd.CP ? `Code postal: ${recordToAdd.CP}` : "",
      recordToAdd.OPSN ? `OPSN: ${recordToAdd.OPSN}` : "",
      recordToAdd.Membre_OPSN ? `Membre OPSN: ${recordToAdd.Membre_OPSN}` : "",
      recordToAdd.RendezVous ? `Rendez-vous: ${recordToAdd.RendezVous}` : "",
      recordToAdd.Precisions ? `Précisions: ${recordToAdd.Precisions}` : "",
    ].join("\n");

    // First thing after validation: the team must be notified even if the
    // booking or the webinaire registration below fails and the user retries
    // (which sends a second notification).
    if (messagesConfigured) {
      const messagesResponse = await postToMessages(email, textBody);

      if (!messagesResponse.ok) {
        const errorMsg = `Failed to post signup to Messages API (status ${messagesResponse.status}).`;
        console.error(errorMsg);
        Sentry.captureMessage(errorMsg, {
          level: "error",
          extra: { requestBody: req.body, status: messagesResponse.status },
          tags: { api_route: "/api/communes/signup", target: "messages" },
        });
        return res.status(500).json({
          success: false,
          message:
            "Échec de l'enregistrement de l'inscription (service distant). Veuillez réessayer plus tard ou nous contacter.",
        });
      }
    }

    let rendezVousBooking: StartRendezVousBookingResult | null = null;
    if (rendezVousSlot) {
      try {
        rendezVousBooking = await startRendezVousBooking({
          slot: rendezVousSlot,
          firstName: firstname.trim(),
          lastName: name.trim(),
          email: email.trim(),
          phone: commune.phone?.trim() || undefined,
        });
      } catch (error) {
        if (error instanceof RendezVousError && error.code === "unavailable") throw error;
        degrade("rendezvous", error, `Rendez-vous à réserver à la main: ${rendezVousSlot.label}`);
      }
    }

    let registeredWebinaireLabel: string | null = null;
    if (selectedWebinaire) {
      try {
        if (!isWebinaireCalDavConfigured()) {
          if (process.env.NODE_ENV === "development") {
            console.warn(
              "WEBINAIRES_CALDAV_URL, WEBINAIRES_CALDAV_USERNAME or WEBINAIRES_CALDAV_PASSWORD is not configured; skipping CalDAV attendee in development.",
            );
          } else {
            throw new Error("Webinaire CalDAV configuration missing");
          }
        } else {
          await addWebinaireAttendee({ uid: selectedWebinaire.uid, email: email.trim() });
          registeredWebinaireLabel = webinaireLabel;
        }
      } catch (error) {
        if (error instanceof WebinaireCalDavError && error.code === "unavailable") {
          // The page reloads its list on this answer: it must not read the stale copy.
          await invalidateWebinaires();
          throw error;
        }
        degrade("webinaire", error, `Webinaire à ajouter à la main: ${webinaireLabel}`);
      }
    }

    if (manualFollowUps.length > 0) {
      // The first notification already reached the team, so the visitor's answer does not
      // depend on this one. If it is not delivered, Sentry still holds the task.
      if (messagesConfigured) {
        let delivered = false;
        try {
          const response = await postToMessages(
            email,
            [
              `Action manuelle requise pour l'inscription de ${recordToAdd.Mail}:`,
              ...manualFollowUps,
            ].join("\n"),
          );
          delivered = response.ok;
        } catch (error) {
          console.error("Failed to post the manual follow-up to Messages API:", error);
        }
        if (!delivered) {
          Sentry.captureMessage("Manual follow-up not delivered to the Messages API", {
            level: "error",
            extra: { email, manualFollowUps },
            tags: { api_route: "/api/communes/signup", target: "messages" },
          });
        }
      }
      // With a started booking the user still has to enter the code below.
      if (!rendezVousBooking) {
        return res.status(201).json({
          success: true,
          message:
            "Votre demande est enregistrée. Nous n'avons pas pu finaliser automatiquement votre inscription, notre équipe vous recontactera par email.",
        });
      }
    }

    if (rendezVousBooking) {
      return res.status(200).json({
        success: true,
        message: "Un code de confirmation vous a été envoyé par email.",
        requiresCode: true,
        bookingToken: rendezVousBooking.token,
        slotLabel: rendezVousBooking.slotLabel,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Inscription réussie !",
      ...(registeredWebinaireLabel ? { webinaireLabel: registeredWebinaireLabel } : {}),
    });
  } catch (error: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
    console.error("Signup API Error:", error);
    // A slot that is gone is a user-side outcome, not worth a Sentry event.
    const slotGone =
      (error instanceof RendezVousError || error instanceof WebinaireCalDavError) &&
      error.code === "unavailable";
    if (!slotGone) {
      Sentry.captureException(error, {
        extra: { requestBody: req.body, signupRecordAttempt: recordToAdd },
        tags: { api_route: "/api/communes/signup" },
      });
    }

    if (error instanceof RendezVousError) {
      return res.status(getRendezVousErrorStatus(error.code)).json({
        success: false,
        message: error.message,
        refresh: error.code === "unavailable",
      });
    }

    if (error instanceof WebinaireCalDavError) {
      return res.status(getWebinaireCalDavErrorStatus(error.code)).json({
        success: false,
        message: error.message,
        refresh: error.code === "unavailable",
      });
    }

    let userMessage =
      "Échec du traitement de l'inscription. Veuillez réessayer plus tard ou nous contacter.";
    if (error.message) {
      userMessage = `Échec du traitement de l'inscription: ${error.message}. Veuillez réessayer plus tard ou nous contacter.`;
    }

    return res.status(500).json({
      success: false,
      message: userMessage,
    });
  }
}
