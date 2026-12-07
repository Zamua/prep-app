// The content policy admits script files only. Nothing the app renders may
// carry an inline script, an inline handler, or code htmx would have to eval.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STATIC, TEMPLATES, walk } from "../scripts/build.mjs";
import { redocShell, swaggerShell } from "../runtime/routes/openapi.js";
import { OAUTH2_REDIRECT_HTML } from "../runtime/routes/oauth2Redirect.js";

const documents: Array<[string, string]> = [
  ...walk(TEMPLATES)
    .filter((name: string) => name.endsWith(".html"))
    .map((name: string): [string, string] => [name, readFileSync(join(TEMPLATES, name), "utf8")]),
  ["/docs", swaggerShell(false)],
  ["/redoc", redocShell(false)],
  ["/docs/oauth2-redirect", OAUTH2_REDIRECT_HTML],
];

/** Markup only: template comments may talk about scripts. */
const markup = (source: string) => source.replace(/\{#[\s\S]*?#\}/g, "").replace(/<!--[\s\S]*?-->/g, "");

/** Opening script tags whose content the browser would run inline. A data
 * island is the one inline form allowed. */
function inlineScripts(html: string): string[] {
  return [...markup(html).matchAll(/<script\b((?:\{[{%][\s\S]*?[%}]\}|"[^"]*"|'[^']*'|[^>"'{])*)>/gi)]
    .filter(([, attrs]) => !/\ssrc=/.test(attrs!) && !/type="application\/json"/.test(attrs!))
    .map(([tag]) => tag);
}

const HANDLER = /<[a-z][^<>]*?\s(?:on[a-z]+|hx-on[-:a-z]*)\s*=|javascript:/i;

describe("no inline script", () => {
  it("catches what it is meant to", () => {
    expect(inlineScripts('<script>x()</script><script type="importmap">{}</script>')).toHaveLength(2);
    expect(inlineScripts('<script src="/a.js"></script><script type="application/json">{}</script>')).toEqual([]);
    expect('<form onsubmit="x()">').toMatch(HANDLER);
    expect('<form hx-on::after-request="x()">').toMatch(HANDLER);
  });

  it.each(documents)("%s", (_name, source) => {
    expect(inlineScripts(source)).toEqual([]);
    expect(markup(source)).not.toMatch(HANDLER);
  });

  // A classic script after the stylesheet holds the parser until the CSS is
  // in, which the cross-document view-transition opt-in depends on.
  it("the view-transition absorber follows the stylesheet it covers", () => {
    const covered = documents.filter(([, source]) => markup(source).includes("view-transition-absorber.js"));
    expect(covered.length).toBeGreaterThanOrEqual(2);
    for (const [name, source] of covered) {
      const html = markup(source);
      expect(html.indexOf("/index.css"), name).toBeGreaterThan(-1);
      expect(html.indexOf("view-transition-absorber.js"), name).toBeGreaterThan(html.indexOf("/index.css"));
    }
  });

  it("no static module uses a bare `@/` specifier, which needs an importmap", () => {
    for (const rel of walk(join(STATIC, "js")) as string[]) {
      if (rel.startsWith("vendor/") || !rel.endsWith(".js")) continue;
      expect(readFileSync(join(STATIC, "js", rel), "utf8"), rel).not.toMatch(/["']@\//);
    }
  });
});
