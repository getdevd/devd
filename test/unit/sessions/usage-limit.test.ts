import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../src/core/config.ts";
import type { Attention, ScanFacts } from "../../../src/sessions/attention.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DEFAULTS = [
  "usage limit reached",
  "limit reached ∙ resets",
  "You['\u2019]ve hit your .*limit",
];
const MESSAGES = [
  "usage limit reached",
  "limit reached ∙ resets 5pm",
  "You've hit your weekly limit",
];
const R = "─".repeat(40);
const DIALOG = [
  "usage limit reached",
  "❯ 1. Yes, proceed",
  "  2. No, exit",
  "Enter to confirm · Esc to cancel",
].join("\n");

async function load() {
  const pane = await import("../../../src/sessions/pane-text.ts");
  const attention = await import("../../../src/sessions/attention.ts");
  const config = await import("../../../src/core/config.ts");
  expect(pane.usageLimited).toBeDefined();
  expect(attention.ATTENTION_ORDER).toContain("usage-limit");
  return { usageLimited: pane.usageLimited, attentionOf: attention.attentionOf, config };
}

function facts(
  over: Partial<ScanFacts> = {},
  quiet = 120,
  tool: boolean | null = false,
): ScanFacts {
  return {
    store_status: "running",
    exit_reason: null,
    status: { ok: true, value: "running" },
    activity: { ok: true, value: { quiet_s: quiet, tool_running: tool } },
    idle: { ok: true, value: null },
    pane: { ok: true, text: `work\n${MESSAGES[0]}\n${R}\n❯ \n${R}` },
    unread_count: 0,
    ...over,
  };
}
const word = async (f: ScanFacts, patterns = DEFAULTS): Promise<Attention | undefined> =>
  (await load()).attentionOf(f, patterns).attention;

describe("usageLimited", () => {
  for (const [i, msg] of MESSAGES.entries()) {
    const cases: [string, string][] = [
      ["lower", msg.toLowerCase()],
      ["upper", msg.toUpperCase()],
    ];
    for (const [name, text] of cases) {
      test(`default pattern ${i + 1} matches ${name} case on the last line`, async () => {
        const { usageLimited } = await load();
        expect(usageLimited(`earlier\n${text}`, DEFAULTS)).toBe(true);
      });
    }
  }
  test("a match 20 non-empty lines above the end does not match", async () => {
    const { usageLimited } = await load();
    const tail = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    expect(usageLimited([MESSAGES[0], ...tail].join("\n"), DEFAULTS)).toBe(false);
  });
  test("a pane with no match does not match", async () => {
    const { usageLimited } = await load();
    expect(usageLimited("all fine\nthinking", DEFAULTS)).toBe(false);
  });
  test("the 15th non-empty line from the end matches and the 16th does not", async () => {
    const { usageLimited } = await load();
    const fill = (n: number) => Array.from({ length: n }, (_, i) => `x${i}\n\n`).join("");
    expect(usageLimited(`${MESSAGES[0]}\n\n${fill(14)}`, DEFAULTS)).toBe(true);
    expect(usageLimited(`${MESSAGES[0]}\n\n${fill(15)}`, DEFAULTS)).toBe(false);
  });
});

describe("attentionOf usage-limit", () => {
  test("a matching quiet row is usage-limit", async () => {
    expect(await word(facts())).toBe("usage-limit");
  });
  test("quiet_s 30 or a running tool is not", async () => {
    expect(await word(facts({}, 30))).not.toBe("usage-limit");
    expect(await word(facts({}, 120, true))).not.toBe("usage-limit");
  });
  test("activity edges", async () => {
    expect(await word(facts({}, 59))).not.toBe("usage-limit");
    expect(await word(facts({}, 60, false))).toBe("usage-limit");
    expect(await word(facts({}, 60, null))).toBe("usage-limit");
    expect(await word(facts({ activity: { ok: false, error: "x" } }))).not.toBe("usage-limit");
    expect(await word(facts({ activity: null }))).not.toBe("usage-limit");
  });
  test("gone, blocked and unreachable win", async () => {
    expect(await word(facts({ store_status: "gone" }))).toBe("gone");
    expect(await word(facts({ store_status: "gone", exit_reason: "blocked" }))).toBe("blocked");
    expect(await word(facts({ status: { ok: false, error: "x" } }))).toBe("unreachable");
  });
  test("it wins over waiting-input and unread", async () => {
    expect(await word(facts({ pane: { ok: true, text: DIALOG } }))).toBe("usage-limit");
    expect(await word(facts({ unread_count: 2 }))).toBe("usage-limit");
  });
});

describe("tick.usage_limit_patterns", () => {
  test("a pattern that does not compile is refused by loadConfig with the key name", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ tick: { usage_limit_patterns: ["("] } }));
    const r = loadConfig(path);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("usage_limit_patterns");
  });
  test("the default list applies when unset", async () => {
    const { config } = await load();
    expect(config.tickUsageLimitPatterns({})).toEqual(DEFAULTS);
  });
  test("the default list matches the message Codex prints, with its curly apostrophe", async () => {
    const { config, usageLimited } = await load();
    const codex =
      "■ You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:22 PM.";
    expect(usageLimited(codex, config.tickUsageLimitPatterns({}))).toBe(true);
    expect(usageLimited(codex.replace("\u2019", "'"), config.tickUsageLimitPatterns({}))).toBe(
      true,
    );
  });
});
