// Every request to the target costs the deploy's platform quota, static files
// included, so a run counts its own and stops past a ceiling.

const LIMIT = Number(process.env.E2E_REQUEST_BUDGET || 2000);

// Routing a context turns the browser's HTTP cache off, which would refetch
// every stylesheet and module on every page load. Static URLs name their build,
// so one copy serves the whole run.
const assets = new Map();

export async function cacheStatic(context, origin) {
  await context.route(`${origin}/static/**`, async (route) => {
    const url = route.request().url();
    try {
      if (!assets.has(url)) {
        const response = await route.fetch({headers: {...route.request().headers(), "x-activity-skip": "1"}});
        if (response.status() !== 200) return await route.fulfill({response});
        assets.set(url, {status: 200, headers: response.headers(), body: await response.body()});
      }
      await route.fulfill(assets.get(url));
    } catch (error) {
      // The context closed under the request. Thrown from a route handler it
      // would take the worker down, and the account's cleanup with it.
      if (!/closed|budget/i.test(error.message)) throw error;
    }
  });
}

export function meter(context, origin) {
  const counts = {total: 0, static: 0, app: 0};
  const paths = new Map();
  const asked = new Set();
  context.on("request", (request) => {
    const {origin: to, pathname} = new URL(request.url());
    if (to !== origin) return;
    if (pathname.startsWith("/static/")) {
      if (assets.has(request.url()) || asked.has(request.url())) return;
      asked.add(request.url());
    }
    counts.total++;
    counts[pathname.startsWith("/static/") ? "static" : "app"]++;
    const kind = pathname.replace(/\/static\/.*/, "/static").replace(/\/(deck|question|session)\/[^/]+/, "/$1/<x>");
    paths.set(kind, (paths.get(kind) ?? 0) + 1);
    // Closing the context fails whatever step is running, which ends the run.
    if (counts.total === LIMIT + 1) context.close({reason: `request budget of ${LIMIT} spent`}).catch(() => {});
  });
  return {
    report() {
      console.log(`requests: ${counts.total} (static ${counts.static}, app ${counts.app})`);
      if (process.env.E2E_REQUEST_PATHS) console.log([...paths].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([p, n]) => `${n} ${p}`).join("\n"));
    },
  };
}
