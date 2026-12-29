import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  ATTENTION_ORDER,
  Attention,
  attentionOf,
  Read,
  ScanFacts,
} from "../../../src/sessions/attention.ts";
import type { paneState } from "../../../src/sessions/pane-text.ts";

const SRC = join(import.meta.dir, "../../../src/sessions");

async function scan(file: string) {
  const handle = Bun.file(join(SRC, file));
  expect(await handle.exists()).toBe(true);
  const source = await handle.text();
  const t = new Bun.Transpiler({ loader: "ts" }).scan(source);
  return { imports: t.imports.map((i) => i.path), exports: [...t.exports].sort() };
}

describe("pure modules", () => {
  test("pane-text.ts imports nothing and exports its readers", async () => {
    expect(await scan("pane-text.ts")).toEqual({
      imports: [],
      exports: [
        "boxDraft",
        "boxHolds",
        "boxSeen",
        "boxText",
        "paneBusy",
        "paneForTyping",
        "paneHoldsDraft",
        "paneState",
        "plainPane",
        "promptInput",
        "usageLimited",
      ],
    });
  });
  test("attention.ts imports only pane-text.ts", async () => {
    expect(await scan("attention.ts")).toEqual({
      imports: ["./pane-text.ts"],
      exports: ["ATTENTION_ORDER", "attentionOf"],
    });
  });
});

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const paneStateType: Equal<typeof paneState, (text: string) => "prompt" | "dialog" | "other"> =
  true;
const attentionOfType: Equal<
  typeof attentionOf,
  (
    f: ScanFacts,
    usagePatterns: readonly string[],
  ) => { readonly attention: Attention; readonly error: string | null }
> = true;
const orderType: Equal<
  typeof ATTENTION_ORDER,
  readonly [
    "unreachable",
    "not-read",
    "gone",
    "blocked",
    "usage-limit",
    "waiting-input",
    "unread",
    "quiet",
    "ok",
  ]
> = true;
const attentionType: Equal<
  Attention,
  | "unreachable"
  | "not-read"
  | "gone"
  | "blocked"
  | "usage-limit"
  | "waiting-input"
  | "unread"
  | "quiet"
  | "ok"
> = true;
// @ts-expect-error Equal<Attention, string> must not be true
// biome-ignore lint/plugin: the negative control is a cast by design.
const attentionIsString: true = true as Equal<Attention, string>;

function readShape<T>() {
  const shape: Equal<
    Read<T>,
    { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }
  > = true;
  return shape;
}

const scanFactsType: Equal<
  ScanFacts,
  {
    readonly store_status: "running" | "waiting-in-hook" | "gone";
    readonly exit_reason: "done" | "stop" | "wall-time" | "blocked" | "idle" | "ended" | null;
    readonly status:
      | { readonly ok: true; readonly value: "running" | "stopped" }
      | { readonly ok: false; readonly error: string }
      | null;
    readonly activity:
      | {
          readonly ok: true;
          readonly value: { readonly quiet_s: number; readonly tool_running: boolean | null };
        }
      | { readonly ok: false; readonly error: string }
      | null;
    readonly idle:
      | { readonly ok: true; readonly value: number | null }
      | { readonly ok: false; readonly error: string }
      | null;
    readonly pane:
      | { readonly ok: true; readonly text: string }
      | { readonly ok: false; readonly error: string; readonly gone: boolean }
      | null;
    readonly unread_count: number;
  }
> = true;

describe("types", () => {
  test("type assertions hold (checked by tsc)", () => {
    expect([
      paneStateType,
      attentionOfType,
      orderType,
      attentionType,
      attentionIsString,
      readShape<number>(),
      scanFactsType,
    ]).toEqual([true, true, true, true, true, true, true]);
  });
});
