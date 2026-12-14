import { cache, isExpired } from "@/lib/cache";
import {
  formatWebinaireSlot,
  parseIcsEvents,
  selectUpcomingWebinaires,
  type WebinaireSlot,
} from "./index";

const CACHE_KEY_PREFIX = "webinaires:ical";
const CACHE_TTL_SECONDS = 3600;
const MAX_SLOTS = 4;

function getIcalUrl(): string | null {
  const url = process.env.WEBINAIRES_ICAL_URL?.trim();
  return url ? url : null;
}

async function fetchIcs(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "text/calendar" },
      cache: "no-store",
    });

    if (!response.ok) {
      console.error(`Failed to fetch webinaires calendar (status ${response.status}).`);
      return null;
    }

    return await response.text();
  } catch (error) {
    console.error(
      `Failed to fetch webinaires calendar: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function toSlots(ics: string, now: Date): WebinaireSlot[] {
  try {
    const upcoming = selectUpcomingWebinaires(parseIcsEvents(ics), now, MAX_SLOTS);
    return upcoming.map(formatWebinaireSlot);
  } catch (error) {
    console.error(
      `Failed to parse webinaires calendar: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
}

/**
 * Upcoming webinaire slots, cached in Postgres like the CMS content. When the
 * feed is unreachable, the last cached copy is reused instead of failing the
 * page.
 */
export async function getUpcomingWebinaireSlots(
  forceRefresh: boolean = false,
  now: Date = new Date(),
): Promise<WebinaireSlot[]> {
  const url = getIcalUrl();
  if (!url) return [];

  const cacheKey = `${CACHE_KEY_PREFIX}:${url}`;
  const cacheEntry = forceRefresh ? null : await cache.get(cacheKey);

  if (cacheEntry && !isExpired(cacheEntry, CACHE_TTL_SECONDS)) {
    return toSlots(cacheEntry.value.toString("utf8"), now);
  }

  const freshIcs = await fetchIcs(url, cacheEntry ? 5000 : 10000);

  if (freshIcs) {
    try {
      await cache.set(cacheKey, Buffer.from(freshIcs, "utf8"));
    } catch (error) {
      console.warn(
        `Failed to cache webinaires calendar: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return toSlots(freshIcs, now);
  }

  if (cacheEntry) {
    console.warn("Using stale webinaires calendar cache after a fetch failure.");
    return toSlots(cacheEntry.value.toString("utf8"), now);
  }

  return [];
}
