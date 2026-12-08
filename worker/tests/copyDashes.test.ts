import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TEMPLATES, walk } from "../scripts/build.mjs";

// The character itself, and the ways to spell it.
const EM_DASH = new RegExp(`${String.fromCharCode(0x2014)}|&mdash;|&#8212;|&#x2014;|\\u2014`, "i");
const COMMENT = /\{#[\s\S]*?#\}|<!--[\s\S]*?-->/g;

// Text a client or a model reads. These files are held free of it altogether.
const WORKER = join(__dirname, "..");
const TEXT_SOURCES = [
  "runtime/openapi.json",
  ...["app/api", "app/instant", "app/jobs", "app/trivia"].flatMap((dir) => walk(join(WORKER, dir)).map((name: string) => `${dir}/${name}`)),
];

describe("API docs, MCP descriptions and prompts", () => {
  it.each(TEXT_SOURCES)("%s has no em dash", (file) => {
    const found = readFileSync(join(WORKER, file), "utf8")
      .split("\n")
      .flatMap((line, i) => (EM_DASH.test(line) ? [`${i + 1}: ${line.trim()}`] : []));
    expect(found).toEqual([]);
  });
});

describe("template copy", () => {
  it("has no em dash outside comments", () => {
    const found = walk(TEMPLATES)
      .filter((name: string) => name.endsWith(".html"))
      .flatMap((name: string) =>
        readFileSync(join(TEMPLATES, name), "utf8")
          .replace(COMMENT, (comment) => comment.replace(/[^\n]/g, ""))
          .split("\n")
          .flatMap((line, i) => (EM_DASH.test(line) ? [`${name}:${i + 1}: ${line.trim()}`] : [])),
      );
    expect(found).toEqual([]);
  });
});
