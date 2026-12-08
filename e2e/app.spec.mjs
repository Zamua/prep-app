// One signed-in user's pass through the product: author, study, page,
// suspend, export and re-import, notification settings. No AI is used.
import {auditor} from "./lib/axe.mjs";
import {expect, test} from "./lib/fixtures.mjs";

const COPY = "e2e-roundtrip";
const PAGE_SIZE = 50;
/** Enough for two further pages of the deck's card list. */
const BULK = 110;
const DRAFT = "Agreement among a majority of replicas";

const HAND_MADE = [
  {type: "mcq", prompt: "What is the capital of Japan?", choices: "Tokyo\nOsaka\nKyoto", answer: "Tokyo"},
  {type: "multi", prompt: "Which of these are prime?", choices: "2\n3\n4", answer: "2\n3"},
  {type: "short", prompt: "What does a quorum guarantee?", answer: "Any two quorums share a member."},
  {type: "code", prompt: "Write a function that returns its argument.", answer: "def identity(x):\n    return x", language: "python"},
];
const TOTAL = HAND_MADE.length + BULK;

async function createDeck(page) {
  await page.goto("/decks/new/srs");
  await page.locator('input[name="name"]').fill("e2e cards");
  await page.locator('button[value="empty"]').click();
  // The server picks the deck's slug.
  await page.waitForURL("**/deck/*");
  return new URL(page.url()).pathname.split("/").pop();
}

async function addCard(page, deck, card) {
  await page.goto(`/deck/${deck}/question/new`);
  const form = page.locator("form.deck-new-form");
  await form.locator('select[name="type"]').selectOption(card.type);
  await form.locator('textarea[name="prompt"]').fill(card.prompt);
  await form.locator('textarea[name="choices"]').fill(card.choices ?? "");
  await form.locator('textarea[name="answer"]').fill(card.answer);
  if (card.language) await form.locator('select[name="language"]').selectOption(card.language);
  await form.getByRole("button", {name: "Add card"}).click();
  await page.waitForURL((url) => url.pathname === `/deck/${deck}`);
}

async function importFile(page, kind, deck, file) {
  await page.goto(`/decks/import-${kind}`);
  await page.locator('input[name="name"]').fill(deck);
  await page.locator('input[name="file"]').setInputFiles(file);
  await page.getByRole("button", {name: "Import", exact: true}).click();
}

/** Answers every due card by its type; the order is the scheduler's. */
async function study(page, deck, audit) {
  await page.goto(`/deck/${deck}`);
  await page.getByRole("button", {name: /Begin study session/}).click();
  const root = page.locator("[data-study-root]");
  const seen = [];
  for (let n = 0; n < HAND_MADE.length; n++) {
    const tag = root.locator(".study-head .tag-type");
    await expect(tag).toBeVisible();
    const type = await tag.textContent();
    seen.push(type);
    await audit(page, `study ${type}`);
    if (type === "mcq" || type === "multi") {
      const right = HAND_MADE.find((c) => c.type === type).answer.split("\n");
      for (const choice of right) await root.locator("label.choice", {hasText: choice}).click();
      await root.getByRole("button", {name: "Submit"}).click();
      await expect(root.locator(".verdict-headline")).toHaveText("Right.");
    } else {
      if (type === "short") {
        const saved = page.waitForResponse((r) => r.url().endsWith("/draft") && r.request().method() === "POST");
        await root.locator("textarea").fill(DRAFT);
        await saved;
        await page.reload();
        await expect(root.locator("textarea")).toHaveValue(DRAFT);
      }
      await root.getByRole("button", {name: "I don't know"}).click();
      await expect(root.locator(".verdict-headline")).toHaveText("Not yet.");
    }
    await audit(page, `answered ${type}`);
    await root.getByRole("button", {name: "Next card"}).click();
  }
  await expect(root.getByText("All caught up")).toBeVisible();
  await audit(page, "caught up");
  expect(seen.sort()).toEqual(HAND_MADE.map((c) => c.type).sort());
}

async function pageThroughDeck(page, deck, audit) {
  await page.goto(`/deck/${deck}`);
  const cards = page.locator(".qcards .qcard");
  for (let shown = PAGE_SIZE; shown < TOTAL; shown += PAGE_SIZE) {
    await expect(cards).toHaveCount(shown);
    await page.getByRole("link", {name: `Show ${Math.min(PAGE_SIZE, TOTAL - shown)} more`}).click();
  }
  await expect(cards).toHaveCount(TOTAL);
  await expect(page.locator(".qcards-more")).toHaveCount(0);
  await audit(page, "deck, every page shown");
  const ids = await cards.evaluateAll((els) => els.map((el) => el.dataset.qid));
  expect(new Set(ids).size, "no card listed twice").toBe(TOTAL);
}

async function suspendNewest(page, deck) {
  await page.goto(`/deck/${deck}`);
  const card = page.locator(".qcards .qcard").first();
  const sent = [];
  page.on("request", (r) => r.url().endsWith("/suspend") && sent.push(r));
  const posted = page.waitForResponse((r) => r.url().endsWith("/suspend"));
  await card.getByRole("button", {name: "Suspend this card"}).click();
  await posted;
  await expect(card).toHaveClass(/is-suspended/);
  await page.reload();
  await expect(card).toHaveClass(/is-suspended/);
  expect(sent.length, "one POST per suspend").toBe(1);
}

async function apkgRoundTrip(page, deck, path) {
  await page.goto(`/deck/${deck}/export`);
  const download = page.waitForEvent("download");
  await page.locator('[data-export-url$="/export.apkg"]').click();
  await (await download).saveAs(path);
  await importFile(page, "anki", COPY, path);
  await expect(page.getByText(`${TOTAL} cards added.`)).toBeVisible();
  await page.goto(`/deck/${COPY}`);
  await expect(page.locator(".deck-meta-hero")).toContainText(`${TOTAL} total cards`);
}

/** Every other page the signed-in user can open without AI. */
async function auditPages(page, deck, audit) {
  const paths = [
    "/",
    "/decks/new",
    "/decks/new/srs",
    "/decks/new/trivia",
    "/decks/import-csv",
    "/decks/import-anki",
    "/decks/import-prepdeck",
    `/deck/${deck}`,
    `/deck/${deck}/question/new`,
    `/deck/${deck}/export`,
    `/deck/${deck}/split`,
    `/deck/${deck}/edit-with-ai`,
    "/settings/agent",
    "/settings/srs",
    "/settings/editor",
    "/settings/api",
    "/settings/account",
    "/notify",
    "/notify/log",
  ];
  for (const path of paths) {
    await page.goto(path, {waitUntil: "networkidle"});
    await audit(page, path.replace(deck, "<deck>"));
  }
  await page.goto(`/deck/${deck}`);
  const edit = await page.locator('a.qcard-action[href$="/edit"]').first().getAttribute("href");
  await page.goto(edit, {waitUntil: "networkidle"});
  await audit(page, "/question/<id>/edit");
  // Narrow screens drop the card actions' labels, leaving icons.
  const desktop = page.viewportSize();
  await page.setViewportSize({width: 390, height: 844});
  await page.goto(`/deck/${deck}`, {waitUntil: "networkidle"});
  await audit(page, "/deck/<deck>, narrow");
  await page.setViewportSize(desktop);
}

/** The deck page's dialogs, each opened, checked and left by the keyboard. */
async function auditDialogs(page, deck, audit) {
  await page.goto(`/deck/${deck}`, {waitUntil: "networkidle"});
  const card = page.locator(".qcards .qcard").first();
  // "Improve" needs an AI key, which this account has none of.
  const openers = {
    "card preview": () => card.locator(".qcard-prompt").click(),
    // The overflow menu's link lands here, and the page opens the dialog.
    "delete deck": async () => {
      await page.goto("/");
      await page.goto(`/deck/${deck}#delete`);
    },
  };
  for (const [name, open] of Object.entries(openers)) {
    await open();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await audit(page, `${name} dialog`);
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      // Tabbing past the last control leaves the document, never into the page behind.
      expect(await page.evaluate(() => document.activeElement === document.body || Boolean(document.activeElement.closest("dialog[open]"))), `focus stays in the ${name} dialog`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
}

async function saveNotifyPrefs(page) {
  await page.goto("/notify");
  await page.locator(".notify-mode-option", {hasText: "Daily digest"}).click();
  await page.locator('input[name="digest_time"]').fill("07:00");
  // Shown once the page has given up on, or found, a service worker.
  await page.locator("#save-btn").click();
  await expect(page.locator("#status")).toHaveText("Saved.");
  await page.reload();
  await expect(page.locator('input[name="mode"][value="digest"]')).toBeChecked();
  await expect(page.locator('input[name="digest_time"]')).toHaveValue("07:00");
}

test("a signed-in user's pass through the app", async ({app: {page, problems}}, testInfo) => {
  const {audit, report} = auditor();
  const deck = await test.step("create a deck with a card of each type", async () => {
    const slug = await createDeck(page);
    for (const card of HAND_MADE) await addCard(page, slug, card);
    return slug;
  });
  await test.step("study the four cards", () => study(page, deck, audit));
  await test.step("add enough cards to page", async () => {
    const rows = Array.from({length: BULK}, (_, i) => `short,What is ${i} plus ${i}?,${2 * i}`);
    const csv = {name: "bulk.csv", mimeType: "text/csv", buffer: Buffer.from(["type,prompt,answer", ...rows].join("\n"))};
    await importFile(page, "csv", deck, csv);
    await expect(page.getByText(new RegExp(`${BULK} cards? added`))).toBeVisible();
  });
  await test.step("page through the deck", () => pageThroughDeck(page, deck, audit));
  await test.step("suspend a card", () => suspendNewest(page, deck));
  await test.step("export .apkg and import it again", () => apkgRoundTrip(page, deck, testInfo.outputPath("deck.apkg")));
  await test.step("save notification preferences", () => saveNotifyPrefs(page));

  await test.step("check the other pages", () => auditPages(page, deck, audit));
  await test.step("check the dialogs", () => auditDialogs(page, deck, audit));

  expect.soft(report(), "accessibility findings").toEqual([]);
  expect(problems, "CSP violations, refused requests and page errors").toEqual([]);
});
