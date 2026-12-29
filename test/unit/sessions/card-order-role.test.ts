/**
 * The card order guidance block: it is in roles/em.md, roles/tl-reference.md (which the TL reads
 * on a pointer line in roles/tl.md) and the EM prompt, and not in the Engineer's. The block is
 * read inside each test and asserted on first, so a base without it fails by assertion.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const file = (name: string): string => readFileSync(join(REPO_ROOT, "roles", name), "utf8");
const prompt = (role: "em" | "tl" | "engineer"): string =>
  readFileSync(writeRolePrompt(tempDir(), role, "ask"), "utf8");
/** The shared source, loaded in the test so a base without it fails by assertion. */
const source = async () => {
  const mod = await import("../../../src/sessions/card-order.ts").catch(() => null);
  expect(mod?.CARD_ORDER).toBeDefined();
  expect(mod?.CARD_ORDER).toContain("devd card next");
  return { block: mod?.CARD_ORDER ?? "", pointer: mod?.CARD_ORDER_POINTER ?? "" };
};

describe("the card order guidance block", () => {
  test("states the pin list, rank.keys, the clear and the after-release example", async () => {
    const sentences = (await source()).block.replace(/\s+/g, " ").split(/(?<=\.) /);
    const has = (...parts: string[]) => sentences.some((s) => parts.every((p) => s.includes(p)));
    expect(has("named cards first", "`devd card next <id>...`")).toBe(true);
    expect(has("`rank.keys` sets the whole order")).toBe(true);
    expect(has("`devd card next --clear`", "pinned work is done")).toBe(true);
    expect(
      has("after a release", "pin the open bugs", "`rank.keys`", "`bug` before `milestone`"),
    ).toBe(true);
  });

  test("is in roles/em-reference.md byte for byte, and roles/tl-reference.md holds the same rule once", async () => {
    const { block: b } = await source();
    expect(file("em-reference.md")).toContain(b);
    const bullets = file("tl-reference.md")
      .split("\n")
      .filter((l) => l.startsWith("- To put named cards first"));
    expect(bullets).toHaveLength(1);
    for (const part of [
      "`devd card next <id>...`",
      "`devd card next --clear`",
      "`rank.keys` sets the whole order",
      "put `bug` before `milestone`",
      "Why:",
    ])
      expect(bullets[0]).toContain(part);
  });

  test("the EM role holds one pointer line to the reference and not the block", async () => {
    const { block: b } = await source();
    const pointers = file("em.md")
      .split("\n")
      .filter((l) => l.startsWith("- Card order:"));
    expect(pointers).toHaveLength(1);
    expect(pointers[0]).toContain("roles/em-reference.md");
    expect(file("em.md")).not.toContain(b);
    expect(prompt("em")).not.toContain(b);
    expect(prompt("em")).not.toContain("devd card next");
  });

  test("the TL texts point to the reference and do not carry the block", async () => {
    const { block: b } = await source();
    expect(file("tl.md")).toContain("EM order via `devd card next`");
    expect(file("tl.md")).toContain("For eligible choices read roles/tl-reference.md");
    expect(file("tl.md")).not.toContain(b);
    expect(prompt("tl")).not.toContain(b);
  });

  test("is not in the Engineer prompt", async () => {
    const { block: b, pointer } = await source();
    expect(prompt("engineer")).not.toContain(b);
    expect(prompt("engineer")).not.toContain("devd card next");
    expect(prompt("engineer")).not.toContain(pointer);
  });
});
