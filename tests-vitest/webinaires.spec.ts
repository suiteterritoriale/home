import {
  dedupeSessions,
  findWebinaireBySelection,
  formatWebinaireSlot,
  parseIcsEvents,
  selectUpcomingWebinaires,
} from "@/lib/webinaires";
import { expect, test } from "vitest";

const ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VTIMEZONE",
  "TZID:Europe/Paris",
  "BEGIN:DAYLIGHT",
  "TZOFFSETFROM:+0100",
  "TZOFFSETTO:+0200",
  "TZNAME:CEST",
  "DTSTART:19700329T020000",
  "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3",
  "END:DAYLIGHT",
  "BEGIN:STANDARD",
  "TZOFFSETFROM:+0200",
  "TZOFFSETTO:+0100",
  "TZNAME:CET",
  "DTSTART:19701025T030000",
  "RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10",
  "END:STANDARD",
  "END:VTIMEZONE",
  "BEGIN:VEVENT",
  "UID:past",
  "DTSTART;VALUE=DATE-TIME;TZID=Europe/Paris:20261013T150000",
  "DTEND;VALUE=DATE-TIME;TZID=Europe/Paris:20261013T160000",
  "SUMMARY:Webinaire d'embarquement",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:future-1",
  "DTSTART;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T100000",
  "DTEND;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T110000",
  "SUMMARY:Webinaire embarquement La Suite territoriale",
  "SEQUENCE:2",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:future-1",
  "DTSTART;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T100000",
  "DTEND;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T110000",
  "SUMMARY:Webinaire embarquement La Suite territoriale",
  "SEQUENCE:1",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:future-1-copy",
  "DTSTART;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T100000",
  "DTEND;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T110000",
  "SUMMARY:Webinaire embarquement La Suite territoriale",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:future-2",
  "DTSTART;VALUE=DATE-TIME;TZID=Europe/Paris:20270202T103000",
  "DTEND;VALUE=DATE-TIME;TZID=Europe/Paris:20270202T113000",
  "SUMMARY:Webinaire embarquement La Suite territoriale",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:future-utc",
  "DTSTART:20270302T090000Z",
  "DTEND:20270302T100000Z",
  "SUMMARY:Webinaire embarquement La Suite territoriale",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

test("parses and sorts upcoming webinaires, keeping every UID", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const upcoming = selectUpcomingWebinaires(parseIcsEvents([ICS]), now, 10);

  expect(upcoming.map((webinaire) => webinaire.uid).sort()).toEqual([
    "future-1",
    "future-1-copy",
    "future-2",
    "future-utc",
  ]);
  expect(upcoming.map(formatWebinaireSlot).map((slot) => slot.label)).toEqual([
    "05/01/2027 à 10h",
    "05/01/2027 à 10h",
    "02/02/2027 à 10h30",
    "02/03/2027 à 10h",
  ]);
});

test("lists a session once, with a UID that does not depend on the calendar's order", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const webinaires = parseIcsEvents([ICS]);

  for (const ordered of [webinaires, [...webinaires].reverse()]) {
    const slots = selectUpcomingWebinaires(dedupeSessions(ordered), now, 4).map(
      formatWebinaireSlot,
    );

    expect(slots).toEqual([
      { value: "future-1", label: "05/01/2027 à 10h" },
      { value: "future-2", label: "02/02/2027 à 10h30" },
      { value: "future-utc", label: "02/03/2027 à 10h" },
    ]);
  }
});

test("still finds the UID of a duplicate that is not listed", () => {
  const webinaires = parseIcsEvents([ICS]);

  expect(findWebinaireBySelection(webinaires, "future-1-copy")?.uid).toBe("future-1-copy");
});

test("finds a webinaire by uid only", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const upcoming = selectUpcomingWebinaires(parseIcsEvents([ICS]), now, 4);

  expect(findWebinaireBySelection(upcoming, "future-2")?.title).toBe(
    "Webinaire embarquement La Suite territoriale",
  );
  expect(findWebinaireBySelection(upcoming, "02/02/2027 à 10h30")).toBeNull();
  expect(findWebinaireBySelection(upcoming, "unknown")).toBeNull();
});

test("ignores cancelled webinaires", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:cancelled",
    "DTSTART:20270105T090000Z",
    "SUMMARY:Annulé",
    "STATUS:CANCELLED",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:ok",
    "DTSTART:20270106T090000Z",
    "SUMMARY:Maintenu",
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  expect(parseIcsEvents([ics]).map((webinaire) => webinaire.uid)).toEqual(["ok"]);
});

test("respects the limit", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  expect(selectUpcomingWebinaires(parseIcsEvents([ICS]), now, 2)).toHaveLength(2);
});

test("unfolds continuation lines", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "UID:folded",
    "DTSTART;VALUE=DATE-TIME;TZID=Europe/Paris:20270105T100000",
    "SUMMARY:Webinaire « Domaines » : dotez votre commune d’un nom de domain",
    " e conforme",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const [webinaire] = parseIcsEvents([ics]);
  expect(webinaire.title).toBe(
    "Webinaire « Domaines » : dotez votre commune d’un nom de domaine conforme",
  );
});
