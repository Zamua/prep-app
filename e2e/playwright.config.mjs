import {tmpdir} from "node:os";
import {join} from "node:path";
import {defineConfig} from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.mjs",
  outputDir: join(tmpdir(), "prep-e2e"),
  workers: 1,
  retries: 0,
  timeout: 240_000,
  reporter: "list",
  // Traces and videos would record the sign-in ticket and testing token.
  use: {trace: "off", video: "off", screenshot: "off", actionTimeout: 15_000, navigationTimeout: 15_000},
  expect: {timeout: 15_000},
});
