// Every request to the target costs the deploy's platform quota, static files
// included, so a run counts what it sends there and stops past a ceiling.
//
// Routing a context turns the browser's HTTP cache off, which would refetch
// every stylesheet and module on every page load. Static URLs name their build,
// so one copy serves the whole run. A service worker's requests are neither
// routed nor counted: contexts here block service workers.

/** A healthy run makes about 290. */
const DEFAULT_LIMIT = 450;

export function createBudget(limit = Number(process.env.E2E_REQUEST_BUDGET || DEFAULT_LIMIT)) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("E2E_REQUEST_BUDGET must be a positive whole number");
  const assets = new Map();
  let spent = 0;

  return {
    /** Counts and caps what `context` sends to `origin`. */
    async meter(context, origin) {
      const counts = {static: 0, app: 0};
      const paths = new Map();
      const count = (url) => {
        const {pathname} = new URL(url);
        counts[pathname.startsWith("/static/") ? "static" : "app"]++;
        const path = pathname.replace(/\/static\/.*/, "/static").replace(/\/(deck|question|session)\/[^/]+/, "/$1/<x>");
        paths.set(path, (paths.get(path) ?? 0) + 1);
        return ++spent <= limit;
      };
      // Closing the context fails whatever step is running. A navigation in
      // flight only reports an abort, so the reason is printed as well.
      const stop = () => {
        const reason = `request budget of ${limit} spent (E2E_REQUEST_BUDGET)`;
        console.log(`${reason}: ending the run`);
        return context.close({reason}).catch(() => {});
      };

      // A redirect's next hop is never routed, so it is counted as it leaves.
      context.on("request", (request) => {
        if (request.redirectedFrom() && request.url().startsWith(`${origin}/`) && !count(request.url())) stop();
      });
      await context.route(`${origin}/**`, async (route) => {
        const url = route.request().url();
        const isStatic = url.startsWith(`${origin}/static/`);
        try {
          if (isStatic && assets.has(url)) return await route.fulfill(assets.get(url));
          if (!count(url)) return await stop();
          // Earlier routes of the context still apply.
          if (!isStatic) return await route.fallback();
          const response = await route.fetch({headers: {...route.request().headers(), "x-activity-skip": "1"}});
          if (response.status() !== 200) return await route.fulfill({response});
          assets.set(url, {status: 200, headers: response.headers(), body: await response.body()});
          await route.fulfill(assets.get(url));
        } catch (error) {
          // The context closed under the request. Thrown from a route handler it
          // would take the worker down, and the account's cleanup with it.
          if (!/closed|ended|budget/i.test(error.message)) throw error;
        }
      });

      return {
        report() {
          console.log(`requests: ${counts.static + counts.app} (static ${counts.static}, app ${counts.app})`);
          if (process.env.E2E_REQUEST_PATHS) console.log([...paths].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([p, n]) => `${n} ${p}`).join("\n"));
        },
      };
    },
  };
}

/** The ceiling the specs of one run share. */
export const runBudget = createBudget();
