import { convertIcsCalendar, getEventEnd, type IcsEvent } from "ts-ics";

/**
 * Webinaires reader built on ts-ics. The feed publishes every session as its
 * own VEVENT, so recurrences are not expanded.
 */

export interface Webinaire {
  uid: string;
  title: string;
  start: Date;
  end: Date | null;
  timeZone: string;
}

export interface WebinaireSlot {
  value: string;
  label: string;
}

const DEFAULT_TIME_ZONE = "Europe/Paris";

function toWebinaire(event: IcsEvent): Webinaire | null {
  if (!event.uid || !event.start?.date) return null;

  return {
    uid: event.uid,
    title: event.summary.trim(),
    start: event.start.date,
    end: event.end?.date ?? (event.duration ? getEventEnd(event) : null),
    timeZone: event.start.local?.timezone ?? "UTC",
  };
}

function eventKey(webinaire: Webinaire): string {
  return `${webinaire.start.getTime()}|${webinaire.title.toLowerCase()}`;
}

export function parseIcsEvents(ics: string): Webinaire[] {
  const calendar = convertIcsCalendar(undefined, ics);
  const events = calendar.events ?? [];

  // Keep the latest revision of each UID.
  const byUid = new Map<string, IcsEvent>();
  for (const event of events) {
    if (!event.uid) continue;
    const existing = byUid.get(event.uid);
    if (!existing || (event.sequence ?? 0) >= (existing.sequence ?? 0)) {
      byUid.set(event.uid, event);
    }
  }

  // Then drop events that describe the same session under a different UID
  // (the feed carries a few duplicates).
  const seen = new Set<string>();
  const unique: Webinaire[] = [];
  for (const event of byUid.values()) {
    const webinaire = toWebinaire(event);
    if (!webinaire) continue;
    const key = eventKey(webinaire);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(webinaire);
  }

  return unique;
}

export function selectUpcomingWebinaires(
  webinaires: Webinaire[],
  now: Date = new Date(),
  limit: number = 4,
): Webinaire[] {
  return webinaires
    .filter((webinaire) => (webinaire.end ?? webinaire.start).getTime() >= now.getTime())
    .sort((a, b) => a.start.getTime() - b.start.getTime())
    .slice(0, limit);
}

export function formatWebinaireSlot(webinaire: Webinaire): WebinaireSlot {
  // Always display in Paris time, whatever timezone the feed stored the event in.
  const timeZone = DEFAULT_TIME_ZONE;

  const date = new Intl.DateTimeFormat("fr-FR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(webinaire.start);

  const timeParts = new Intl.DateTimeFormat("fr-FR", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(webinaire.start);

  const hour = timeParts.find((part) => part.type === "hour")?.value ?? "00";
  const minute = timeParts.find((part) => part.type === "minute")?.value ?? "00";
  const time = minute === "00" ? `${hour}h` : `${hour}h${minute}`;
  const label = `${date} à ${time}`;

  return { value: label, label };
}
