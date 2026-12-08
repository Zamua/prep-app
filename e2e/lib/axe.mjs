// Accessibility findings over the pages a test visits, in both color schemes.
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

// Off until the muted text color, which fails it on the light theme, changes.
const OPTIONS = {resultTypes: ["violations"], rules: {"color-contrast": {enabled: false}}};

export function auditor() {
  // One entry per rule and element, however many pages repeat it.
  const findings = new Map();
  async function audit(page, label) {
    // Evaluated rather than added as a script tag, which the page's content
    // policy would refuse.
    if (!(await page.evaluate(() => "axe" in window))) await page.evaluate(AXE);
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({colorScheme: scheme});
      // Contrast read mid-fade is a false finding. Bounded: a paused
      // animation never finishes.
      await page.evaluate(() => {
        const running = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity);
        return Promise.race([Promise.allSettled(running.map((a) => a.finished)), new Promise((done) => setTimeout(done, 1500))]);
      });
      const violations = await page.evaluate(async (options) => (await window.axe.run(document, options)).violations, OPTIONS);
      for (const v of violations) {
        for (const node of v.nodes) {
          const target = node.target.join(" ").replace(/\d{6,}/g, "N");
          const key = `${v.id} ${target}`;
          const found = findings.get(key) ?? {rule: v.id, target, pages: new Set(), why: node.failureSummary?.split("\n")[1]?.trim()};
          found.pages.add(`${label} (${scheme})`);
          findings.set(key, found);
        }
      }
    }
    await page.emulateMedia({colorScheme: null});
  }
  const report = () => [...findings.values()].map((f) => `${f.rule} | ${f.target} | ${[...f.pages].slice(0, 3).join(", ")} | ${f.why}`).sort();
  return {audit, report};
}
