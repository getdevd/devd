import { describe, expect, test } from "bun:test";
import {
  cardEdit,
  configCommand,
  formatRefusal,
  NONE,
  type Refusal,
  refusal,
} from "../../../src/core/refusal.ts";

const base = { cause: "t.x", remedy: NONE } satisfies Pick<Refusal, "cause" | "remedy">;

describe("formatRefusal", () => {
  test("joins the code, detail, valid and next with one period after the detail", () => {
    expect(
      formatRefusal({ ...base, code: "x", detail: "it broke.", valid: "a", next: "run b" }),
    ).toBe("x: it broke. Valid: a. Next: run b");
  });

  test("adds a period when the detail has none", () => {
    expect(
      formatRefusal({ ...base, code: "x", detail: "it broke", valid: "a", next: "run b" }),
    ).toBe("x: it broke. Valid: a. Next: run b");
  });

  test("strips only one trailing period", () => {
    expect(
      formatRefusal({ ...base, code: "x", detail: "it broke..", valid: "a", next: "run b" }),
    ).toBe("x: it broke.. Valid: a. Next: run b");
  });
});

describe("refusal", () => {
  const table = {
    plain: { cause: "t.plain", remedy: NONE, valid: "a", next: "run b" },
    card: {
      cause: "t.card",
      remedy: NONE,
      valid: "c",
      next: (at: { card?: string }) => `run d ${at.card}`,
    },
    noValid: { cause: "t.v", remedy: NONE, valid: "", next: "run b" },
    noNext: { cause: "t.n", remedy: NONE, valid: "a", next: "  " },
    noFnNext: { cause: "t.f", remedy: NONE, valid: "a", next: () => "" },
    noCause: { cause: " ", remedy: NONE, valid: "a", next: "run b" },
    emptyEdit: { cause: "t.e", remedy: cardEdit(""), valid: "a", next: "run b" },
    emptyCmd: { cause: "t.c", remedy: configCommand(" "), valid: "a", next: "run b" },
    edit: { cause: "t.ed", remedy: cardEdit("add Repo: x"), valid: "a", next: "run b" },
  };

  test("builds the whole refusal from a row, with a next that names the card", () => {
    expect(refusal(table, "plain", "x", {})).toEqual({
      code: "plain",
      cause: "t.plain",
      remedy: NONE,
      detail: "x",
      valid: "a",
      next: "run b",
    });
    expect(refusal(table, "card", "x", { card: "A-1" }).next).toBe("run d A-1");
  });

  test("a row with a blank valid or next throws", () => {
    expect(() => refusal(table, "noValid", "x", {})).toThrow("noValid");
    expect(() => refusal(table, "noNext", "x", {})).toThrow("noNext");
    expect(() => refusal(table, "noFnNext", "x", {})).toThrow("noFnNext");
  });

  test("a row has a cause and a remedy; an empty edit or command throws", () => {
    expect(refusal(table, "edit", "x", {}).remedy).toEqual({
      kind: "card-edit",
      text: "add Repo: x",
    });
    expect(() => refusal(table, "noCause", "x", {})).toThrow("noCause");
    expect(() => refusal(table, "emptyEdit", "x", {})).toThrow("emptyEdit");
    expect(() => refusal(table, "emptyCmd", "x", {})).toThrow("emptyCmd");
  });
});
