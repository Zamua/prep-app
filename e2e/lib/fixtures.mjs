// A signed-in page on a disposable account, watched for the whole test.
import {test as base, expect} from "@playwright/test";
import {runBudget} from "./budget.mjs";
import {ClerkBackend} from "./clerk.mjs";
import {baseUrl, clerkFrontendHost, clerkSecret} from "./target.mjs";

export {expect};

const clock = () => new Date().toISOString().slice(11, 23);

/** How the session token a request carried stood, in seconds. Never the token. */
async function sessionAge(request) {
  const token = /(?:^|; )__session=([^;]+)/.exec((await request.headerValue("cookie")) ?? "")?.[1];
  if (!token) return "no __session sent";
  const {exp} = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  return `__session expires in ${Math.round(exp - Date.now() / 1000)}s`;
}

/** What must stay empty while the app is used: CSP violations, page errors,
 * the app refusing or failing a request, and being bounced to sign-in.
 * Entries carry no query string or header, so they are safe to print. */
async function watch(context, origin) {
  const problems = [];
  // When ClerkJS minted tokens and when the app refused, to line the two up.
  const timeline = [];
  const refused = async (what, request) => {
    problems.push(what);
    timeline.push(`${clock()} ${what}, ${await sessionAge(request).catch(() => "session unreadable")}`);
  };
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
      if (url.pathname.endsWith("/tokens")) timeline.push(`${clock()} token minted (${response.status()})`);
      // Not the app's to answer for: reported, never failed on.
      if (response.status() >= 400) console.log(`third party: ${what}`);
      return;
    }
    const location = response.headers().location ?? "";
    if (response.status() >= 400) refused(what, response.request());
    else if (/\/sign-in\b/.test(location)) refused(`signed out: ${what}`, response.request());
  });
  context.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text()) && ours(m.page()?.url() ?? "")) problems.push(`CSP console: ${m.text().slice(0, 200)}`);
  });
  context.on("weberror", (e) => problems.push(`page error: ${e.error().message}`));
  return {problems, timeline};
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
    const {problems, timeline} = await watch(context, origin);
    // Per origin, never `extraHTTPHeaders`: a custom header on Clerk's
    // requests would fail their CORS preflight.
    await context.route(`${origin}/**`, (route) => route.continue({headers: {...route.request().headers(), "x-activity-skip": "1"}}));
    // After the header route: the budget sees a request first and passes it on.
    const requests = await runBudget.meter(context, origin);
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
      if (testInfo.status !== testInfo.expectedStatus && problems.length) console.log([...problems, "timeline:", ...timeline].join("\n"));
      await context.close();
      requests.report();
    }
  },
});
