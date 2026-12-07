import { describe, expect, it } from "vitest";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { BUILD, STATIC, TEMPLATES, WORKER, bakeIcons, precompileTemplates } from "../scripts/build.mjs";
import { buildEnvironment, prepareContext, rendererOver } from "../runtime/adapters/nunjucks/environment";
import { derive } from "../app/viewmodels/derive";
import { EXPORT_TOO_LARGE } from "../app/decks/importLimits";

const NOW = new Date("2026-03-14T15:00:00Z");
const clock = { now: () => NOW };
const CONTEXTS = join(WORKER, "tests", "fixtures", "template-contexts");

// The same bake the build does, into a scratch corner of build/, so the
// test exercises the precompiled map and the slim runtime the worker ships.
const scratch = join(BUILD, "vitest-templates");
mkdirSync(scratch, { recursive: true });
const compiledCount = precompileTemplates(TEMPLATES, scratch);
bakeIcons(join(STATIC, "icons"), scratch);
const templates = (await import(pathToFileURL(join(scratch, "templates.js")).href)).default as Record<string, unknown>;
const icons = (await import(pathToFileURL(join(scratch, "icons.js")).href)).default as Record<string, string>;

function makeRenderer(root = "") {
  return rendererOver(buildEnvironment({ clock, root, templates, icons }), root);
}

function walk(dir: string, suffix: string): string[] {
  const out: string[] = [];
  (function visit(d: string) {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) visit(p);
      else if (name.endsWith(suffix)) out.push(relative(dir, p).split(sep).join("/"));
    }
  })(dir);
  return out.sort();
}

// Spellings the renderer evaluates to undefined instead of rejecting, plus
// a `request` object no template is handed. Each one renders as a blank
// branch and never as an error, so refusing the text is the only gate.
const SMELLS = ["request.", " in (", ".items()", ".update(", ".get(", "namespace(", "selectattr", "rejectattr", "[:"];

describe("the templates", () => {
  it("all precompile for nunjucks-slim", () => {
    const sources = walk(TEMPLATES, ".html");
    expect(compiledCount).toBe(sources.length);
    expect(Object.keys(templates).sort()).toEqual(sources);
  });

  it("carry no syntax nunjucks silently ignores", () => {
    for (const rel of walk(TEMPLATES, ".html")) {
      const src = readFileSync(join(TEMPLATES, rel), "utf8").replace(/\{#[\s\S]*?#\}/g, "");
      for (const smell of SMELLS) {
        expect(src.includes(smell), `${rel} still contains ${smell}`).toBe(false);
      }
      // The literals are `true`, `false` and `null`; a capitalised one is undefined.
      expect(/\b(True|False|None)\b/.test(src), `${rel} still contains a capitalised literal`).toBe(false);
    }
  });
});

describe("the renderer", () => {
  const renderer = makeRenderer();

  // A missing directory has to fail: the sweep is the only thing that renders
  // these contexts, so a silent skip would green-light moving them away.
  it("renders every committed context without throwing", () => {
    const files = walk(CONTEXTS, ".json");
    expect(files.length).toBeGreaterThan(100);
    for (const rel of files) {
      const entry = JSON.parse(readFileSync(join(CONTEXTS, rel), "utf8")) as { template: string; context: Record<string, unknown> };
      const context = derive(entry.template, entry.context);
      const html = renderer.render(entry.template, context);
      expect(html.length, rel).toBeGreaterThan(0);
    }
  });

  // One classification decides every progress fragment's polling, so a
  // status a newer runner writes keeps polling everywhere rather than
  // freezing one page and not another.
  it.each([
    ["plan@generating.json", ["awaiting_feedback"]],
    ["transform@deck-computing.json", ["awaiting_apply"]],
    ["trivia/generating@generating.json", []],
  ])("%s polls exactly while the job runs", (fixture, gates) => {
    const entry = JSON.parse(readFileSync(join(CONTEXTS, fixture), "utf8")) as { template: string; context: Record<string, unknown> };
    const polls = (status: string) => {
      const context = { ...entry.context, progress: { ...(entry.context["progress"] as object), status } };
      return makeRenderer().render(entry.template, derive(entry.template, context)).includes('hx-trigger="every');
    };
    for (const status of ["rejecting", "a_step_added_later"]) expect(polls(status), status).toBe(true);
    for (const status of [...gates, "done", "failed", "rejected", "gone"]) expect(polls(status), status).toBe(false);
  });

  it("hands the created-token dialog the absolute app root", () => {
    const html = makeRenderer("/prep").render(
      "settings_api.html",
      baseContext({ tokens: [], created_plaintext: "prep_pat_seed", flash: null, app_base: "https://prep.example.test" }),
    );
    expect(html).toContain('data-app-base="https://prep.example.test/prep"');
    expect(html).not.toContain("undefined");
  });

  it("takes the trivia interval bounds and default from the limits global", () => {
    const html = makeRenderer().render("deck_new_trivia.html", baseContext({ name_value: "", topic_value: "", interval_value: 30, error: null }));
    expect(html).toContain('min="1" max="720" value="30"');
    expect(html).toContain("Default 30 min.");
    expect(html).toContain("Range 1–720 minutes.");
  });

  it("merges root into the context and prefixes every app URL with it", () => {
    const html = makeRenderer("/prep").render("privacy.html", baseContext({ user: null }));
    expect(html).toContain('href="/prep/static/css/vce11d0000000/index.css"');
    expect(html).toContain('src="/prep/static/js/vce11d0000000/app.js"');
    expect(makeRenderer().render("privacy.html", baseContext({ user: null }))).toContain('href="/static/css/vce11d0000000/index.css"');
  });

  // Offline sync keys on this: a page with it asks the server for a snapshot.
  it("marks the body only when the render has an account, a guest included", () => {
    const body = (user: unknown) => /<body[^>]*>/.exec(makeRenderer().render("privacy.html", { user }))![0];
    expect(body(null)).not.toContain("data-account");
    expect(body({ login: "anon:ab", is_anonymous: true })).toContain("data-account");
    expect(body({ login: "a@example.com", display_name: "A" })).toContain("data-account");
  });

  it("keeps the offline shell standalone and build-pinned", () => {
    const html = makeRenderer("/prep").render("offline.html", {
      build: "abc1234",
      user: { login: "seed@example.com" },
      clerk_publishable_key: "pk_test_seed",
      clerk_frontend_api_host: "clerk.example.test",
    });
    expect(html).toContain('href="/prep/static/css/vabc1234/index.css"');
    expect(html).toContain('src="/prep/static/js/vabc1234/offline/offline-app.js"');
    expect(html).not.toContain("seed@example.com");
    expect(html).not.toContain("clerk");
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("turns the deck_display table into the lookup the templates call", () => {
    const fn = prepareContext({ deck_display: { capitals: "World Capitals" } }, "")["deck_display"] as (s: unknown) => string;
    expect(fn("capitals")).toBe("World Capitals");
    expect(fn("unknown-slug")).toBe("unknown-slug");
    expect(fn("")).toBe("");
    expect(fn(null)).toBe("");
    const html = renderer.render("partials/plan_progress.html", {
      ...baseContext({}),
      wid: "w1",
      deck_name: "capitals",
      progress: { status: "planning", plan: null, total: null, round: 1 },
    });
    expect(html).toContain("World Capitals · plan");
  });

  it("escapes a redirect URL that tries to break out of its attribute", () => {
    const xss = "</script><script>alert(1)</script>";
    const html = renderer.render("sign_out_interstitial.html", { ...baseContext({ user: null }), redirect_url: xss });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain('data-home="&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
  });

  it("renders icons inline with their class", () => {
    const html = renderer.render("error.html", { ...baseContext({ user: null }), status_code: 404, headline: "Not found.", blurb: "", path: "/x" });
    expect(html).toContain("<svg");
    expect(html).toMatch(/class="icon icon-inline" aria-hidden="true"/);
  });

  // The one block no committed context reaches: the export hub's 413.
  it("shows the export refusal on the hub, with the other formats still offered", () => {
    const context = { ...baseContext({}), deck_name: "capitals", deck_type: "srs", error: EXPORT_TOO_LARGE };
    const html = renderer.render("deck_export.html", context);
    expect(html).toContain(`<p class="form-error">${EXPORT_TOO_LARGE}</p>`);
    expect(html).toContain('data-export-url="/deck/capitals/export.csv"');
    expect(renderer.render("deck_export.html", { ...context, error: null })).not.toContain("form-error");
  });

  it.each([
    [undefined, null],
    [1, "1 generated card was skipped because it was malformed."],
    [2, "2 generated cards were skipped because they were malformed."],
  ])("says when %s generated cards were skipped", (dropped, note) => {
    const base = { ...baseContext({}), wid: "w1", deck_name: "capitals", desc: {} };
    const plan = { notes: "", modifications: [], additions: [], deletions: [] };
    const pages = [
      renderer.render("partials/plan_progress.html", { ...base, progress: { status: "done", result: { added_ids: [1], dropped } } }),
      ...[
        { status: "awaiting_apply", plan: { ...plan, dropped } },
        { status: "done", plan, result: { added_ids: [], dropped } },
      ].map((progress) =>
        renderer.render("partials/transform_progress.html", derive("partials/transform_progress.html", { ...base, scope: "deck", target_id: 1, progress, modification_diffs: [], deletion_decks: {}, move_source_decks: {}, deck_id_to_name: {} })),
      ),
    ];
    for (const html of pages) {
      if (note) expect(html.split(note)).toHaveLength(2);
      else expect(html).not.toContain("skipped because");
    }
  });

  it("reads the derived groupings in the reorganize plan", () => {
    const context = derive("partials/transform_progress.html", {
      ...baseContext({}),
      wid: "t1",
      scope: "reorganize",
      target_id: 2,
      deck_name: "",
      progress: {
        status: "awaiting_apply",
        plan: {
          notes: "",
          modifications: [{ question_id: 41 }],
          additions: [{ type: "short", prompt: "Q?", dest_deck: "distsys" }],
          deletions: [101],
          new_decks: [],
          deck_renames: [],
          card_moves: [{ question_id: 201, dest_deck: "consensus" }],
          deck_deletions: [3, 99],
        },
      },
      desc: {},
      modification_diffs: [{ question_id: 41, deck_name: "capitals", old: { prompt: "a" }, new: { prompt: "b" } }],
      deletion_decks: { "101": "capitals" },
      move_source_decks: { "201": "distsys" },
      deck_id_to_name: { "3": "history-trivia" },
    });
    const html = renderer.render("partials/transform_progress.html", context);
    expect(html).toContain('<span class="transform-bucket-deck">capitals</span>');
    expect(html).toContain('<span class="transform-bucket-deck">distsys</span>');
    expect(html).toContain('<span class="transform-bucket-deck">consensus</span>');
    expect(html).toContain("history-trivia");
    expect(html).toContain("deck № 99");
  });
});

function baseContext(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    user: { login: "seed@example.com", display_name: "Seed", is_anonymous: 0, editor_input_mode: "vim" },
    agent_available: true,
    build_token: "ce11d0000000",
    auth_provider: "tailscale",
    sign_in_url: "",
    sign_up_url: "",
    sign_out_url: "",
    clerk_publishable_key: null,
    clerk_frontend_api_host: null,
    notif_unseen_count: 0,
    deck_display: { capitals: "World Capitals" },
    app_base: "https://prep.example.test",
    ...overrides,
  };
}
