/** Every store that devd's code opens gets the operator split from the config. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "..", "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

/** The scratch stores of the eval: they send no message, so they take no list. */
const NO_LIST = ["eval/review-run.ts"];

describe("the openers of the store in src", () => {
  const files = sources(SRC).map((f) => ({
    rel: f.slice(SRC.length + 1),
    text: readFileSync(f, "utf8"),
  }));

  test("no file but the store opens it with a bare `Store.open`, which takes no list", () => {
    const bare = files.filter((f) => f.rel !== "core/store.ts" && /\bStore\.open\(/.test(f.text));
    expect(bare.map((f) => f.rel)).toEqual([]);
  });

  test("an opener passes the config, or undefined only in the files that send no message", () => {
    const blind = files.filter((f) => /\bStore\.openAt\([^;]*?,\s*undefined\b/.test(f.text));
    expect(blind.map((f) => f.rel)).toEqual(NO_LIST);
  });
});
