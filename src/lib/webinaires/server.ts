import { cache, isExpired } from "@/lib/cache";
import { fetchUpcomingWebinaireIcs, isWebinaireCalDavConfigured } from "./caldav";
import {
  dedupeSessions,
  findWebinaireBySelection,
  formatWebinaireSlot,
  parseIcsEvents,
  selectUpcomingWebinaires,
  type Webinaire,
  type WebinaireSlot,
} from "./index";

const CACHE_KEY_PREFIX = "webinaires:caldav";
const CACHE_TTL_SECONDS = 90 * 60;
const MAX_SLOTS = 4;
const ALL = Number.MAX_SAFE_INTEGER;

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
 * The webinaires of the CalDAV calendar, cached in Postgres. When the calendar is
 * unreachable the last cached copy is used. Without one it throws: "unknown" must not
 * be mistaken for "no webinaire".
 */
async function loadWebinaires(forceRefresh: boolean, now: Date): Promise<Webinaire[]> {
  if (!isWebinaireCalDavConfigured()) return [];

  const key = cacheKey();
  const cacheEntry = forceRefresh ? null : await cache.get(key);
  const cached = cacheEntry ? deserialize(cacheEntry.value) : null;

  if (cacheEntry && cached && !isExpired(cacheEntry, CACHE_TTL_SECONDS)) {
    return cached;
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
    return fresh;
  }

  if (cached) {
    console.warn("Using stale webinaires cache after a fetch failure.");
    return cached;
  }

  throw new Error("The webinaires calendar is unavailable and nothing is cached.");
}

/** Drops the cached list so the next page load reads the calendar. */
export async function invalidateWebinaires(): Promise<void> {
  try {
    await cache.delete(cacheKey());
  } catch (error) {
    console.warn(
      `Failed to invalidate webinaires cache: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Every upcoming webinaire, for the page: an unavailable calendar gives an empty list. */
export async function getUpcomingWebinaires(
  forceRefresh: boolean = false,
  now: Date = new Date(),
): Promise<Webinaire[]> {
  try {
    return selectUpcomingWebinaires(await loadWebinaires(forceRefresh, now), now, ALL);
  } catch {
    return [];
  }
}

export async function getUpcomingWebinaireSlots(
  forceRefresh: boolean = false,
  now: Date = new Date(),
): Promise<WebinaireSlot[]> {
  const webinaires = await getUpcomingWebinaires(forceRefresh, now);
  return selectUpcomingWebinaires(dedupeSessions(webinaires), now, MAX_SLOTS).map(
    formatWebinaireSlot,
  );
}

/**
 * The upcoming webinaire for a submitted UID, or null when the calendar confirms it is not
 * there. Throws when the calendar cannot say, so that a signup is not refused for an outage.
 */
export async function findUpcomingWebinaire(
  selection: string,
  now: Date = new Date(),
): Promise<Webinaire | null> {
  const cached = selectUpcomingWebinaires(await loadWebinaires(false, now), now, ALL);
  const found = findWebinaireBySelection(cached, selection);
  if (found) return found;

  // Unknown in the cached list: refresh it so the reloaded page is up to date.
  const refreshed = selectUpcomingWebinaires(await loadWebinaires(true, now), now, ALL);
  return findWebinaireBySelection(refreshed, selection);
}
