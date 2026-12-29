import { describe, expect, test } from "bun:test";
import { boxSeen, paneState, promptInput } from "../../../src/sessions/pane-text.ts";

const SIGNS = "─".repeat(40);
const bottom = SIGNS;
const nameLine = (name: string): string => `${SIGNS} ${name} ─`;
const pane = (name: string, body: string, top = nameLine(name)): string =>
  ["✻ Finished", "", top, `❯ ${body}`, bottom, "  ? for shortcuts"].join("\n");
const GREY = "\x1b[2mTry a suggestion\x1b[0m";

describe("the box reads the same under any session name", () => {
  for (const name of ["Dave", "Ops desk 7", "devd:em"]) {
    test(`name ${name}`, () => {
      expect(promptInput(pane(name, ""))).toEqual({ kind: "empty" });
      expect(promptInput(pane(name, GREY))).toEqual({ kind: "suggestion" });
      expect(promptInput(pane(name, "real draft"))).toEqual({ kind: "typed" });
      expect(paneState(pane(name, ""))).toBe("prompt");
      expect(boxSeen(pane(name, ""))).toBe(true);
    });
  }

  test("a name line with fewer than 20 signs gives no box", () => {
    const top = `${"─".repeat(19)} Dave ─`;
    expect(promptInput(pane("Dave", "", top)).kind).toBe("none");
  });

  test("a name line with no sign after the name gives no box", () => {
    expect(promptInput(pane("Dave", "", `${SIGNS} Dave`)).kind).toBe("none");
    expect(promptInput(pane("Dave", "", `${SIGNS} Dave ─ extra`)).kind).toBe("none");
  });

  test("a draft that holds a copy of the name line gives no box", () => {
    const text = ["✻ Finished", "", nameLine("Dave"), "❯ draft", nameLine("Dave"), bottom].join(
      "\n",
    );
    expect(promptInput(text).kind).toBe("none");
  });
});
