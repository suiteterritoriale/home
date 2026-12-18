// Usage: node --import tsx scripts/refresh-cache.ts <rdv|webinaires>
// Refetches the upstream source and rewrites its Postgres cache entry.
import { pool } from "../src/lib/db";
import { getRendezVousSlots } from "../src/lib/rdvsp/server";
import { getUpcomingWebinaires } from "../src/lib/webinaires/server";

const TARGETS: Record<string, () => Promise<number>> = {
  rdv: async () => (await getRendezVousSlots(true)).length,
  webinaires: async () => (await getUpcomingWebinaires(true)).length,
};

async function main() {
  const name = process.argv[2];
  const refresh = TARGETS[name];
  if (!refresh) {
    console.error(`Usage: refresh-cache.ts <${Object.keys(TARGETS).join("|")}>`);
    return 2;
  }
  try {
    console.log(`Refreshed ${name}: ${await refresh()} item(s).`);
    return 0;
  } catch (error) {
    console.error(`Failed to refresh ${name}:`, error);
    return 1;
  } finally {
    await pool.end();
  }
}

main().then((code) => process.exit(code));
