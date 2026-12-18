// This script ensures that API routes are compiled and won't cause
// an unexpected page refresh from the frontend.

const baseUrl = `http://localhost:${process.env.PORT || 3000}`;

const routes: { path: string; body: unknown }[] = [
  { path: "/api/communes/search", body: { q: "paris" } },
];

async function waitForServer(): Promise<void> {
  for (;;) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {
      // Server not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function warmRoutes() {
  console.log("⏳ Waiting for server to start...");
  await waitForServer();
  console.log("🔥 Warming up API routes...");

  await Promise.all(
    routes.map(async ({ path, body }) => {
      try {
        const res = await fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        console.log(`${res.ok ? "✓" : "✗"} Warmed up ${path} (${res.status})`);
      } catch (error) {
        console.error(`✗ Failed to warm up ${path}:`, error);
      }
    }),
  );
}

// Only run if called directly
if (require.main === module) {
  warmRoutes();
}
