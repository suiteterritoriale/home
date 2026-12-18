import { cache, isExpired } from "@/lib/cache";
import * as Sentry from "@sentry/nextjs";
import { randomBytes } from "crypto";
import {
  getRendezVousSlotDisplay,
  parseHtmlAttributes,
  parseRendezVousNextPagePath,
  parseRendezVousSlots,
  RENDEZ_VOUS_CALENDAR_DAYS,
  type ParsedRendezVousSlot,
} from "./index";

const SLOT_CACHE_KEY_PREFIX = "rendezVous:slots:v2";
const SLOT_CACHE_TTL_SECONDS = 12 * 60;
const BOOKING_CACHE_KEY_PREFIX = "rendezVous:booking:";
const BOOKING_CACHE_TTL_SECONDS = 30 * 60;
const REQUEST_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 5;
const MAX_SLOT_PAGES = 4;

/** "manual": the code was accepted but the booking itself failed, the team must book by hand. */
export type RendezVousErrorCode = "invalid_code" | "expired" | "unavailable" | "service" | "manual";

const STATUS_BY_ERROR_CODE: Record<RendezVousErrorCode, number> = {
  invalid_code: 400,
  expired: 410,
  unavailable: 409,
  service: 502,
  manual: 502,
};

export class RendezVousError extends Error {
  constructor(
    public readonly code: RendezVousErrorCode,
    message: string,
    public readonly booking?: { email: string; slotLabel: string },
  ) {
    super(message);
    this.name = "RendezVousError";
  }
}

export function getRendezVousErrorStatus(code: RendezVousErrorCode): number {
  return STATUS_BY_ERROR_CODE[code] ?? 502;
}

interface RendezVousBookingState {
  cookies: Record<string, string>;
  wizardUrl: string;
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
  slotValue: string;
  slotLabel: string;
}

export interface StartRendezVousBookingInput {
  slot: ParsedRendezVousSlot;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
}

export interface StartRendezVousBookingResult {
  token: string;
  slotLabel: string;
}

export interface ConfirmRendezVousBookingInput {
  token: string;
  code: string;
}

export interface ConfirmRendezVousBookingResult {
  slotLabel: string;
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const [name, value] of Object.entries(initial)) {
        this.cookies.set(name, value);
      }
    }
  }

  update(headers: Headers): void {
    for (const setCookie of getSetCookies(headers)) {
      const [pair, ...attributes] = setCookie.split(";");
      const separatorIndex = pair.indexOf("=");
      if (separatorIndex <= 0) continue;

      const name = pair.slice(0, separatorIndex).trim();
      const value = pair.slice(separatorIndex + 1).trim();
      const isExpired = attributes.some((attribute) => {
        const normalized = attribute.trim().toLowerCase();
        if (normalized.startsWith("max-age=")) {
          const maxAge = Number(normalized.slice("max-age=".length));
          if (Number.isFinite(maxAge)) return maxAge <= 0;
        }
        if (normalized.startsWith("expires=")) {
          const expires = new Date(attribute.trim().slice("expires=".length));
          return !Number.isNaN(expires.getTime()) && expires.getTime() <= Date.now();
        }
        return false;
      });

      if (isExpired) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  toHeader(): string {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  serialize(): Record<string, string> {
    return Object.fromEntries(this.cookies.entries());
  }
}

interface HttpResult {
  status: number;
  url: URL;
  location: URL | null;
  text: string;
}

function getRendezVousEnvUrl(): string | null {
  const raw = process.env.SIGNUP_RDVSP_URL?.trim();
  if (!raw) return null;

  try {
    const url = new URL(raw);
    // Names and session cookies travel there: HTTPS only, plain HTTP just for a local mock.
    const isLocalMock =
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      process.env.NODE_ENV !== "production";
    if (url.protocol !== "https:" && !isLocalMock) {
      console.error("SIGNUP_RDVSP_URL must use https.");
      return null;
    }
    return url.toString();
  } catch (error) {
    console.error(
      `Invalid SIGNUP_RDVSP_URL: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

function getSetCookies(headers: Headers): string[] {
  const headersWithGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headersWithGetSetCookie.getSetCookie === "function") {
    return headersWithGetSetCookie.getSetCookie();
  }
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}

function toSlots(html: string, baseUrl: string, now: Date): ParsedRendezVousSlot[] {
  try {
    return parseRendezVousSlots(html, { baseUrl, now });
  } catch (error) {
    console.error(
      `Failed to parse rendez-vous slots: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

async function fetchSlotsHtml(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "fr-FR,fr;q=0.9",
      },
      cache: "no-store",
    });

    if (!response.ok) {
      console.error(`Failed to fetch rendez-vous slots (status ${response.status}).`);
      return null;
    }

    return await response.text();
  } catch (error) {
    console.error(
      `Failed to fetch rendez-vous slots: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** `complete` is false when a page failed to load: `html` then holds only the pages before it. */
async function fetchSlotsPages(
  startUrl: string,
  initialTimeoutMs: number,
  now: Date,
): Promise<{ html: string | null; complete: boolean }> {
  const visited = new Set<string>();
  const pages: string[] = [];
  const days = new Set<string>();
  let currentUrl = startUrl;
  let complete = true;

  for (let page = 0; page < MAX_SLOT_PAGES; page++) {
    if (visited.has(currentUrl)) break;
    visited.add(currentUrl);

    const html = await fetchSlotsHtml(currentUrl, page === 0 ? initialTimeoutMs : 5000);
    if (!html) {
      complete = false;
      break;
    }
    pages.push(html);

    for (const slot of toSlots(html, currentUrl, now)) {
      const display = getRendezVousSlotDisplay(slot.value);
      if (display) days.add(display.dayKey);
    }
    if (days.size >= RENDEZ_VOUS_CALENDAR_DAYS) break;

    const nextPath = parseRendezVousNextPagePath(html, currentUrl);
    if (!nextPath) break;
    currentUrl = new URL(nextPath, currentUrl).toString();
  }

  return { html: pages.length > 0 ? pages.join("\n") : null, complete };
}

/**
 * Upcoming creneaux from RDV Service Public, cached in Postgres. When the page
 * is unreachable, the last cached copy is reused instead of failing the page.
 */
export async function getRendezVousSlots(
  forceRefresh: boolean = false,
  now: Date = new Date(),
): Promise<ParsedRendezVousSlot[]> {
  const url = getRendezVousEnvUrl();
  if (!url) return [];

  const cacheKey = `${SLOT_CACHE_KEY_PREFIX}:${url}`;
  const cacheEntry = forceRefresh ? null : await cache.get(cacheKey);

  if (cacheEntry && !isExpired(cacheEntry, SLOT_CACHE_TTL_SECONDS)) {
    return toSlots(cacheEntry.value.toString("utf8"), url, now);
  }

  const fresh = await fetchSlotsPages(url, cacheEntry ? 5000 : 10000, now);
  const freshHtml = fresh.html;

  if (freshHtml && fresh.complete) {
    try {
      await cache.set(cacheKey, Buffer.from(freshHtml, "utf8"));
    } catch (error) {
      console.warn(
        `Failed to cache rendez-vous slots: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const slots = toSlots(freshHtml, url, now);
    if (slots.length === 0) {
      // No availability or a changed page layout: the two look the same, so tell Sentry.
      Sentry.captureMessage("No rendez-vous slot found on the RDV Service Public page", {
        level: "warning",
        extra: { url, htmlLength: freshHtml.length },
      });
    }
    return slots;
  }

  if (cacheEntry) {
    const staleSlots = toSlots(cacheEntry.value.toString("utf8"), url, now);
    if (staleSlots.length === 0 && freshHtml) {
      // The old copy has nothing left to offer: the partial fresh list is better.
      console.warn("Showing a partial rendez-vous slots list after a fetch failure.");
      return toSlots(freshHtml, url, now);
    }
    console.warn("Using stale rendez-vous slots cache after a fetch failure.");
    return staleSlots;
  }

  if (freshHtml) {
    // A later week failed to load: show what we have, without caching it as complete.
    console.warn("Showing a partial rendez-vous slots list after a fetch failure.");
    return toSlots(freshHtml, url, now);
  }

  return [];
}

/** Drops the cached slots so the next page load fetches fresh ones. */
export async function invalidateRendezVousSlots(): Promise<void> {
  const url = getRendezVousEnvUrl();
  if (!url) return;

  try {
    await cache.delete(`${SLOT_CACHE_KEY_PREFIX}:${url}`);
  } catch (error) {
    console.warn(
      `Failed to invalidate rendez-vous slots cache: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function findRendezVousSlot(value: string): Promise<ParsedRendezVousSlot | null> {
  const normalized = value.trim();
  if (!normalized) return null;

  const slots = await getRendezVousSlots();
  const found = slots.find((slot) => slot.value === normalized);
  if (found) return found;

  // Not in the cached pages: ask the booking page for the week of that day.
  const url = getRendezVousEnvUrl();
  const dayKey = getRendezVousSlotDisplay(normalized)?.dayKey;
  if (url && dayKey) {
    const weekUrl = new URL(url);
    weekUrl.searchParams.set("date", dayKey);
    const html = await fetchSlotsHtml(weekUrl.toString(), 5000);
    // A failed fetch says nothing about the slot: only a week that loads can say it is gone.
    if (!html) throw serviceError("Could not check the week of the requested rendez-vous slot.");
    const fresh = toSlots(html, weekUrl.toString(), new Date()).find(
      (slot) => slot.value === normalized,
    );
    if (fresh) return fresh;
  }

  await invalidateRendezVousSlots();
  return null;
}

async function request(
  jar: CookieJar,
  url: URL,
  init: { method: "GET" | "POST"; body?: URLSearchParams; headers?: Record<string, string> },
): Promise<HttpResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "fr-FR,fr;q=0.9",
      ...init.headers,
    };
    if (init.body) headers["Content-Type"] = "application/x-www-form-urlencoded";
    const cookieHeader = jar.toHeader();
    if (cookieHeader) headers.Cookie = cookieHeader;

    const response = await fetch(url.toString(), {
      method: init.method,
      headers,
      body: init.body ? init.body.toString() : undefined,
      redirect: "manual",
      signal: controller.signal,
    });

    jar.update(response.headers);

    const locationHeader = response.headers.get("location");
    // A redirect is read from its status and Location: its body is not needed, and a
    // failure to read it must not discard an outcome that already happened (a booking).
    const isRedirect = response.status >= 300 && response.status < 400 && Boolean(locationHeader);
    let text = "";
    if (isRedirect) {
      await response.body?.cancel().catch(() => undefined);
    } else {
      text = await response.text();
    }
    let location: URL | null = null;
    if (locationHeader) {
      try {
        location = new URL(locationHeader, url);
      } catch {
        location = null;
      }
    }

    return { status: response.status, url, location, text };
  } catch (error) {
    console.error(
      `RDV Service Public request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new RendezVousError(
      "service",
      "Le service de prise de rendez-vous est momentanément indisponible. Veuillez réessayer plus tard.",
    );
  } finally {
    clearTimeout(timeout);
  }
}

function assertSameOrigin(base: URL, target: URL): void {
  if (target.origin !== base.origin) {
    console.error("Unexpected RDV Service Public redirect origin.");
    throw new RendezVousError(
      "service",
      "Réponse inattendue du service de prise de rendez-vous. Veuillez réessayer plus tard.",
    );
  }
}

async function followGetRedirects(jar: CookieJar, base: URL, startUrl: URL): Promise<HttpResult> {
  let currentUrl = startUrl;

  for (let redirects = 0; redirects < MAX_REDIRECTS; redirects++) {
    const result = await request(jar, currentUrl, { method: "GET" });
    if (result.status >= 300 && result.status < 400 && result.location) {
      assertSameOrigin(base, result.location);
      currentUrl = result.location;
      continue;
    }
    return result;
  }

  console.error("Too many redirects from RDV Service Public.");
  throw new RendezVousError(
    "service",
    "Réponse inattendue du service de prise de rendez-vous. Veuillez réessayer plus tard.",
  );
}

function extractCsrfToken(html: string): string | null {
  const metaRegex = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;

  while ((match = metaRegex.exec(html)) !== null) {
    const attributes = parseHtmlAttributes(match[0]);
    if (attributes.name === "csrf-token" && attributes.content) {
      return attributes.content;
    }
  }

  const inputRegex = /<input\b[^>]*>/gi;
  while ((match = inputRegex.exec(html)) !== null) {
    const attributes = parseHtmlAttributes(match[0]);
    if (attributes.name === "authenticity_token" && attributes.value) {
      return attributes.value;
    }
  }

  return null;
}

function findForms(
  html: string,
  base: URL,
  actionIncludes: string,
): Array<{ actionUrl: URL; innerHtml: string }> {
  const formRegex = /<form\b[^>]*>[\s\S]*?<\/form>/gi;
  const forms: Array<{ actionUrl: URL; innerHtml: string }> = [];
  let match: RegExpExecArray | null;

  while ((match = formRegex.exec(html)) !== null) {
    const openingTag = match[0].match(/^<form\b[^>]*>/i)?.[0];
    if (!openingTag) continue;

    const attributes = parseHtmlAttributes(openingTag);
    if (!attributes.action || !attributes.action.includes(actionIncludes)) continue;

    let actionUrl: URL;
    try {
      actionUrl = new URL(attributes.action, base);
    } catch {
      continue;
    }
    if (actionUrl.origin !== base.origin) continue;

    const innerHtml = match[0].replace(/^<form\b[^>]*>/i, "").replace(/<\/form>$/i, "");
    forms.push({ actionUrl, innerHtml });
  }

  return forms;
}

function findForm(
  html: string,
  base: URL,
  actionIncludes: string,
): { actionUrl: URL; innerHtml: string } | null {
  return findForms(html, base, actionIncludes)[0] ?? null;
}

function extractHiddenInputs(formHtml: string): Array<[string, string]> {
  const inputs: Array<[string, string]> = [];
  const inputRegex = /<input\b[^>]*>/gi;
  let match: RegExpExecArray | null;

  while ((match = inputRegex.exec(formHtml)) !== null) {
    const attributes = parseHtmlAttributes(match[0]);
    if (!attributes.name) continue;
    if ((attributes.type ?? "").toLowerCase() !== "hidden") continue;
    inputs.push([attributes.name, attributes.value ?? ""]);
  }

  return inputs;
}

function bookingCacheKey(token: string): string {
  return `${BOOKING_CACHE_KEY_PREFIX}${token}`;
}

async function slotUnavailableError(): Promise<RendezVousError> {
  await invalidateRendezVousSlots();
  return new RendezVousError(
    "unavailable",
    "Ce créneau n'est plus disponible. Veuillez en sélectionner un autre.",
  );
}

function serviceError(logMessage: string): RendezVousError {
  console.error(logMessage);
  return new RendezVousError(
    "service",
    "Le service de prise de rendez-vous est momentanément indisponible. Veuillez réessayer plus tard.",
  );
}

export async function startRendezVousBooking(
  input: StartRendezVousBookingInput,
): Promise<StartRendezVousBookingResult> {
  const envUrl = getRendezVousEnvUrl();
  if (!envUrl) {
    throw new RendezVousError(
      "unavailable",
      "La prise de rendez-vous en ligne n'est pas disponible pour le moment.",
    );
  }

  const base = new URL(envUrl);
  const wizardUrl = new URL(input.slot.wizardPath, base);
  if (wizardUrl.origin !== base.origin) {
    console.error("Unexpected rendez-vous wizard URL origin.");
    throw serviceError("Unexpected rendez-vous wizard URL origin.");
  }

  // Fire and forget: the purge never delays or fails a booking.
  cache.deleteExpired(BOOKING_CACHE_KEY_PREFIX, BOOKING_CACHE_TTL_SECONDS).catch((error) => {
    console.warn(
      `Failed to purge expired rendez-vous bookings: ${error instanceof Error ? error.message : String(error)}`,
    );
  });

  const jar = new CookieJar();
  const signInPage = await followGetRedirects(jar, base, wizardUrl);
  if (signInPage.url.pathname.endsWith("/prendre_rdv")) {
    throw await slotUnavailableError();
  }
  if (signInPage.status !== 200) {
    throw serviceError(`Unexpected sign-in page status ${signInPage.status}.`);
  }

  const csrfToken = extractCsrfToken(signInPage.text);
  if (!csrfToken) {
    throw serviceError("No CSRF token found on RDV Service Public sign-in page.");
  }

  const loginCodeBody = new URLSearchParams({
    authenticity_token: csrfToken,
    behaviour: "upsert_user",
    "login_code_request_form[first_name]": input.firstName,
    "login_code_request_form[last_name]": input.lastName,
    "login_code_request_form[email]": input.email,
  });

  const loginCodeResponse = await request(jar, new URL("/users/login_codes", base), {
    method: "POST",
    body: loginCodeBody,
    headers: { Origin: base.origin, Referer: signInPage.url.toString() },
  });

  if (loginCodeResponse.status >= 300 && loginCodeResponse.status < 400) {
    if (
      !loginCodeResponse.location ||
      loginCodeResponse.location.origin !== base.origin ||
      !loginCodeResponse.location.pathname.includes("/users/sessions_by_code")
    ) {
      throw serviceError(
        `Unexpected login code redirect: ${loginCodeResponse.location?.toString() ?? "none"}`,
      );
    }
  } else if (loginCodeResponse.status === 200) {
    if (!/Un code a été envoyé/i.test(loginCodeResponse.text)) {
      throw serviceError("Unexpected login code response body.");
    }
  } else {
    throw serviceError(`Unexpected login code response status ${loginCodeResponse.status}.`);
  }

  const token = randomBytes(32).toString("hex");
  const state: RendezVousBookingState = {
    cookies: jar.serialize(),
    wizardUrl: wizardUrl.toString(),
    email: input.email,
    firstName: input.firstName,
    lastName: input.lastName,
    phone: input.phone?.trim() || undefined,
    slotValue: input.slot.value,
    slotLabel: input.slot.label,
  };

  try {
    await cache.set(bookingCacheKey(token), Buffer.from(JSON.stringify(state), "utf8"));
  } catch (error) {
    console.error(
      `Failed to cache rendez-vous booking state: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new RendezVousError(
      "service",
      "Impossible de confirmer le rendez-vous. Veuillez réessayer plus tard ou nous contacter.",
    );
  }

  return { token, slotLabel: input.slot.label };
}

export async function confirmRendezVousBooking(
  input: ConfirmRendezVousBookingInput,
): Promise<ConfirmRendezVousBookingResult> {
  const progress: ConfirmProgress = {};
  try {
    return await runBookingConfirmation(input, progress);
  } catch (error) {
    // The code is spent once accepted: a later failure cannot be retried by the
    // visitor, so it becomes a task for the team (unless the slot is simply gone).
    const slotGone = error instanceof RendezVousError && error.code === "unavailable";
    if (progress.booking && !slotGone) {
      console.error("Booking failed after the login code was accepted:", error);
      throw new RendezVousError("manual", MANUAL_BOOKING_MESSAGE, progress.booking);
    }
    throw error;
  }
}

const MANUAL_BOOKING_MESSAGE =
  "Nous n'avons pas pu finaliser la réservation automatiquement. Votre demande est bien enregistrée et notre équipe vous recontactera par email.";

interface ConfirmProgress {
  /** Set once the login code is accepted. */
  booking?: { email: string; slotLabel: string };
}

async function runBookingConfirmation(
  input: ConfirmRendezVousBookingInput,
  progress: ConfirmProgress,
): Promise<ConfirmRendezVousBookingResult> {
  const token = input.token.trim();
  const code = input.code.trim();
  const cacheKey = bookingCacheKey(token);
  const cacheEntry = await cache.get(cacheKey);

  if (!cacheEntry || isExpired(cacheEntry, BOOKING_CACHE_TTL_SECONDS)) {
    if (cacheEntry) {
      try {
        await cache.delete(cacheKey);
      } catch (error) {
        console.warn(
          `Failed to delete expired rendez-vous booking state: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    throw new RendezVousError(
      "expired",
      "Votre demande de rendez-vous a expiré. Veuillez sélectionner à nouveau un créneau.",
    );
  }

  let state: RendezVousBookingState;
  try {
    state = JSON.parse(cacheEntry.value.toString("utf8")) as RendezVousBookingState;
  } catch (error) {
    console.error(
      `Failed to parse rendez-vous booking state: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new RendezVousError(
      "expired",
      "Votre demande de rendez-vous a expiré. Veuillez sélectionner à nouveau un créneau.",
    );
  }

  const wizardUrl = new URL(state.wizardUrl);

  // A pending confirmation does not outlive the operator removing or replacing the setting.
  const currentUrl = getRendezVousEnvUrl();
  if (!currentUrl || new URL(currentUrl).origin !== wizardUrl.origin) {
    throw new RendezVousError(
      "expired",
      "Votre demande de rendez-vous a expiré. Veuillez sélectionner à nouveau un créneau.",
    );
  }

  const base = new URL(wizardUrl.origin);
  const jar = new CookieJar(state.cookies);
  const email = state.email;

  const codePageUrl = new URL("/users/sessions_by_code/new", base);
  codePageUrl.searchParams.set("email", email);

  const codePage = await request(jar, codePageUrl, { method: "GET" });
  if (codePage.status >= 300 && codePage.status < 400 && codePage.location) {
    if (codePage.location.pathname.includes("/prendre_rdv")) {
      throw await slotUnavailableError();
    }
    throw serviceError(`Unexpected code page redirect: ${codePage.location.toString()}`);
  }
  if (codePage.status !== 200) {
    throw serviceError(`Unexpected code page status ${codePage.status}.`);
  }

  const codePageCsrf = extractCsrfToken(codePage.text);
  if (!codePageCsrf) {
    throw serviceError("No CSRF token found on RDV Service Public code page.");
  }

  const codeBody = new URLSearchParams({
    authenticity_token: codePageCsrf,
    "login_code[email]": email,
    "login_code[code]": code,
  });

  const codeResponse = await request(jar, new URL("/users/sessions_by_code", base), {
    method: "POST",
    body: codeBody,
    headers: { Origin: base.origin, Referer: codePageUrl.toString() },
  });

  if (codeResponse.status === 200) {
    throw new RendezVousError(
      "invalid_code",
      "Le code saisi est invalide ou a expiré. Vérifiez le code reçu par email.",
    );
  }
  if (!(codeResponse.status >= 300 && codeResponse.status < 400) || !codeResponse.location) {
    throw serviceError(`Unexpected code validation status ${codeResponse.status}.`);
  }
  assertSameOrigin(base, codeResponse.location);

  if (codeResponse.location.pathname.endsWith("/users/sessions_by_code/new")) {
    throw new RendezVousError(
      "invalid_code",
      "Le code saisi est invalide ou a expiré. Vérifiez le code reçu par email.",
    );
  }

  progress.booking = { email, slotLabel: state.slotLabel };

  if (codeResponse.location.pathname.includes("/users/sessions_by_code/liste_fiches_usagers")) {
    const listPage = await request(jar, codeResponse.location, { method: "GET" });
    if (listPage.status !== 200) {
      throw serviceError(`Unexpected fiches list page status ${listPage.status}.`);
    }

    const listCsrf = extractCsrfToken(listPage.text);
    const selectionForms = findForms(
      listPage.text,
      base,
      "/users/sessions_by_code/choix_fiche_usager",
    );
    const [selectionForm] = selectionForms;
    if (!listCsrf || !selectionForm) {
      throw serviceError("Missing fiche selection form or CSRF token.");
    }
    // The code proves access to the mailbox, not which profile the visitor means: do not guess.
    if (selectionForms.length > 1) {
      throw serviceError("Several fiches usagers for this email: not choosing one automatically.");
    }

    const userId = extractHiddenInputs(selectionForm.innerHtml).find(
      ([name]) => name === "user_id",
    )?.[1];
    if (!userId) {
      throw serviceError("Missing user_id in fiche selection form.");
    }

    const selectionResponse = await request(jar, selectionForm.actionUrl, {
      method: "POST",
      body: new URLSearchParams({ authenticity_token: listCsrf, user_id: userId }),
      headers: { Origin: base.origin, Referer: codeResponse.location.toString() },
    });
    if (
      !(selectionResponse.status >= 300 && selectionResponse.status < 400) ||
      !selectionResponse.location
    ) {
      throw serviceError(`Unexpected fiche selection status ${selectionResponse.status}.`);
    }
    assertSameOrigin(base, selectionResponse.location);
  }

  const wizardPage = await request(jar, wizardUrl, { method: "GET" });
  if (wizardPage.status >= 300 && wizardPage.status < 400 && wizardPage.location) {
    if (wizardPage.location.pathname.includes("/prendre_rdv")) {
      throw await slotUnavailableError();
    }
    throw serviceError(`Unexpected wizard page redirect: ${wizardPage.location.toString()}`);
  }
  if (wizardPage.status !== 200) {
    throw serviceError(`Unexpected wizard page status ${wizardPage.status}.`);
  }

  const wizardCsrf = extractCsrfToken(wizardPage.text);
  const bookingForm = findForm(wizardPage.text, base, "/users/rdv_wizard_step");
  if (!wizardCsrf || !bookingForm) {
    throw serviceError("Missing rendez-vous booking form or CSRF token.");
  }

  const bookingBody = new URLSearchParams();
  for (const [name, value] of extractHiddenInputs(bookingForm.innerHtml)) {
    if (name === "authenticity_token" || name === "selected_users[]") continue;
    bookingBody.append(name, value);
  }
  bookingBody.set("authenticity_token", wizardCsrf);
  bookingBody.set("selected_users[]", "current_user");
  bookingBody.set("user[first_name]", state.firstName);
  bookingBody.set("user[last_name]", state.lastName);
  if (state.phone) {
    bookingBody.set("user[phone_number]", state.phone);
  }
  bookingBody.set("user[notify_by_sms]", "0");
  bookingBody.set("user[notify_by_email]", "1");

  const bookingResponse = await request(jar, bookingForm.actionUrl, {
    method: "POST",
    body: bookingBody,
    headers: { Origin: base.origin, Referer: wizardUrl.toString() },
  });

  if (
    !(bookingResponse.status >= 300 && bookingResponse.status < 400) ||
    !bookingResponse.location
  ) {
    throw serviceError(`Unexpected booking creation status ${bookingResponse.status}.`);
  }
  assertSameOrigin(base, bookingResponse.location);

  if (bookingResponse.location.pathname.includes("/prendre_rdv")) {
    throw await slotUnavailableError();
  }
  if (!bookingResponse.location.pathname.startsWith("/users/rdvs/")) {
    throw serviceError(
      `Unexpected booking confirmation redirect: ${bookingResponse.location.pathname}`,
    );
  }

  try {
    await cache.delete(cacheKey);
  } catch (error) {
    console.warn(
      `Failed to delete rendez-vous booking state: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await invalidateRendezVousSlots();

  return { slotLabel: state.slotLabel };
}
