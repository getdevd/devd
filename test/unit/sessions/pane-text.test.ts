import { describe, expect, test } from "bun:test";

async function paneState(text: string): Promise<string | undefined> {
  const mod = await import("../../../src/sessions/pane-text.ts").catch(() => null);
  expect(mod?.paneState).toBeDefined();
  return mod?.paneState(text);
}

const R = "─".repeat(40);
const lines = (...l: string[]): string => l.join("\n");
const SPIN = "· Swirling… (8s)";

const rows: [string, string, "prompt" | "dialog" | "other"][] = [
  [
    "empty box with footer",
    lines("done", "", R, "❯ ", R, ...[1, 2, 3, 4, 5, 6].map((n) => `  footer ${n}`)),
    "prompt",
  ],
  [
    "spinner with tip",
    lines("· Swirling… (8s · ↓ 258 tokens)", "  ⎿  Tip: run tests", "", R, "❯ ", R, "  footer"),
    "other",
  ],
  ["typed text", lines("", R, "❯ fix it", R), "other"],
  ["no bottom rule", lines("", R, "❯ "), "other"],
  [
    "dialog without rules",
    lines(
      "Quick safety check",
      "❯ 1. Yes, proceed",
      "  2. No, exit",
      "Enter to confirm · Esc to cancel",
    ),
    "dialog",
  ],
  ["Esc text above box", lines("the docs say Esc to cancel", R, "❯ ", R), "prompt"],
  ["dialog after bare caret", lines(R, "❯", R, "Enter to confirm · Esc to cancel"), "dialog"],
  ["last box is typed", lines(R, "❯ ", R, "", R, "❯ x", R), "other"],
  ["last box is empty", lines(R, "❯ x", R, "", R, "❯ ", R), "prompt"],
  ["one empty line", lines(""), "other"],
  ["blank lines", lines("", "  ", ""), "other"],
  [
    "spinner then dialog",
    lines(SPIN, "Quick safety check", "Enter to confirm · Esc to cancel"),
    "dialog",
  ],
  [
    "dialog line after empty box",
    lines(SPIN, "", R, "❯ ", R, "Enter to confirm · Esc to cancel"),
    "dialog",
  ],
  ["caret line without rules", lines(R, "❯ ", R, "❯ later"), "prompt"],
  ["minutes spinner", lines("· Thinking… (2m 5s)", "a", "b", R, "❯ ", R), "other"],
  ["hours spinner", lines("· Thinking… (1h)", "a", "b", R, "❯ ", R), "other"],
  ["bad unit", lines("· Thinking… (8x)", "a", "b", R, "❯ ", R), "prompt"],
  ["pattern inside longer line", lines("note: …  (3s", "a", "b", R, "❯ ", R), "other"],
  ["nbsp in dialog line", lines(R, "❯ ", R, "Esc to cancel"), "dialog"],
  ["nbsp around caret", lines("", R, "  ❯ ", R), "prompt"],
  ["dialog line both sides", lines("Esc to cancel", R, "❯ ", R, "Esc to cancel"), "dialog"],
  ["dialog line before typed box", lines("Esc to cancel", R, "❯ x", R), "other"],
  ["char before top rule", lines("", `x${R}`, "❯ ", R), "other"],
  ["char after top rule", lines("", `${R}x`, "❯ ", R), "other"],
  ["char before bottom rule", lines("", R, "❯ ", `x${R}`), "other"],
  ["char after bottom rule", lines("", R, "❯ ", `${R}x`), "other"],
  ["spinner without ellipsis", lines("· Swirling (8s)", "a", "b", R, "❯ ", R), "prompt"],
  ["spinner below the box", lines(R, "❯ ", R, SPIN), "prompt"],
  ["dialog marker on the box line", lines(R, "❯ Esc to cancel", R), "dialog"],
  ["dialog line after typed box", lines(R, "❯ x", R, "Esc to cancel"), "dialog"],
];

describe("paneState table", () => {
  for (const [name, text, want] of rows) {
    test(name, async () => expect(await paneState(text)).toBe(want));
  }
});

describe("paneState boundaries", () => {
  const dashes = (n: number): string => "─".repeat(n);
  test("19 dashes is not a rule", async () =>
    expect(await paneState(lines("", dashes(19), "❯ ", dashes(19)))).toBe("other"));
  test("20 dashes is a rule", async () =>
    expect(await paneState(lines("", dashes(20), "❯ ", dashes(20)))).toBe("prompt"));
  test("21 dashes is a rule", async () =>
    expect(await paneState(lines("", dashes(21), "❯ ", dashes(21)))).toBe("prompt"));
  test("padded rules", async () => {
    const rule = `  ${dashes(20)}  `;
    expect(await paneState(lines("", rule, "❯ ", rule))).toBe("prompt");
  });
  test("no rule above", async () => expect(await paneState(lines("❯ ", R))).toBe("other"));
  test("box before the last dialog line", async () =>
    expect(await paneState(lines(R, "❯ ", R, "Esc to cancel", "❯ later"))).toBe("dialog"));
  for (const d of [1, 2, 3, 4, 5, 6]) {
    test(`spinner at distance ${d}`, async () =>
      expect(await paneState(lines(SPIN, ...Array(d - 1).fill("x"), R, "❯ ", R))).toBe("other"));
  }
  test("spinner at distance 7", async () =>
    expect(await paneState(lines(SPIN, "a", "b", "c", "d", "e", "f", R, "❯ ", R))).toBe("prompt"));
});

import {
  BYPASS_BUSY,
  boxOf,
  COLOUR,
  DIALOG,
  DIM_RUN,
  DIM_WORDS,
  EMPTY,
  ESC,
  ESC_UPPER,
  IDLE_DONE,
  MIXED,
  RULE,
  SPINNER,
  STREAMING,
  stripSgr,
  TYPED,
} from "../../helpers/pane-fixtures.ts";

async function mod() {
  const m = await import("../../../src/sessions/pane-text.ts").catch(() => null);
  expect(m?.promptInput).toBeDefined();
  expect(m?.boxHolds).toBeDefined();
  expect(m?.boxSeen).toBeDefined();
  if (m === null) throw new Error("no pane-text module");
  return m;
}

const strip = stripSgr;
const kindOf = async (text: string) => (await mod()).promptInput(text).kind;

describe("promptInput", () => {
  test("EMPTY is empty", async () => expect(await kindOf(EMPTY)).toBe("empty"));
  test.each([
    ["DIM_WORDS", DIM_WORDS],
    ["DIM_RUN", DIM_RUN],
  ])("%s is a suggestion", async (_n, pane) => expect(await kindOf(pane)).toBe("suggestion"));
  test.each([
    ["TYPED", TYPED],
    ["MIXED", MIXED],
    ["COLOUR", COLOUR],
  ])("%s is typed", async (_n, pane) => expect(await kindOf(pane)).toBe("typed"));

  const twoLines = ["", RULE, "❯ first", "second", RULE].join("\n");
  test.each([
    ["a two-line input is typed, as every non-dim character is a draft (was none)", twoLines],
    [
      "an older empty box then a multi-line draft is typed, as every non-dim character is a draft (was none)",
      `${EMPTY}\n${twoLines}`,
    ],
  ])("%s", async (_n, pane) => expect(await kindOf(pane)).toBe("typed"));
  const dimSpinner = `${SPINNER.split("\n").slice(0, 1).join("\n")}\n${DIM_RUN}`;
  test.each([
    ["SPINNER", SPINNER],
    ["DIALOG", DIALOG],
    ["no box", "just text\nmore"],
    ["SPINNER with a dim suggestion", dimSpinner],
  ])("%s is none", async (_n, pane) => expect(await kindOf(pane)).toBe("none"));

  const sgr: [string, string, "suggestion" | "typed"][] = [
    ["0;2", `${ESC}[0;2mfoo`, "suggestion"],
    ["2;0", `${ESC}[2;0mfoo`, "typed"],
    ["1;2", `${ESC}[1;2mfoo`, "suggestion"],
    ["2;38;5;246", `${ESC}[2;38;5;246mfoo`, "suggestion"],
    ["38;5;2", `${ESC}[38;5;2mfoo`, "typed"],
    ["38:5:2", `${ESC}[38:5:2mfoo`, "typed"],
    ["2 then 22", `${ESC}[2m${ESC}[22mfoo`, "typed"],
    ["2 then empty", `${ESC}[2m${ESC}[mfoo`, "typed"],
  ];
  test.each(sgr)("SGR %s", async (_n, styled, want) =>
    expect(await kindOf(boxOf(styled))).toBe(want),
  );
});

describe("plain-text readers are unchanged by the styled helpers", () => {
  test("stripped DIM_WORDS is other, stripped EMPTY is prompt", async () => {
    expect(await paneState(strip(DIM_WORDS))).toBe("other");
    expect(await paneState(strip(EMPTY))).toBe("prompt");
  });
});

describe("boxHolds and boxSeen", () => {
  const holds = async (pane: string, text: string) => (await mod()).boxHolds(pane, text);
  const seen = async (pane: string) => (await mod()).boxSeen(pane);
  test("typed text in the box", async () => {
    expect(await holds(TYPED, "hello typed text")).toBe(true);
    const wrapped = ["", RULE, `${ESC}[39m❯ hello typed`, "text", RULE].join("\n");
    expect(await holds(wrapped, "hello typed text")).toBe(true);
  });
  test.each([
    ["an echo above the rules", `❯ hello typed text\n${EMPTY}`, "hello typed text"],
    ["an empty box", EMPTY, "hello"],
    ["a dim suggestion that equals the text", DIM_RUN, 'Try "fix typecheck errors"'],
    [
      "a dim suggestion that shares the first 30 characters",
      boxOf(`${ESC}[2m${"a".repeat(30)}bbbb${ESC}[0m`),
      `${"a".repeat(30)}cccc`,
    ],
    ["fewer than two rules", `${RULE}\n❯ hello`, "hello"],
    ["a spinner pane without the text", SPINNER, "hello"],
    ["a dialog pane without the text", DIALOG, "hello"],
  ])("does not hold: %s", async (_n, pane, text) => expect(await holds(pane, text)).toBe(false));

  test("boxSeen", async () => {
    for (const p of [EMPTY, DIM_WORDS, TYPED, SPINNER]) expect(await seen(p)).toBe(true);
    expect(await seen(DIALOG)).toBe(false);
    expect(await seen("no box here")).toBe(false);
    const above = ["Enter to confirm · Esc to cancel", RULE, "❯ first line", "second line", RULE];
    expect(await seen(above.join("\n"))).toBe(true);
    // A retained input of two lines still shows both rules and the mark.
    expect(await seen(["", RULE, "❯ first line", "second line", RULE].join("\n"))).toBe(true);
    expect(await seen(["still typing", "more input", RULE].join("\n"))).toBe(false);
  });
});

describe("paneBusy", () => {
  const busy = async (pane: string) => {
    const m = await import("../../../src/sessions/pane-text.ts").catch(() => null);
    expect(m?.paneBusy).toBeDefined();
    return m?.paneBusy(pane);
  };
  const R80 = "─".repeat(80);
  const withFooter = (...footer: string[]) => ["answer", R80, "❯ ", R80, ...footer].join("\n");
  const styledFooter = `${ESC}[2m  ⏵⏵ bypass permissions on · ${ESC}[0m${ESC}[2mesc${ESC}[0m to interrupt`;

  test.each([
    ["STREAMING", STREAMING],
    ["BYPASS_BUSY", BYPASS_BUSY],
    ["ESC_UPPER", ESC_UPPER],
    ["SGR codes around the footer words", withFooter(`${ESC}[1mesc to interrupt${ESC}[0m`)],
    [
      "the 3rd non-empty line, blanks between",
      withFooter("", "one", "", "two", "", "esc to interrupt"),
    ],
  ])("busy: %s", async (_n, pane) => expect(await busy(pane)).toBe(true));

  test.each([
    ["IDLE_DONE", IDLE_DONE],
    ["the 4th non-empty line", withFooter("one", "two", "three", "esc to interrupt")],
    ["no box", "esc to interrupt"],
    [
      "words only above the box",
      ["press esc to interrupt", R80, "❯ ", R80, "  ? for shortcuts"].join("\n"),
    ],
    ["no line below the bottom rule", ["answer", R80, "❯ ", R80].join("\n")],
  ])("not busy: %s", async (_n, pane) => expect(await busy(pane)).toBe(false));

  test("the footer words split by styles are not matched as one run", async () => {
    expect(await busy(withFooter(styledFooter))).toBe(true);
  });

  test("paneState and promptInput treat a busy pane as not at the prompt", async () => {
    expect(await paneState(STREAMING)).toBe("other");
    expect(await paneState(IDLE_DONE)).toBe("prompt");
    expect((await mod()).promptInput(STREAMING)).toEqual({ kind: "none" });
    expect((await mod()).promptInput(IDLE_DONE)).toEqual({ kind: "empty" });
  });
});

describe("boxText", () => {
  const text = async (pane: string) => {
    const m = await import("../../../src/sessions/pane-text.ts").catch(() => null);
    expect(m?.boxText).toBeDefined();
    return m?.boxText(pane);
  };
  test("the typed text alone, around a dim suggestion", async () => {
    expect(await text(TYPED)).toBe("hello typed text");
    expect(await text(boxOf(`hello ${ESC}[2msuggested${ESC}[0m`))).toBe("hello");
    expect(await text(EMPTY)).toBe("");
  });
  test("wrapped text is one line", async () => {
    const wrapped = ["", RULE, `${ESC}[39m❯ hello typed`, "  text", RULE].join("\n");
    expect(await text(wrapped)).toBe("hello typed text");
  });
  test("a mark at the start of a continuation line is kept", async () => {
    const pane = ["", RULE, "❯ first", "❯ second", RULE].join("\n");
    expect(await text(pane)).toBe("first ❯ second");
  });
  test("no box is null", async () => {
    expect(await text("no box here")).toBeNull();
    expect(await text(DIALOG)).toBeNull();
  });
});

describe("paneBusy with wrapped input", () => {
  test("a box of two input lines is busy with the footer words under it", async () => {
    const m = await import("../../../src/sessions/pane-text.ts").catch(() => null);
    expect(m?.paneBusy).toBeDefined();
    const R80 = "─".repeat(80);
    const wrapped = (footer: string) => ["", R80, "❯ aaa", "  bbb", R80, footer].join("\n");
    expect(m?.paneBusy(wrapped("  esc to interrupt"))).toBe(true);
    expect(m?.paneBusy(wrapped("  ? for shortcuts"))).toBe(false);
  });

  test("an older idle single-line box does not hide the newer wrapped busy one", async () => {
    const m = await import("../../../src/sessions/pane-text.ts").catch(() => null);
    expect(m?.paneBusy).toBeDefined();
    const R80 = "─".repeat(80);
    const pane = [R80, "❯ ", R80, "  ? for shortcuts", "more", R80, "❯ aaa", "  bbb", R80]
      .concat("  esc to interrupt")
      .join("\n");
    expect(m?.paneBusy(pane)).toBe(true);
  });
});

describe("synthetic styled decorated box", () => {
  const top = `${"─".repeat(40)} devd:em ─`;
  const bottom = "─".repeat(40);
  const pane = (body: string, footer = "  ? for shortcuts") =>
    ["✻ Finished", "", top, `❯ ${body}`, bottom, footer].join("\n");

  test("recognizes an idle box and preserves styled draft distinctions", async () => {
    const m = await mod();
    expect(m.paneState(pane(""))).toBe("prompt");
    expect(m.promptInput(pane(""))).toEqual({ kind: "empty" });
    expect(m.promptInput(pane("\x1b[2mTry a suggestion\x1b[0m"))).toEqual({ kind: "suggestion" });
    expect(m.promptInput(pane("real draft"))).toEqual({ kind: "typed" });
    expect(m.boxSeen(pane("real draft"))).toBe(true);
    expect(m.boxDraft(pane("real draft"))).toBe("real draft");
  });

  test("accepts sessionName labels without narrowing nonempty project names", async () => {
    const m = await mod();
    const { sessionName } = await import("../../../src/sessions/runner.ts");
    for (const name of ["my project", "組/開発", "team:service@v2+next", " "]) {
      const border = `${bottom} devd:${sessionName({ role: "tl", project: name })} ─`;
      expect(m.promptInput(pane("").replace(top, border)).kind).toBe("empty");
      expect(m.promptInput(pane("real draft").replace(top, border)).kind).toBe("typed");
    }
    const { LinearId } = await import("../../../src/core/ids.ts");
    const label = sessionName({ role: "engineer", card: LinearId.parse("MOX-2007") });
    expect(m.promptInput(pane("").replace(top, `${bottom} devd:${label} ─`)).kind).toBe("empty");
  });

  test("refuses busy, dialog and malformed panes", async () => {
    const m = await mod();
    expect(m.promptInput(pane("", "esc to interrupt")).kind).toBe("none");
    expect(m.paneBusy(pane("", "esc to interrupt"))).toBe(true);
    expect(m.promptInput(`${pane("")}\nEsc to cancel`).kind).toBe("none");
    expect(m.promptInput(pane("").replace(top, `${"─".repeat(19)} devd:em ─`)).kind).toBe("none");
    expect(m.promptInput(pane("").replace(`\n${bottom}\n`, `\n${"─".repeat(19)}\n`)).kind).toBe(
      "none",
    );
    for (const bad of [`${bottom} devd:em`, `${bottom}devd:em ─`, `${bottom} devd:em ─ extra`])
      expect(m.promptInput(pane("").replace(top, bad)).kind).toBe("none");
    expect(m.promptInput(pane("").replace(`\n${bottom}\n`, `\n${top}\n`)).kind).toBe("none");
  });
});

describe("Codex composer in the shared typing checks", () => {
  const mark = "\u001b[1m›\u001b[0m ";
  const suggestion = "\u001b[2mAsk Codex to do anything";
  const footer = "  GPT-6.1-Sol default · /worktrees/trial · M66_BIND_PROOF";
  const history = "\u001b[1m\u001b[38;5;255m\u001b[48;5;238m› M66_BIND_PROOF";

  test("recognizes a dim suggestion, an exact pointer echo, and a busy turn", async () => {
    const { paneForTyping, promptInput, boxText, paneBusy } = await import(
      "../../../src/sessions/pane-text.ts"
    );
    const pointer = "devd: new message 66124 from tl:trial; run devd inbox";
    const pane = (input: string, ...tail: string[]) =>
      paneForTyping(lines(history, input, "", footer, ...tail), "codex");
    expect(promptInput(pane(mark + suggestion)).kind).toBe("suggestion");
    expect(boxText(pane(mark + pointer))).toBe(pointer);
    expect(
      paneBusy(
        paneForTyping(
          lines(history, "◦ Working (0s • esc to interrupt)", "", mark + suggestion, footer),
          "codex",
        ),
      ),
    ).toBe(true);
    expect(promptInput(pane(mark + suggestion, "Hooks need review")).kind).toBe("none");
    expect(promptInput(paneForTyping(lines(history, footer), "codex")).kind).toBe("none");
  });
  test("a footer wrapped onto a second line still shows the composer", async () => {
    const { paneForTyping, promptInput, boxText } = await import(
      "../../../src/sessions/pane-text.ts"
    );
    const pointer = "devd: new message 1 from owner; run devd inbox";
    const wrapped = (...tail: string[]) =>
      paneForTyping(
        lines(history, mark + pointer, "", `${footer} · Wait for  `, "  instructions", ...tail),
        "codex",
      );
    expect(boxText(wrapped())).toBe(pointer);
    expect(promptInput(wrapped("  ← for agents · ? for shortcuts")).kind).toBe("typed");
    // A dialog under the wrapped footer still hides the composer.
    expect(promptInput(wrapped("Hooks need review")).kind).toBe("none");
    expect(promptInput(wrapped("  /model  choose a model")).kind).toBe("none");
  });
});
