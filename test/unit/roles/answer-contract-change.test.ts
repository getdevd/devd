/** The TL reference bullet that carries an answer's decision into the card body first. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const TRIGGER = "allow a change that a numbered criterion forbids or no criterion covers";
const PARTS: string[] = [
  "devd card edit <id> --body-file <f> --project <p>",
  "devd review spec <f> --card <id> --project <p>",
  "devd card move <id> ready --project <p>",
  "devd card show <id> --body --project <p>",
  "devd answer <msg-id> <text>",
];

function bulletOf(text: string): string {
  return text.split("\n").find((l) => l.includes(TRIGGER)) ?? "";
}

const text = readFileSync(join(REPO_ROOT, "roles/tl-reference.md"), "utf8");

/** Index of each numbered step "(n) ..." in the bullet. */
function steps(b: string): string[] {
  return b.split(/\(\d\) /).slice(1);
}

describe("answer that changes a contract", () => {
  const bullet = bulletOf(text);

  test("bullet exists with each command in full form, in order, answer last", () => {
    expect(bullet).not.toBe("");
    const pos = PARTS.map((p) => bullet.indexOf(p));
    for (const [i, p] of pos.entries()) expect(p, PARTS[i]).toBeGreaterThan(-1);
    expect([...pos].sort((a, b) => a - b)).toEqual(pos);
    expect(bullet.lastIndexOf("devd answer")).toBe(bullet.indexOf("devd answer <msg-id> <text>"));
    expect(bullet).toContain("Decided line");
  });

  test("a passed review is required before the move and the answer", () => {
    const s = steps(bullet);
    expect(s[2] ?? "").toContain("VERDICT: PASS");
    expect(s[2] ?? "").toContain("go on only after `VERDICT: PASS`");
    expect(s[2] ?? "").toContain("leave the card and the answer alone");
    expect(s[2] ?? "").toContain("run the edit again and review again");
  });

  test("readback checks the Decided line and contradiction", () => {
    const s = steps(bullet);
    expect(s[4] ?? "").toContain("Decided line");
    expect(s[4] ?? "").toContain("no contradicting criterion");
  });

  test("plain answers need no body edit", () => {
    expect(bullet).toContain(
      "An answer that changes no criterion and allows no new change (a fact, a path, a command) needs no edit",
    );
  });

  test("the Engineer is told to reply with decided-by", () => {
    expect(bullet).toContain("`devd review reply --decided-by <D id>`");
  });

  test("replay: readback and Decided-line steps stand before the answer step", () => {
    const s = steps(bullet);
    const idx = (needle: string) => s.findIndex((x) => x.includes(needle));
    const decided = idx("Decided line `D<n>`");
    const readback = idx("devd card show");
    const answer = idx("devd answer");
    expect(decided).toBeGreaterThan(-1);
    expect(readback).toBeGreaterThan(decided);
    expect(answer).toBeGreaterThan(readback);
    expect(answer).toBe(s.length - 1);
    expect(s[readback] ?? "").toMatch(/Decided line/);
    expect(s[readback] ?? "").toContain("no contradicting criterion");
    expect(s[0] ?? "").toContain("new criterion text and a Decided line `D<n>`");
    expect(idx("devd card edit")).toBeGreaterThan(0);
    expect(s[s.length - 1] ?? "").toContain("naming the D-id");
  });

  test("roles/tl.md stays within its size pin", () => {
    expect(readFileSync(join(REPO_ROOT, "roles/tl.md"), "utf8").length).toBeLessThanOrEqual(9300);
  });
});
