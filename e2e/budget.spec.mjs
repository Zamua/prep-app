// The request ceiling, against a server on this machine: no deploy is touched.
import {createServer} from "node:http";
import {expect, test} from "@playwright/test";
import {createBudget} from "./lib/budget.mjs";

const PAGE = '<link rel="stylesheet" href="/static/a.css"><p>hello</p>';

let server, origin, received;

test.beforeAll(async () => {
  server = createServer((request, response) => {
    received.push(request.url);
    const css = request.url.startsWith("/static/");
    response.writeHead(200, {"content-type": css ? "text/css" : "text/html"}).end(css ? "p {}" : PAGE);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.afterAll(() => server.close());
test.beforeEach(() => {
  received = [];
});

const open = async (browser, limit) => {
  const context = await browser.newContext({serviceWorkers: "block"});
  await createBudget(limit).meter(context, origin);
  return {context, page: await context.newPage()};
};

test("a static file reaches the server once", async ({browser}) => {
  const {context, page} = await open(browser, 10);
  for (const path of ["/one", "/two", "/three"]) await page.goto(`${origin}${path}`);
  expect(received.filter((url) => url === "/static/a.css")).toHaveLength(1);
  await context.close();
});

test("passing the ceiling ends the run and names it", async ({browser}) => {
  // Two pages and their one stylesheet fit; the third page does not.
  const {page} = await open(browser, 3);
  await page.goto(`${origin}/one`);
  await page.goto(`${origin}/two`);
  await expect(page.goto(`${origin}/three`)).rejects.toThrow();
  expect(received).not.toContain("/three");
  // Whatever the run does next fails with the reason.
  await expect(page.goto(`${origin}/four`)).rejects.toThrow("request budget of 3 spent");
});
