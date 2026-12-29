import { describe, expect, test } from "bun:test";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";

describe("typeIntoRow", () => {
  test.each([
    ["a newline", "devd: line one\nline two"],
    ["400 characters", "a".repeat(400)],
  ])("refuses %s before any runner call", async (_n, text) => {
    const boom = () => {
      throw new Error("no runner call");
    };
    // biome-ignore lint/suspicious/noExplicitAny: a stub that must never be called
    const stub: any = new Proxy({}, { get: boom });
    // biome-ignore lint/suspicious/noExplicitAny: the row is never read
    const row: any = {};
    expect(await typeIntoRow(stub, stub, stub, row, [], [], text)).toEqual({
      refused: "text is not a short pointer",
    });
  });
});
