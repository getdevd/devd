import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "roles", "verifier.md"), "utf8").replace(/\s+/g, " ");

describe("verifier.md browser rules", () => {
  test("allows only the card's environment host and its API host", () => {
    expect(text).toContain("--proxy-server=http://127.0.0.1:9");
    expect(text).toContain("the host of the card's named environment");
    expect(text).toContain("the API host that the card names");
    expect(text).toContain("<-loopback>");
    expect(text).toContain("The proxy blocks the rest");
  });

  test("never opens a Google page and checks the guest token", () => {
    expect(text).toContain("Never open a Google page, type a credential or open another host");
    expect(text).toContain("the `localStorage` session key that the card names");
  });

  test("opens production pages without sign-in only", () => {
    expect(text).toContain("On production, open pages as a visitor");
  });
});
