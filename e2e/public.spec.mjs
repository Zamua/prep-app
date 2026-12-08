// The pages a visitor can reach, for accessibility.
import {expect, test} from "@playwright/test";
import {auditor} from "./lib/axe.mjs";
import {baseUrl} from "./lib/target.mjs";

test("signed-out pages are accessible", async ({page}) => {
  const origin = baseUrl(process.env);
  const {audit, report} = auditor();
  await page.context().route(`${origin}/**`, (route) => route.continue({headers: {...route.request().headers(), "x-activity-skip": "1"}}));
  for (const path of ["/", "/privacy", "/offline", "/no-such-page"]) {
    await page.goto(`${origin}${path}`, {waitUntil: "networkidle"});
    await audit(page, path);
  }
  expect(report(), "accessibility findings").toEqual([]);
});
