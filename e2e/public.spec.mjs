// The pages a visitor can reach, for accessibility.
import {expect, test} from "@playwright/test";
import {auditor} from "./lib/axe.mjs";
import {runBudget} from "./lib/budget.mjs";
import {baseUrl} from "./lib/target.mjs";

test.use({serviceWorkers: "block"});

test("signed-out pages are accessible", async ({page}) => {
  const origin = baseUrl(process.env);
  const {audit, report} = auditor();
  await page.context().route(`${origin}/**`, (route) => route.continue({headers: {...route.request().headers(), "x-activity-skip": "1"}}));
  const requests = await runBudget.meter(page.context(), origin);
  for (const path of ["/", "/privacy", "/offline", "/no-such-page"]) {
    await page.goto(`${origin}${path}`, {waitUntil: "networkidle"});
    await audit(page, path);
  }
  requests.report();
  expect(report(), "accessibility findings").toEqual([]);
});
