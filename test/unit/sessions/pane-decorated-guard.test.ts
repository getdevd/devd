import { describe, expect, test } from "bun:test";
import {
  boxDraft,
  boxHolds,
  boxSeen,
  boxText,
  paneBusy,
  paneState,
  promptInput,
} from "../../../src/sessions/pane-text.ts";
import {
  HQ_BOTTOM,
  HQ_CAPTURE_LAYOUT,
  HQ_TOP,
  hqAmbiguousDraft,
  hqPane,
} from "../../helpers/hq-pane-fixture.ts";

describe("captured HQ layout", () => {
  test("recognizes the sanitized captured box and a synthetic empty input", () => {
    expect(HQ_CAPTURE_LAYOUT.split("\n")).toHaveLength(8);
    expect(HQ_TOP.length).toBe(80);
    expect(HQ_BOTTOM.length).toBe(80);
    expect(boxSeen(HQ_CAPTURE_LAYOUT)).toBe(true);
    expect(paneBusy(HQ_CAPTURE_LAYOUT)).toBe(false);
    expect(promptInput(hqPane(""))).toEqual({ kind: "empty" });
    expect(paneState(hqPane(""))).toBe("prompt");
  });

  for (const plainTop of [true, false]) {
    test(`refuses multiple possible boxes within a multiline draft, plain top=${plainTop}`, () => {
      for (const body of [HQ_TOP, `${HQ_BOTTOM}\n${HQ_TOP}`, `${HQ_TOP}\n${HQ_TOP}`]) {
        const draft = `keep my draft\n${body}\n❯ `;
        const text = plainTop ? hqPane(draft).replace(HQ_TOP, HQ_BOTTOM) : hqPane(draft);
        expect(promptInput(text)).toEqual({ kind: "none" });
        expect(paneState(text)).toBe("other");
        expect(boxDraft(text)).toBeNull();
        expect(boxHolds(text, "keep my draft")).toBe(false);
        expect(boxText(text)).toBeNull();
      }
    });
  }
});

describe("ambiguous decorated prompt boxes", () => {
  for (const plainTop of [true, false]) {
    test(`refuses the synthetic multiline draft, plain top=${plainTop}`, () => {
      for (const gap of ["", "\n \n", "neutral continuation\n", "  neutral continuation\n"]) {
        const text = hqAmbiguousDraft(plainTop, gap);
        expect(promptInput(text)).toEqual({ kind: "none" });
        expect(paneState(text)).toBe("other");
        expect(boxSeen(text)).toBe(false);
        expect(boxText(text)).toBeNull();
        expect(boxDraft(text)).toBeNull();
        expect(boxHolds(text, "keep my draft")).toBe(false);
      }
    });
  }

  test.each([
    [true, false],
    [false, true],
    [false, false],
  ])(
    "mixed boxes remain ambiguous with nonblank content, older plain=%s, latest plain=%s",
    (olderPlain, latestPlain) => {
      const older = olderPlain
        ? hqPane("earlier typed text").replace(HQ_TOP, HQ_BOTTOM)
        : hqPane("earlier typed text");
      const latest = latestPlain ? hqPane("").replace(HQ_TOP, HQ_BOTTOM) : hqPane("");
      const text = `${older}\nneutral intervening content\n${latest}`;
      expect(promptInput(text)).toEqual({ kind: "none" });
      expect(paneState(text)).toBe("other");
      expect(boxSeen(text)).toBe(false);
      expect(boxDraft(text)).toBeNull();
    },
  );

  test("plain-only history retains the original prompt controls", () => {
    const plain = (body: string) => hqPane(body).replace(HQ_TOP, HQ_BOTTOM);
    for (const oldDraft of ["", "older typed text"]) {
      const older = plain(oldDraft);
      expect(promptInput(`${older}\n${plain("")}`).kind).toBe("empty");
      expect(paneState(`${older}\n${plain("")}`)).toBe("prompt");
      expect(promptInput(`${older}\n${plain("current typed text")}`).kind).toBe("typed");
      expect(promptInput(`${older}\n${plain("\x1b[2mTry a suggestion\x1b[0m")}`).kind).toBe(
        "suggestion",
      );
      expect(promptInput(`${older}\n${plain("")}\nesc to interrupt`).kind).toBe("none");
      expect(paneBusy(`${older}\n${plain("")}\nesc to interrupt`)).toBe(true);
      expect(promptInput(`${older}\n${plain("")}\nEsc to cancel`).kind).toBe("none");
    }
  });
});
