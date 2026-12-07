// A signed-in page on a disposable account, watched for the whole test.
import {test as base, expect} from "@playwright/test";
import {ClerkBackend} from "./clerk.mjs";
import {baseUrl, clerkFrontendHost, clerkSecret} from "./target.mjs";

export {expect};

/** What must stay empty while the app is used: CSP violations, page errors,
 * the app refusing or failing a request, and being bounced to sign-in.
 * Entries carry no query string or header, so they are safe to print. */
async function watch(context, origin) {
  const problems = [];
  const where = (url) => {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  };
  // The app's own pages only: a provider's hosted page has its own policy.
  const ours = (url) => url.startsWith(`${origin}/`);
  await context.exposeBinding("__cspViolation", ({frame}, violation) => {
    if (ours(frame.url())) problems.push(`CSP ${where(frame.url())} ${violation}`);
  });
  await context.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => window.__cspViolation(`${e.violatedDirective} ${e.blockedURI}`));
  });
  context.on("response", (response) => {
    const url = new URL(response.url());
    const what = `HTTP ${response.status()} ${response.request().method()} ${where(response.url())}`;
    if (url.origin !== origin) {
      // Not the app's to answer for: reported, never failed on.
      if (response.status() >= 400) console.log(`third party: ${what}`);
      return;
    }
    const location = response.headers().location ?? "";
    if (response.status() >= 400) problems.push(what);
    else if (/\/sign-in\b/.test(location)) problems.push(`signed out: ${what}`);
  });
  context.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text()) && ours(m.page()?.url() ?? "")) problems.push(`CSP console: ${m.text().slice(0, 200)}`);
  });
  context.on("weberror", (e) => problems.push(`page error: ${e.error().message}`));
  return problems;
}

export const test = base.extend({
  // Deleted in `finally`, so a failed or timed-out test leaves no account.
  account: async ({}, use) => {
    const origin = baseUrl(process.env);
    const clerk = new ClerkBackend(clerkSecret(process.env));
    const frontendHost = await clerkFrontendHost(origin);
    await clerk.sweep();
    const user = await clerk.createUser();
    try {
      await use({origin, clerk, frontendHost, userId: user.id});
    } finally {
      await clerk.deleteUser(user.id);
    }
  },

  app: async ({browser, account}, use, testInfo) => {
    const {origin, clerk, frontendHost, userId} = account;
    // A service worker's requests bypass routing, so none is installed.
    const context = await browser.newContext({baseURL: origin, serviceWorkers: "block", acceptDownloads: true});
    const problems = await watch(context, origin);
    // Per origin, never `extraHTTPHeaders`: a custom header on Clerk's
    // requests would fail their CORS preflight.
    await context.route(`${origin}/**`, (route) => route.continue({headers: {...route.request().headers(), "x-activity-skip": "1"}}));
    const testingToken = await clerk.testingToken();
    await context.route(`https://${frontendHost}/v1/**`, (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("__clerk_testing_token", testingToken);
      return route.continue({url: url.toString()});
    });
    // The export button offers the share sheet first; a download is testable.
    await context.addInitScript(() => {
      navigator.canShare = () => false;
    });

    const page = await context.newPage();
    await page.goto("/");
    await page.waitForFunction(() => window.Clerk?.loaded);
    const status = await page.evaluate(async (ticket) => {
      const attempt = await window.Clerk.client.signIn.create({strategy: "ticket", ticket});
      if (attempt.status === "complete") await window.Clerk.setActive({session: attempt.createdSessionId});
      return attempt.status;
    }, await clerk.signInTicket(userId));
    expect(status, "sign-in").toBe("complete");

    try {
      await use({page, problems});
    } finally {
      // A failed step never reaches the test's own check of this list.
      if (testInfo.status !== testInfo.expectedStatus && problems.length) console.log(problems.join("\n"));
      await context.close();
    }
  },
});
