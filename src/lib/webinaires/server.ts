import { cache, isExpired } from "@/lib/cache";
import { fetchUpcomingWebinaireIcs, isWebinaireCalDavConfigured } from "./caldav";
import {
  findWebinaireBySelection,
  formatWebinaireSlot,
  parseIcsEvents,
  selectUpcomingWebinaires,
  type Webinaire,
  type WebinaireSlot,
} from "./index";

const CACHE_KEY_PREFIX = "webinaires:caldav";
const CACHE_TTL_SECONDS = 3600;
const MAX_SLOTS = 4;

/**
 * What the cache keeps: the fields shown on the form only. The calendar data
 * itself is never stored, since it lists the guests' email addresses.
 */
interface StoredWebinaire {
  uid: string;
  title: string;
  start: string;
  end: string | null;
}

function cacheKey(): string {
  return `${CACHE_KEY_PREFIX}:${process.env.WEBINAIRES_CALDAV_URL?.trim() ?? ""}`;
}

function serialize(webinaires: Webinaire[]): Buffer {
  const stored: StoredWebinaire[] = webinaires.map((webinaire) => ({
    uid: webinaire.uid,
    title: webinaire.title,
    start: webinaire.start.toISOString(),
    end: webinaire.end?.toISOString() ?? null,
  }));
  return Buffer.from(JSON.stringify(stored), "utf8");
}

function deserialize(value: Buffer): Webinaire[] | null {
  try {
    const stored = JSON.parse(value.toString("utf8")) as StoredWebinaire[];
    return stored.map((webinaire) => ({
      uid: webinaire.uid,
      title: webinaire.title,
      start: new Date(webinaire.start),
      end: webinaire.end ? new Date(webinaire.end) : null,
    }));
  } catch (error) {
    console.error(
      `Failed to read cached webinaires: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

async function fetchWebinaires(now: Date, timeoutMs: number): Promise<Webinaire[] | null> {
  try {
    return parseIcsEvents(await fetchUpcomingWebinaireIcs(now, timeoutMs));
  } catch (error) {
    console.error(
      `Failed to fetch webinaires from the calendar: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/**
 * Upcoming webinaires from the CalDAV calendar, cached in Postgres. When the
 * calendar is unreachable, the last cached copy is reused instead of failing
 * the page.
 */
export async function getUpcomingWebinaires(
  forceRefresh: boolean = false,
  now: Date = new Date(),
  limit: number = MAX_SLOTS,
): Promise<Webinaire[]> {
  if (!isWebinaireCalDavConfigured()) return [];

  const key = cacheKey();
  const cacheEntry = forceRefresh ? null : await cache.get(key);
  const cached = cacheEntry ? deserialize(cacheEntry.value) : null;

  if (cacheEntry && cached && !isExpired(cacheEntry, CACHE_TTL_SECONDS)) {
    return selectUpcomingWebinaires(cached, now, limit);
  }

  const fresh = await fetchWebinaires(now, cacheEntry ? 5000 : 10000);

  if (fresh) {
    try {
      await cache.set(key, serialize(fresh));
    } catch (error) {
      console.warn(
        `Failed to cache webinaires: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return selectUpcomingWebinaires(fresh, now, limit);
  }

  if (cached) {
    console.warn("Using stale webinaires cache after a fetch failure.");
    return selectUpcomingWebinaires(cached, now, limit);
  }

  return [];
}

export async function getUpcomingWebinaireSlots(
  forceRefresh: boolean = false,
  now: Date = new Date(),
): Promise<WebinaireSlot[]> {
  const webinaires = await getUpcomingWebinaires(forceRefresh, now);
  return webinaires.map(formatWebinaireSlot);
}

export async function findUpcomingWebinaire(
  selection: string,
  now: Date = new Date(),
): Promise<Webinaire | null> {
  const cached = await getUpcomingWebinaires(false, now, Number.MAX_SAFE_INTEGER);
  const found = findWebinaireBySelection(cached, selection);
  if (found) return found;

  // Unknown in the cached list: refresh it so the reloaded page is up to date.
  const refreshed = await getUpcomingWebinaires(true, now, Number.MAX_SAFE_INTEGER);
  return findWebinaireBySelection(refreshed, selection);
}
