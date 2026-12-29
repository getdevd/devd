import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

async function load(): Promise<(text: string) => boolean> {
  const mod = await import("../../../src/messages/typable.ts").catch(() => null);
  expect(mod?.typableText).toBeDefined();
  return mod?.typableText ?? (() => false);
}

type Row = { tag: string; text: string; want: boolean };

const T = '-n it\'s "a" $HOME `x` é ✓ 日本';

const rows: Row[] = [];
for (const text of [
  "",
  "   ",
  " ",
  "\u00a0",
  "\u00a0",
  "\u2000",
  "\ufeff",
  "    ",
  "\u00a0\u2000\u3000\ufeff\u00a0",
]) {
  rows.push({ tag: "blank", text, want: false });
}
const controls = [...Array.from({ length: 0x20 }, (_, i) => i), 0x7f];
for (const code of controls) {
  const c = String.fromCharCode(code);
  for (const text of [`${c}ab`, `a${c}b`, `ab${c}`])
    rows.push({ tag: "control", text, want: false });
}
for (const text of [
  "a\ud800b",
  "a\udc00b",
  "\ud800",
  "\udc00",
  "\ud800ab",
  "ab\ud800",
  "\udc00ab",
  "ab\udc00",
  "\ud800\ud800",
  "\udc00\udc00",
  "\udc00\ud800",
  "😀\ud800",
]) {
  rows.push({ tag: "wellformed", text, want: false });
}
for (const text of ["a", " a ", "a b", "a\u00a0b", "a😀b", T, "\u0080", "\\"]) {
  rows.push({ tag: "allowed", text, want: true });
}
for (const text of [";", "|", "&", "<", ">", "{", "}", "[", "]", "*", "?", "~", "#", "!"]) {
  rows.push({ tag: "allowed", text, want: true });
}

describe("typableText table", () => {
  test("has the expected number of rows", async () => {
    expect(rows.filter((r) => r.tag === "control")).toHaveLength(99);
  });
  for (const row of rows) {
    test(`${row.tag}: ${JSON.stringify(row.text)} is ${row.want}`, async () => {
      const typableText = await load();
      expect(typableText(row.text)).toBe(row.want);
    });
  }
});

const W: number[] = [
  ...range(0x9, 0xd),
  0x20,
  0xa0,
  0x1680,
  ...range(0x2000, 0x200a),
  0x2028,
  0x2029,
  0x202f,
  0x205f,
  0x3000,
  0xfeff,
];

function range(a: number, b: number): number[] {
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

const ws = W.map((c) => String.fromCodePoint(c));

describe("whitespace set", () => {
  test("W equals the trim whitespace set", async () => {
    const found: number[] = [];
    for (let c = 0; c <= 0xffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      if (String.fromCodePoint(c).trim() === "") found.push(c);
    }
    expect(found).toEqual(W);
  });

  test("repeats of one member are blank", async () => {
    const typableText = await load();
    const counts = [...range(1, 64), 65, 128, 4096];
    for (const c of ws) for (const n of counts) expect(typableText(c.repeat(n))).toBe(false);
  });

  test("all members in order, repeated, are blank", async () => {
    const typableText = await load();
    for (const n of [1, 2, 65, 1000]) expect(typableText(ws.join("").repeat(n))).toBe(false);
  });

  test("text between long runs of whitespace is typable", async () => {
    const typableText = await load();
    for (const code of W) {
      const c = String.fromCodePoint(code);
      // control members of W (U+0009 to U+000D) are never typable
      expect(typableText(`${c.repeat(4096)}a${c.repeat(4096)}`)).toBe(code >= 0x20);
    }
    const mixed = ws
      .join("")
      .repeat(4096 / ws.length + 1)
      .slice(0, 4096);
    expect(typableText(`${mixed}a${mixed}`)).toBe(false);
  });

  test("pairs and triples are blank", async () => {
    const typableText = await load();
    for (const x of ws)
      for (const y of ws) {
        expect(typableText(x + y)).toBe(false);
        for (const z of ws) expect(typableText(x + y + z)).toBe(false);
      }
  });

  test("a between non-ASCII members of W is typable", async () => {
    const typableText = await load();
    for (const code of W.filter((w) => w >= 0xa0)) {
      expect(typableText(`a${String.fromCodePoint(code)}b`)).toBe(true);
    }
  });
});

describe("purity", () => {
  test("typable.ts has no import, dynamic import or require", async () => {
    const t = new Bun.Transpiler({ loader: "ts" });
    expect(existsSync("src/messages/typable.ts")).toBe(true);
    const source = readFileSync("src/messages/typable.ts", "utf8");
    expect(t.scanImports(source)).toEqual([]);
    const kinds = [
      'import x from "y";',
      'const m = await import("y");',
      'const m = require("y");',
    ].map((s) => t.scanImports(s).map((i) => i.kind));
    expect(kinds).toEqual([["import-statement"], ["dynamic-import"], ["require-call"]]);
  });
});
