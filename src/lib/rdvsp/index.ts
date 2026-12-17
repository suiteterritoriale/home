import { decodeHtmlEntities } from "@/lib/html";

export interface RendezVousSlot {
  value: string;
  label: string;
}

export interface ParsedRendezVousSlot extends RendezVousSlot {
  startsAt: Date;
  wizardPath: string;
}

export interface ParseRendezVousSlotsOptions {
  baseUrl: string;
  now?: Date;
}

export const RENDEZ_VOUS_CALENDAR_DAYS = 6;

/** Value of the signup form choice meaning "none of the proposed slots". */
export const NO_SLOT_VALUE = "Aucun créneau ne me convient";

const DEFAULT_TIME_ZONE = "Europe/Paris";

export function parseHtmlAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const body = tag.replace(/^<\s*\/?\s*[^\s/>]+/, "").replace(/\/?\s*>$/, "");
  const attributeRegex = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null;

  while ((match = attributeRegex.exec(body)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attributes[name] = decodeHtmlEntities(value);
  }

  return attributes;
}

function parseStartsAt(startsAt: string): Date | null {
  const match = startsAt
    .trim()
    .match(
      /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\s*([+-])(\d{2}):?(\d{2})?)?$/,
    );
  if (!match) return null;

  const [, year, month, day, hour, minute, second = "00", tzSign, tzHour, tzMinute = "00"] = match;
  const timezone = tzSign ? `${tzSign}${tzHour}:${tzMinute}` : "Z";
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${timezone}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatSlotTimeLabel(date: Date): string {
  const timeParts = new Intl.DateTimeFormat("fr-FR", {
    timeZone: DEFAULT_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const hour = timeParts.find((part) => part.type === "hour")?.value ?? "00";
  const minute = timeParts.find((part) => part.type === "minute")?.value ?? "00";
  return minute === "00" ? `${hour}h` : `${hour}h${minute}`;
}

function formatSlotLabel(date: Date): string {
  const datePart = new Intl.DateTimeFormat("fr-FR", {
    timeZone: DEFAULT_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);

  return `${datePart} à ${formatSlotTimeLabel(date)}`;
}

export interface RendezVousSlotDisplay {
  dayKey: string;
  dayLabel: string;
  timeLabel: string;
}

export function getRendezVousSlotDisplay(value: string): RendezVousSlotDisplay | null {
  const date = parseStartsAt(value);
  if (!date) return null;

  const dateParts = new Intl.DateTimeFormat("fr-FR", {
    timeZone: DEFAULT_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date);
  const year = dateParts.find((part) => part.type === "year")?.value;
  const month = dateParts.find((part) => part.type === "month")?.value;
  const day = dateParts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) return null;

  const dayParts = new Intl.DateTimeFormat("fr-FR", {
    timeZone: DEFAULT_TIME_ZONE,
    weekday: "short",
    day: "numeric",
    month: "short",
  }).formatToParts(date);
  const weekday = dayParts.find((part) => part.type === "weekday")?.value ?? "";
  const dayOfMonth = dayParts.find((part) => part.type === "day")?.value ?? day;
  const monthShort = dayParts.find((part) => part.type === "month")?.value ?? "";
  const capitalizedWeekday = weekday ? weekday[0].toUpperCase() + weekday.slice(1) : "";

  return {
    dayKey: `${year}-${month}-${day}`,
    dayLabel: `${capitalizedWeekday} ${dayOfMonth} ${monthShort}`.trim(),
    timeLabel: formatSlotTimeLabel(date),
  };
}

export interface RendezVousCalendarSlot extends RendezVousSlot {
  timeLabel: string;
}

export interface RendezVousCalendarDay {
  key: string;
  label: string;
  slots: RendezVousCalendarSlot[];
}

export function groupRendezVousSlotsByDay(
  slots: RendezVousSlot[],
  maxDays: number = RENDEZ_VOUS_CALENDAR_DAYS,
): RendezVousCalendarDay[] {
  const days: RendezVousCalendarDay[] = [];
  const daysByKey = new Map<string, RendezVousCalendarDay>();

  for (const slot of slots) {
    const display = getRendezVousSlotDisplay(slot.value);
    if (!display) continue;

    let day = daysByKey.get(display.dayKey);
    if (!day) {
      if (days.length >= maxDays) continue;
      day = { key: display.dayKey, label: display.dayLabel, slots: [] };
      daysByKey.set(display.dayKey, day);
      days.push(day);
    }
    day.slots.push({ ...slot, timeLabel: display.timeLabel });
  }

  return days;
}

// Rendez-vous individuel if (1.1 AND 1.2) OR (2.2 AND email not ending with .com).
export function hasRendezVousCriteria(
  rcpnt: string[] | null | undefined,
  emailOfficial: string | null | undefined,
): boolean {
  if (rcpnt?.includes("1.1") && rcpnt.includes("1.2")) return true;
  const isDotCom = (emailOfficial ?? "").trim().toLowerCase().endsWith(".com");
  return Boolean(rcpnt?.includes("2.2")) && !isDotCom;
}

export function parseRendezVousNextPagePath(html: string, baseUrl: string): string | null {
  const base = new URL(baseUrl);
  const anchorRegex = /<a\b[^>]*>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchorRegex.exec(html)) !== null) {
    const attributes = parseHtmlAttributes(match[0]);
    if ((attributes["aria-label"] ?? "").trim().toLowerCase() !== "semaine suivante") continue;
    if (!attributes.href) continue;

    let url: URL;
    try {
      url = new URL(attributes.href, base);
    } catch {
      continue;
    }
    if (url.origin !== base.origin) continue;
    if (!url.pathname.endsWith("/prendre_rdv")) continue;

    return `${url.pathname}${url.search}`;
  }

  return null;
}

export function parseRendezVousSlots(
  html: string,
  options: ParseRendezVousSlotsOptions,
): ParsedRendezVousSlot[] {
  const base = new URL(options.baseUrl);
  const now = options.now ?? new Date();
  const slotsByValue = new Map<string, ParsedRendezVousSlot>();
  const anchorRegex = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchorRegex.exec(html)) !== null) {
    const openingTag = match[0].match(/^<a\b[^>]*>/i)?.[0];
    if (!openingTag) continue;

    const attributes = parseHtmlAttributes(openingTag);
    if (!attributes.href) continue;

    let url: URL;
    try {
      url = new URL(attributes.href, base);
    } catch {
      continue;
    }

    if (url.origin !== base.origin) continue;
    if (!url.pathname.endsWith("/users/rdv_wizard_step/new")) continue;

    const startsAtValue = url.searchParams.get("starts_at")?.trim();
    if (!startsAtValue || slotsByValue.has(startsAtValue)) continue;

    const startsAt = parseStartsAt(startsAtValue);
    if (!startsAt || startsAt.getTime() < now.getTime()) continue;

    slotsByValue.set(startsAtValue, {
      value: startsAtValue,
      label: formatSlotLabel(startsAt),
      startsAt,
      wizardPath: `${url.pathname}${url.search}`,
    });
  }

  return [...slotsByValue.values()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}
