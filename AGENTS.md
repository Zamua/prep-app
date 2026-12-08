# prep: working notes for future Claude sessions

What this file is: the doc you read first when picking up work on prep.
Skim it top to bottom, then dive into code. README.md is for humans;
this is for the agent. [`docs/architecture.md`](docs/architecture.md) is
the longer prose tour of the same ground.

---

## What prep is

A spaced-repetition flashcard app. Users describe a topic, an LLM turns
it into a deck, and FSRS schedules the reviews. Installs as a PWA and
studies offline. AI is opt-in and always spends the user's own API key.

It is **one TypeScript Worker** that runs unchanged on Cloudflare
Workers and on celld, a self-hostable runtime for the same API. There is
no application server process, no separate database, and no job queue.

---

## Architecture

```
                    browser (PWA)
                          │
                          ▼
   ┌─────────────────────────────────────────────────────┐
   │  entry worker (runtime/worker.ts)                   │
   │    static assets, /manifest.json, /sw.js            │
   │    landing, privacy, offline shell, error pages     │
   │    /api/instant/generate, /webhooks/clerk, /metrics │
   │    identity: Clerk session, anon cookie, or PAT     │
   └───────────────┬─────────────────────────────────────┘
                   │ identity asserted in x-prep-* headers
                   ▼
   ┌───────────────────────┐        ┌──────────────────┐
   │ UserCell (per user)   │◀──────▶│ JobCell (per job)│
   │  SQLite + every page  │ status │  step ledger     │
   │  render + per-user    │  write │  alarm loop      │
   │  alarm                │        │                  │
   └──────┬────────────────┘        └──────────────────┘
          ├──▶ DirectoryCell ("global"): enumeration, merges, reaper
          └──▶ InstantLimiterCell ("global"): instant-generation windows
```

The entry worker is a translation layer. It resolves identity, strips
any inbound copy of the `x-prep-*` headers, sets its own, and forwards.
A request can only reach the cell its verified identity names, so
per-user isolation is structural rather than a `WHERE user_id = ?` every
query has to remember.

### The four cell classes

Class names sit in the storage key path. The taxonomy is a **one-way
door**; a fifth class is a decision, not a refactor.

| class | keyed by | holds |
| --- | --- | --- |
| `UserCell` | user id (Clerk `sub`, or `anon:<hex>`) | one SQLite per user: decks, questions, cards, reviews, sessions, trivia, notifications, push subs, BYOK credentials, PAT hashes, four idempotency ledgers, prefs, job status rows |
| `DirectoryCell` | `"global"` | enumeration only: user id, `is_anonymous`, `created_at`, the merge audit, merge markers, reap claims, tombstones. Owns the anonymous-retention sweep |
| `InstantLimiterCell` | `"global"` | the instant-generation ledger and both breakers |
| `JobCell` | job id | one durable job: its step ledger and its human gate |

**No scheduler cell, and no per-request write to any global cell.**
`last_seen_at` is bumped on every identified request, so it lives in the
`UserCell`; in a global cell it would be a single-writer hot spot on the
whole request path.

---

## Layout

```
worker/
├── domain/                PURE. No I/O, no framework, no clock of its own
│   ├── fsrs/              the ts-fsrs seam: two verdicts, ladder bucket
│   ├── grading/           deterministic mcq/multi/idk grader, answer literals
│   ├── jobs/              graph algebra, ledger, schedule, refusal, ids
│   ├── markdown/          the renderer (block, inline, links, tables, url)
│   ├── instant/           card hygiene, limiter arithmetic, ip parsing
│   ├── notify/wake.ts     when a user's next alarm should land
│   ├── study/session.ts   a study session's states and its one transition
│   ├── cards.ts            card types and content fields, defined once
│   ├── anonCookie.ts merge.ts limits.ts trivia.ts pat.ts time.ts …
│   └── index.ts
├── app/                   use cases and PORTS. Policy, not plumbing
│   ├── ports.ts           barrel over ports/, one file of ports per context
│   ├── pageContext.ts     what a page needs, built by the use case
│   ├── viewmodels/        DTOs derived per template
│   ├── auth/              resolve.ts (precedence), mergeSaga.ts, reaper.ts
│   ├── agent/funding.ts   which credential funds a call, and whether any does
│   ├── jobs/              graph.ts (the four workflows as data) + step handlers
│   ├── decks/ study/ trivia/ notify/ offline/ settings/ dashboard/ instant/
│   ├── api/               v1.ts, mcp.ts, csv.ts, deckIo.ts, tools.ts
│   └── metrics.ts errors.ts http.ts entities.ts
├── runtime/               the worker, the cells, and the ADAPTERS
│   ├── worker.ts          the entry worker
│   ├── compose.ts         THE COMPOSITION ROOT. Only file that names adapters
│   ├── cells/             UserCell, DirectoryCell, InstantLimiterCell, JobCell
│   │   ├── router.ts      the cell-side route table + identity gates
│   │   ├── user/          UserCell work by concern: alarm, merge, migration, deletion
│   │   ├── rpc.ts         the harness, migration and move RPCs
│   │   ├── routes/        pages.ts, api.ts, jobs.ts, adapt.ts
│   │   └── seed/          seed profiles for local and test targets
│   ├── adapters/
│   │   ├── sql/           one repo per aggregate + schema.ts + migrate.ts
│   │   ├── agents/        anthropic, openaiCompat, byok, freeTier, select
│   │   ├── nunjucks/      the renderer, its filter set, the icon global
│   │   └── clerk, anonCookie, pat, svix, byokCrypto, hkdf, webpush,
│   │       alarmLedgerRunner, clock, random, apkg, zip, activity, …
│   ├── routes/            instant, metrics, openapi, legal, migrate
│   ├── abuseLog.ts clientAddress.ts   abuse-event log line, client address
│   ├── env.ts             the whole env contract, typed
│   └── assets.ts sw.ts storage.ts buildToken.ts webhooks.ts
├── templates/             nunjucks templates, precompiled at build time
├── tests/                 vitest, mirroring the three layers
├── scripts/               build.mjs, build-domain.mjs, llm-stub.mjs,
│                          run-node.sh
└── wrangler.{dev,staging,prod}.jsonc    deploy contracts, public values only

e2e/                       Playwright pass over a deployed test target

static/                    BUILD INPUT for the worker, not a served tree
├── css/                   index.css entry + @layer + components/
├── js/                    the client modules (study, dashboard, offline, …)
├── icons/                 Phosphor Light SVGs, baked into build/icons.js
├── sw.js                  templated by the /sw.js route
└── cm/                    CodeMirror bundle source
```

### Layering, enforced

**runtime -> app -> domain, and nothing imports upward.**
`worker/tests/layering.test.ts` fails when:

1. `domain/` imports from `app/`, `runtime/`, `cloudflare:` or `node:`.
2. `app/` imports outside `domain/` + `app/`, or contains `fetch(`,
   `new Response`, `.sql.exec`, `DurableObject` or `nunjucks`.
3. Anything under `runtime/` other than `compose.ts` imports from
   `runtime/adapters/`.
4. Anything but the nunjucks adapter imports nunjucks or the compiled
   templates.

Cross-cutting concerns are wrappers at the composition root and in the
router: anon-cookie refresh/clear on the response path, `no-cache` on
HTML, request timing. A handler never touches them.

---

## Frontend architecture

**Philosophy.** Server-rendered HTML plus progressive-enhancement JS.
Server is the source of truth, HTML is the API, JS is sprinkles. No SPA
framework, no bundler, no Tailwind. Pages POST forms; JS adds polish.

**Where rendering runs.** Several page contexts read the database per
render, so every signed-in page renders **inside the `UserCell`**: one
activation, synchronous SQLite reads, one `pageContext` from the use
case. Unauthenticated pages (landing, privacy, offline shell, reauth
shell, errors) render in the entry worker, which has no database.

**The exception: the two surfaces that also run offline.** Each has to
render with no server (from the IndexedDB snapshot), so a
server-rendered version could not be the only one. Each is a set of
client components behind a port with two adapters, driven by hosts:

| surface | components | port | hosts | server renders |
| --- | --- | --- | --- | --- |
| study loop | `static/js/study/` | `CardSource` (`LocalSource` over IndexedDB + the JS grader/scheduler, `ServerSource` over `worker/app/study/api.ts`) | `study/online-host.js`, `offline/offline-app.js` | `study_shell.html`, `offline.html` |
| dashboard | `static/js/dashboard/` | `DeckSource` (`LocalSource` in `dashboard/local-source.js`, `ServerSource` in `dashboard/source.js` over `worker/app/dashboard/`) | `dashboard/online-host.js`, `offline/offline-app.js`, `dashboard/local-host.js` | `index.html`, `offline.html`, `landing.html` |

Consequences, all accepted:

- **Both surfaces require JS when signed in.** The one place the
  progressive-enhancement rule is deliberately broken. Re-adding a
  server-rendered deck list is a design change, not a fix: a second
  implementation of it is exactly what these components prevent.
- **A failed mount has to be visible.** The client-rendered region ships
  a fallback note as real markup (NOT `<noscript>`: a module that never
  loads fires nothing and scripting is on), which the host clears by
  replacing the region's children. Without it, a broken import chain
  reads as "you have no decks".
- **The data needs no round trip; the screen still waits for the module
  chain.** The dashboard shell embeds its first payload as JSON
  (`#dashboard-overview`), so nothing fetches before first paint. Two
  rules keep the window small: `LocalSource` lives in
  `dashboard/local-source.js` so the signed-in page never pulls the
  offline stack, and `index.html` declares the chain in
  `{% block head_preload %}`. Adding an import under
  `dashboard/components.js`, `source.js` or `online-host.js` means
  adding a `modulepreload` for it.
- **The landing page decides before it paints.** A visitor the server
  cannot identify, on a device that still holds a snapshot, gets the
  dashboard from `dashboard/local-host.js` instead of the splash.
  IndexedDB answers too late, so `store.js` mirrors "a snapshot is here"
  into `localStorage` (`prep:offline_snapshot`); a classic script
  in the landing `<head>` reads it and stamps `data-local-decks` on the
  root, and `landing.css` picks the region. A first-time visitor runs
  one `getItem` and gets the normal page.
  - The flag states what the stores HOLD, not that a sync ran. A flag
    written for an empty store paints the fallback note where the splash
    belongs.
  - The host's module chain is preloaded from the head script's `CHAIN`,
    not from markup: a `modulepreload` in `landing.html` would charge
    every visitor for a page almost none of them get.
  - Signing out leaves the snapshot in place by design; the wipe is the
    exit, not sign-out. Every destructive path goes through
    `static/js/offline/wipe.js`, which flushes the outbox first and
    wipes only when the queues came back empty. See
    [`docs/OFFLINE.md`](docs/OFFLINE.md).

### UX rails (do not violate without a reason)

- **No layout shift on interaction.** A control's bounding box must not
  change when tapped. Two-state buttons need `min-width` sized to the
  longer label. Loading states swap icon-for-spinner of equal size, not
  text-for-text of unequal width.
- **Every action must look responsive within ~50ms.** In order of
  preference: `data-submit-pending` on the form, an optimistic DOM
  update if the action is reversible, then a brief disabled state with a
  spinner. A redirect-and-full-render flow is fine only when the button
  itself shows pending state during the round trip.
- **Constant-size loading states.** Hide the current icon
  (`display: none`), render a `::before` spinner of the same size, keep
  the label. Do not swap the label for "Working..." unless the button
  has `data-pending-label` and the caller accepted the width change.

### CSS

`static/css/index.css` is the single entry: it declares the native
`@layer` order and `@import`s everything else.

```
static/css/
├── index.css      entry: @layer order + @import every other file
├── reset.css      minimal modern reset
├── tokens.css     :root design tokens (light + dark)
├── base.css       html / body / a / .icon
├── layout.css     page chrome (.paper centered column)
└── components/    one file per UI surface, kebab-case. mobile.css is
                   imported LAST so narrow-viewport overrides win.
                   spinners.css holds the shared keyframes.
```

Layer order: `reset, tokens, base, layout, components, utilities,
overrides`.

- **Adding a component**: create `components/<name>.css` and add
  `@import "./components/<name>.css" layer(components)` to `index.css`.
- **Narrow-viewport tightening** goes in `mobile.css`, not a `@media`
  block inside the component file.
- **Inline `style="..."`** is a smell EXCEPT for custom-prop data
  binding (`style="--progress: {{ pct }}%"`).
- **Naming**: kebab-case component classes. BEM inside a component file
  is fine but not required; `@layer` handles the specificity discipline
  BEM was invented for.

### JS

Native ES modules, no bundler. `templates/base.html` loads one bootstrap
module, `app.js`, from the build-versioned `/static/js/v<token>/`, and
modules import each other relatively, so the whole graph stays in that
build's URL space.

**No inline script, anywhere.** The content policy refuses inline
`<script>` (an importmap included), `on*=` attributes and eval (so no
`hx-on` either). Page code lives in `static/js/pages/`; server data
reaches it through `data-*` attributes or a
`<script type="application/json">` island.
`worker/tests/inlineScript.test.ts` enforces this.

**Convention**: app-wide behaviors register in `app.js`. Behaviors
driven by `data-*` attributes go through their module's
`attachDeclarative()`, so adding the attribute to a template wires the
behavior with no per-page boilerplate. A page-specific script in
`static/js/pages/` is for logic that does not generalize.

Hooks added for the content policy: `data-after-success` on an htmx form
(`close-details`), `data-suspends` on the deck page's suspend forms (the
card flips as the request leaves and back if it fails) and
`data-confirm` on the forget-device form. `data-account` on `<body>` marks a
render with an account (guest included); offline sync runs only there.

Document a new `data-*` hook here when you add one.

### Templates

nunjucks, precompiled by `scripts/build.mjs` into `build/templates.js`.
Nothing is parsed at request time.

```
worker/templates/
├── base.html      masthead + footer + bootstrap
├── partials/      included verbatim: {% include "partials/name.html" %}
├── macros/        parameterized components: {% import ... as ns with context %}
├── trivia/ notify/  per-surface subfolders
└── *.html         page templates
```

- **No em dashes in copy.** `tests/copyDashes.test.ts` fails on one
  outside a template comment.
- **`with context` is required** when a macro references a global such
  as `root`. Imported macros are sandboxed by default.
- **Partial vs macro**: `include` for static chrome, `import` when the
  component takes arguments. Macros are functions; partials are not.
- **Page extension**: every page extends `base.html` and overrides
  `{% block title %}`, `{% block page_class %}`, `{% block main %}`.
  Do not add a top-level block unless several pages need it.
- The filter set the templates use beyond what nunjucks ships
  (`printf`, `slice`, `tojson`, banker's rounding, `items()`,
  `floattext`) lives in `runtime/adapters/nunjucks/filters.ts`. A
  construct nunjucks evaluates to undefined rather than rejecting is the
  failure mode to watch for: it renders as a blank branch, not an
  error.

### PWA + service worker

`static/sw.js` has two jobs: push (`push` + `notificationclick`), and
offline (precache the `/offline` shell and its styles, modules and
icons at install; serve the shell as a navigation fallback when the
network fails or hangs; serve precached subresources cache-first).
Nothing else is intercepted, so the online app behaves byte-identically
to a service-worker-less page.

The `/sw.js` route substitutes two placeholders before serving: the
deterministic build token and the JSON precache manifest. **Those
placeholder spellings must appear only at their definition sites** in
`sw.js`; substitution is a global string replace, so writing one out
anywhere else (a comment included) embeds a second copy of the
manifest.

iOS gotchas, battle-tested here:

- iOS 26 PWA standalone swallows the synthesized `click` on `<summary>`
  for ~5s after page load. `details-toggle.js` binds `pointerup` and
  suppresses the late compatibility click within 500ms.
- `<dialog>` backdrop-click-to-close is not native; `dialog.js` wires it
  via `data-dialog`.

---

## How AI work flows

Four job kinds, defined as **data** in `app/jobs/graph.ts`:

| kind | steps |
| --- | --- |
| `PlanGenerate` | `plan` (llm) -> `gate` (human) -> `expand` (llm, batch 4) -> `insert` (write, per item) |
| `Transform` | `compute` (llm) -> `gate` (human) -> `apply` (write) |
| `TriviaGenerate` | `generate` (llm) -> `insert` (write, per item) |
| `GradeAnswer` | `grade` (llm) -> `record` (write) |

A graph names each node's kind, retry policy, fanout mode, status string
and error behavior, so a workflow's shape is reviewable as a table
rather than as control flow. `app/jobs/index.ts` is the only file that
knows all four exist; the runner imports the registry, never a handler.

**One `JobCell` per job, driven by its own alarm.** Every decision comes
from the ledger rows, so an eviction, a node restart and a duplicate
alarm all reach the same one. Three rules the shape rests on:

- Every decision is read, taken and committed with no await on a fetch
  or another cell in between. On Workers a cell runs its other requests
  during such an await, so a snapshot held across one commits over a
  terminate, or over a gate the user already answered.
- A caller-originated RPC (`start`, `signal`, `terminate`) never calls
  back into the owner's cell, so it lands whole between the alarm's
  steps; on celld the call would also deadlock, because the owner is
  mid-request. Everything that touches the owner happens on the alarm.
- The alarm is derived from the rows at the end of every RPC and in the
  constructor, never held, so a rolled-back RPC still converges.

**The status direction pays for the poll.** A `JobCell` writes into its
owner's `UserCell` and never the reverse. The 2s progress fragment and
the 5s badge read only `UserCell` rows, so a 300s LLM step blocks its
own `JobCell` and nothing else. The one `UserCell -> JobCell` hop is the
gate signal (accept / reject / feedback / apply), which happens on a
click. Progress travels with the status write, already rendered by the
job's partial.

**No retry on an LLM step.** Re-running a long prompt hides the real
failure for another long prompt, so the error reaches the user. Write
steps do retry, and they are idempotent through the per-cell
idempotency ledgers.

### Periodic work

Scheduled work is **per-user alarms**, not a fan-out over users. Each
`UserCell` computes its own next wake from its own state (digest hour in
its tz, the when-ready debounce against its next due card, each trivia
deck's backed-off refill interval, quiet hours) and arms
`storage.setAlarm`. It is re-derived on every prefs or deck write and on
activation, from persisted state, so a duplicate fire is a no-op.

`app/notify/wake.ts` keeps the reading and the doing separate:
`nextWakeAt` re-derives the wake after a write, and `runWake` reads the
same rows through the same function, so what the alarm is armed for and
what it does when it fires cannot drift.

**An alarm handler never calls the LLM.** The trivia refill dispatches a
`TriviaGenerate` job per due deck and returns.

The one remaining walk is the anonymous-retention sweep, in
`DirectoryCell`, whose alarm is re-derived from the sweep's own row on
every activation so an eviction resumes where it stopped.

---

## AI providers

Every AI call is a `fetch` from a cell. No SDK, no subprocess, no
sidecar.

`app/agent/funding.ts` decides which credential funds a call (policy
over rows, so it names no adapter); `runtime/adapters/agents/select.ts`
turns that answer into an adapter.

1. **BYOK**: the user's own Anthropic, OpenAI, or OpenRouter key,
   AES-256-GCM encrypted in their cell. Precedence when several are held
   and none is active: Anthropic, OpenRouter, OpenAI. OpenRouter also
   supports OAuth PKCE sign-in, which mints a key on the user's own
   account with no copy-paste.
2. **Shared free tier**: one OpenAI-compatible endpoint configured by
   env (`PREP_FREE_INFERENCE_*`), capped per generation. Optional.
   `PREP_FREE_INFERENCE_DISABLED=1` switches it off with its secrets still
   bound: every AI surface then falls back to "add your own key".

**BYOK is API keys only. Do not add a Claude-subscription provider.**
A Claude Code OAuth token is rejected by the Messages API, and the one
sanctioned path for it bundles and spawns a large executable per call.

If a user holds BYOK rows but none yields a usable key, the call
**refuses** rather than falling through to the shared tier: silently
spending a credential the user opted out of is worse than an error. The
key is decrypted in the isolate that will use it and never held past the
call, so a revoked credential stops the next step.

---

## Auth

Precedence, stated once in `app/auth/resolve.ts`:

**signed-in > dormant session > anonymous cookie > visitor.**

- **Clerk** when its five vars are set; otherwise `NoIdentityProvider`
  and the deploy is anonymous-only with no sign-in page. In test mode a
  `FakeIdentityProvider` reads a trusted header instead.
- **"Cannot check" is not "signed out".** The verifier keeps the last
  key set it fetched and retries a failed JWKS fetch once. With no key
  that settles a token it throws `IdentityUnavailable`, which the entry
  worker answers with 503: no redirect, no cookie change. A failed fetch
  logs a `jwks-fetch-failed` line. A refused or missing session on a
  browser Clerk has marked logs `session-refused` with the reason only.
- **The dormant step is load-bearing.** A returning user on a PWA cold
  launch has an expired session token and durable evidence of one.
  Falling through to a `prep_anon` cookie left on that browser would
  serve them their old guest account and break every recovery path keyed
  on "no user", so they get the reauth shell.
- **`prep_anon`**: HMAC-SHA256 over an HKDF-derived key. An anonymous
  visitor who generates a deck becomes a real user row with a real
  `UserCell`. Anonymous accounts are anonymous, not ephemeral.
- **PAT**: a bearer token for `/api/v1/*` and `/mcp`, matched against a
  SHA-256 hash in the owner's cell.

A signed-in request carrying an anonymous cookie triggers the **merge
saga** (`app/auth/mergeSaga.ts`). It spans three cells and has to be
resumable: markers in the `DirectoryCell`, rows copied between two
`UserCell`s, tombstone at the end.

Secrets never come from a wrangler file. They arrive at runtime as
Worker secrets (as `CELLD_VAR_*` on celld); `runtime/env.ts` is the typed
contract for all of them.

---

## Storage and migrations

One SQLite per cell, behind repositories under `runtime/adapters/sql/`.
Repos return entities, not rows.

Migrations run in `runtime/adapters/sql/migrate.ts` on cell activation
inside `blockConcurrencyWhile`, guarded and idempotent. There is a
`schema_version` per cell class. Adding a column means adding a guarded
step there plus the row mapping in the repo; the round-trip test catches
a half-done change.

`cards.step` is the rendered 0..5 stability bucket. `cards.learning_steps`
is the scheduler's position within the learning or relearning ladder. They
are independent state and must survive reviews, offline sync and archives
independently.

**Rows read is what the platform bills, and a cursor landing on a row is a
row read** (a `COUNT(*)` reads every row it counts). Every request reads
the tombstone and the profile, every write re-plans the alarm, and every
rendered page builds `pageContext`, so those reads must seek or walk a
range bounded by current work (cards due now, one session's answers, a
`LIMIT`), never a table that grows with history. `tests/rows/` pins the
study and authoring requests, the dashboard, the deck page and the offline
snapshot: a plan check that always runs, and rows-read ceilings measured by
replaying a recording in workerd, with activity logging on. The `workerd`
dev dependency runs them in `make test` and the pre-commit hook; `make rows`
prints the figures (`WORKERD=/path/to/workerd` for another binary). Without
a binary they are skipped with a warning. The deck page lists its newest
cards `DECK_PAGE_SIZE` at a time (by id, off the deck index) and appends the
next ones from `/deck/<name>/cards`, so it never walks a whole deck. The
offline snapshot is every SRS card by design.

A trivia card appended or answered takes one past the highest
`queue_position` in the cell, a single seek on `idx_trivia_queue_pos`.
Positions only order cards within a deck, so they are not dense per deck.

**Three counts are kept instead of counted**, and all are derived:

- `deck_card_counts` is maintained by triggers on `questions`, so every
  insert, delete and move counts itself. It is not a data table: a copy of
  the data tables rebuilds it, and a cell image restore drops the triggers
  while it loads. A trigger writes behind the read cache's attribution, so
  its target belongs in `TRIGGERED` (`readCache.ts`).
- `deck_trivia_counts` (a trivia deck's total, unanswered, wrong and
  mastered) is kept the same way by triggers on `trivia_queue` and
  `questions`. A question's delete is counted out before the question goes,
  because the cascaded queue row can no longer name its deck.
- `cards.review_count` and `right_count` cover the card's reviews up to
  `counted_through`. The review's own `cards` update folds the rest in, so
  counting costs no extra row written, and a reader adds whatever lies past
  `counted_through`. A path that inserts a review need not touch them.
  Reviews are never deleted apart from their question; one that could be
  would have to take its count back.

**A user cell keeps what it read.** `runtime/adapters/sql/readCache.ts`
wraps the cell's storage (the composition root hands `UserCell` the wrapped
one), so a read repeated with nothing written to the tables it names costs
no rows: the tombstone, the profile, the session row, the plan's trivia and
job reads. Every write passes through it; the code that writes does nothing
for it. What it rests on, each pinned by a test:

- A result stands until a write lands on a table its statement names. A
  DELETE or a REPLACE also reaches the ON DELETE children (`CASCADES`).
- Never kept: a read naming a nondeterministic function (`RANDOM()`, the
  clock, `changes()`), the catalogue or a pragma; a blob; a long list.
- Dropped whole: a statement it cannot attribute to a table, a rolled-back
  transaction, `deleteAll`, and a `total_changes()` that moved without a
  write through it (a row changed behind its back).
- Two reads bound to the clock are held by what they mean instead:
  the plan's due count and next due stamp (`dueWindow.ts`, good until the
  next card comes due), and a session's pick floor (`dueFloor.ts`, where the
  next pick's walk may start while only reviews and answers have written).

The alarm's run drops the cache first, so what a fire does rests on the
rows; only the arming reads through it. `tests/repos/readCache.model.test.ts`
holds every cached read and the armed wake to a direct read after each step
of randomized writes, clock moves, rollbacks and writes behind its back.
Give a row one statement that every caller reading it shares, so they share
one cached result (`SESSION_ROW`, the profile's `row()`).

---

## Observability

`GET /metrics` needs `Authorization: Bearer $PREP_METRICS_TOKEN`; with
the secret unset the path answers 404. It serves Prometheus text
exposition with three histogram
families: `prep_ai_grade_duration_seconds`,
`prep_instant_generate_duration_seconds`, and
`prep_http_request_duration_seconds`. Names, labels, buckets and help
text are fixed: two targets in one scrape job that disagree on a
family's HELP is an inconsistency Prometheus reports.

**The registry is module-level, which on this runtime means per
isolate.** The counters belong to whichever isolate answered the scrape
and go when it is recycled. Nothing is per cell and nothing survives an
eviction. Do not write a query that assumes otherwise.

Scrape configuration and dashboards are operator-side and are not in
this repo.

**Abuse log.** The entry worker prints one JSON line per abuse event:
`{event, route, status, subnet, country}`. Events are `auth-failure`
(401/403), `rate-limited` (429) and `webhook-rejected` (400/401 on
`/webhooks/*`); nothing else is logged. `route` is a fixed kind (`pat`,
`webhook`, `instant`, `badge`, `migrate`, `api`, `page`), never a path.
The client is only its subnet (IPv4 /24, IPv6 /40), cut before the line is
built; there is no hash, no address, no user id, and it is console only.
The address comes from `PREP_CLIENT_IP_HEADER`, falling back to
`cf-connecting-ip` only when `request.cf` exists (the Workers runtime).
Code: `domain/abuse.ts` (what is a signal, the line shape),
`runtime/abuseLog.ts` (the hook in `worker.ts`'s `fetch`, which never
throws).

**Security headers.** `runtime/securityHeaders.ts`, applied in `worker.ts`'s
`handle` to every response except the `/metrics` scrape: HSTS (1 year,
includeSubDomains), `nosniff`, `strict-origin-when-cross-origin`,
`X-Frame-Options: DENY` and an enforced `Content-Security-Policy`
(`frame-ancestors 'none'` included). Scripts come from this origin, the
Clerk frontend API host (from the publishable key) and Turnstile, and from
nowhere inline. `img-src` allows any `https:` because card markdown links
images; `form-action` adds Clerk's hosted pages because a form posted on an
expired session redirects there. A header a route sets itself wins.

`POST /csp-report` (`runtime/cspReport.ts`, `domain/cspReport.ts`) takes
both report formats, caps the body, prints one `csp-violation` JSON line
and answers 204 before composition. The line keeps the directive, the
blocked keyword or origin, the page's first path segment and our own script
path, never a full URL.

**Activity events.** With an Analytics Engine dataset bound as `ACTIVITY`
and the secret `ACTIVITY_SALT` set, the user cell writes one data point
per event: `indexes[0]` the actor hash (bare for `active`,
`<hash>:<action>` for the rest, so sampling never merges a rare action
into a burst of `active`), `blobs` `['prep', action, '']`,
`doubles[0]` a count. Actions are `active` (one per request the user's
own action caused; the badge poll does not count), `signup` (the request
or RPC that creates the account row), `card_review` (reviews recorded)
`deck_created` (decks created) and `trivia_answer` (trivia answers
recorded, which write no review row). The actor is the first 16 hex chars
of HMAC-SHA256(`ACTIVITY_SALT`, `"prep:" + user id)`; no raw id and no
content is written. Anonymous accounts write nothing. A request with the
header `X-Activity-Skip: 1` writes nothing either: `scripts/smoke.sh` and
any scripted check against a deploy send it. Either setting
absent, nothing is written, which is how tests and local dev run.

The counts come from the id counters (`sqlite_sequence`), read just before
the first write to `reviews` or `decks` and again after the work, so a
request that writes neither reads nothing (`adapters/sql/idMarks.ts`), as
does one that reports nothing. The work runs in `UserCell.reporting` (trivia answers from the trivia
repository's own count, since an answer updates a row instead of adding one), so every write path (pages, API,
MCP, offline sync, imports, job steps) is counted without being
instrumented. A new path that inserts reviews or decks outside
`serve`, `applyJobStep` or `createInstantDeck` must run inside
`reporting` to be counted. `record` never rejects and a failed write
changes no response. Code: `domain/activity.ts` (events and the point
layout), `runtime/adapters/activity.ts` (the hash and the write).

---

## Dev ops

`make help` lists every target. The ones that matter:

```bash
make setup       # mise install + npm install + git hooks
make build       # templates, icons, service worker, domain twins, dist/assets
make typecheck   # tsc over the worker and its tests
make test        # vitest
make smoke BASE_URL=https://host  # deployed public contract
make e2e BASE_URL=https://host CLERK_SECRET_FILE=path  # signed-in browser pass
make ci          # build + typecheck + test (npm run check)
make dev         # build, deploy and start a local celld node on :8791
make dev-stop
make llm-stub    # the canned LLM a local node calls for AI flows
```

**`make e2e`** (`e2e/`, its own package) drives one signed-in user through
a deploy in headless Chromium: authoring, all four card types in a study
session, deck paging, suspend, `.apkg` export and import, notify prefs. It
fails on any CSP violation, page error, app 4xx/5xx or bounce to sign-in,
runs axe on each page in both color schemes (`e2e/lib/axe.mjs`),
and uses no AI. It writes data, so it refuses the production hosts, any
secret but `sk_test_`, and any target serving a live publishable key. The
user it creates is deleted in a `finally`, and each run first sweeps users a
killed run left. Sign-in is a one-time ticket through ClerkJS with a testing
token. Do not add retries: an intermittent failure here is a finding.
Each run prints how many requests it sent the target and stops past
`E2E_REQUEST_BUDGET` (default 450, shared by the specs). Static files are
fetched once per run: Playwright routing turns the HTTP cache off, which
`e2e/lib/budget.mjs` makes up for. Meter any new context with it and block its
service workers, whose requests it cannot see.

`worker/build/` and `worker/dist/` are generated and never committed.
Each step in `build.mjs` is a function so `tests/build.test.ts` can run
one against a scratch tree.

`npm run check` in `worker/` is the one definition of the gate: `make ci`,
the pre-commit hook and `.github/workflows/ci.yml` (pull requests to
`main`) all call it, and the hook and workflow skip documentation-only
changes. It runs in seconds; do not reach for `--no-verify` to get around
a red suite.

Deploy contracts are the three wrangler files. They carry **public
values only**: durable-object bindings, the assets directory, Clerk's
publishable configuration, and the timeout ceilings.
The worker takes the smaller of `CELLD_FETCH_TIMEOUT_S` and
`PREP_JOB_LLM_TIMEOUT_S` minus headroom, so an LLM step gets its full
budget. On celld it must match the node's own fetch ceiling; a cell's
fetch on Workers has none.

---

## Gotchas worth knowing

**Test mode is a local and staging-only switch.** `PREP_TEST_MODE=1`
enables a fake identity provider that trusts a header, a pinned clock,
seeded randomness, the `/_test/*` routes and the probe job graphs. The
composition root refuses it on prod. Never set it on a deploy that
serves real users.

**`PREP_PARKED=1` pauses the app** (`runtime/parked.ts`). Page loads get
`parked.html`, JSON callers a 503, and only static files, `/healthz`,
`/readyz`, `/metrics`, `/csp-report` and the Clerk webhook still work, so no
request but the webhook reaches a cell. User and directory alarms are dropped
and re-arm on each cell's next activation; a job alarm holds its place and
looks again daily. Nothing is deleted. `SMOKE_PARKED=1 scripts/smoke.sh`
checks such a deploy.

**The policy is enforced on every response.** A blocked script fails
silently apart from a console line and a `csp-violation` log line, so a
new third-party origin, inline script or eval-using library has to be
checked against `runtime/securityHeaders.ts` in a real browser.

**Polling is htmx, not a JS state machine.** The progress partials
(`transform_progress`, `plan_progress`, `trivia_generating_progress`)
carry `hx-get` plus `hx-trigger="every Ns"`. The server controls the
lifecycle: a non-terminal fragment includes the trigger, a terminal
fragment omits it and htmx stops. Do not reach for `setInterval` in a
new wait-for-backend flow.

The masthead badge (`workflow_badge`) is the one poll with no terminal
state, so its schedule lives in `static/js/modules/badge-poll.js`: htmx
still sends the request (the slot's trigger is a `badge-poll` event),
and the module backs off on errors, stops on 401 or a redirect, and
idles while the tab is hidden.

**Closed `<dialog>` rendering inline at the page bottom.** Setting
`display: flex` on a dialog selector unconditionally overrides the UA's
`dialog:not([open]) { display: none }`. Gate any non-default display on
`[open]`.

**Modal scroll trap on iOS.** `100vh` includes the hidden URL bar. Use
`100dvh`, plus `body:has(dialog[open]) { overflow: hidden }` and
`overscroll-behavior: contain` to stop scroll chaining.

**A template expression nunjucks does not understand renders empty.**
`x in ('a','b')` is false and a bare `True` / `False` / `None` resolves
to undefined. Use `['a','b']` and `true` / `false` / `null`. The failure
is a blank branch, never an error.

**`app/` may not contain `fetch(`, `new Response`, `.sql.exec`,
`DurableObject` or `nunjucks`.** The layering test greps for those
strings, so even a comment mentioning one fails it.

**A cell interleaves requests across an await.** On Workers, while a
cell awaits a fetch or another cell, its other requests, RPCs and alarm
run; only storage calls hold them back. Read, decide and write with no
such await in between, or re-read after it. On celld the same cell runs
one request at a time, and calling back into the caller's cell
deadlocks, which is why job work happens on alarms and the status
direction is one-way.

**Call a stub's methods as members.** On Workers every property of a
cell stub is an RPC, so `stub[name].apply(stub, args)` calls a remote
method named `apply`. Write `stub[name](...args)`.

---

## What is intentionally NOT here

- **Streaming AI responses.** Every flow is one-shot; the polling UX
  covers the wait.
- **Per-token usage tracking.** Providers meter per account, so a
  per-token rollup models the wrong thing.
- **A deploy-wide AI credential.** Only a user's own key, or the
  optional shared free tier a deploy explicitly configures.
- **Operator and deploy tooling.** This repo is application code. Compose
  files, cluster manifests, deploy targets and secrets live in a private
  repo by design, and no host, IP, path or credential belongs in a file
  here.
- **Native mobile apps.** The PWA covers it.

---

## Versioning

Semver via git tags, cut from `main`. Pre-1.0 the minor/patch boundary is
permissive. `git describe --tags` shows the current version.

---

Human-facing entry points: [`README.md`](README.md) to run it,
[`CONTRIBUTING.md`](CONTRIBUTING.md) before a PR, and
[`docs/architecture.md`](docs/architecture.md) for the prose tour.
