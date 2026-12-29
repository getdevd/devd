/** The fixture `claude` and `codex` print what the real tools print and log each call. */
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { usageLimitLine } from "../../../src/gates/review/held.ts";
import { quotaResetOf } from "../../../src/gates/review/reviewer.ts";
import { exec, execHeld } from "../../helpers/cli.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHIM = join(import.meta.dir, "../../fixtures/provider-shim");
const SYSTEM_PATH = "/usr/bin:/bin";

function install() {
  const home = tempDir();
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "shim"));
  for (const t of ["claude", "codex"]) {
    copyFileSync(join(SHIM, t), join(home, "bin", t));
    chmodSync(join(home, "bin", t), 0o755);
  }
  const control = (tool: string, text: string) =>
    writeFileSync(join(home, "shim", `control.${tool}`), `${text}\n`);
  const request = (tool: string, args: string[], path = SYSTEM_PATH) => ({
    cmd: join(home, "bin", tool),
    args,
    env: { PATH: path, HOME: home },
    purpose: "test: fixture provider",
  });
  const run = (tool: string, args: string[], path?: string) =>
    // hygiene-allow real-deadline: the fixture script answers at once.
    exec({ ...request(tool, args, path), timeoutMs: 10_000 });
  const calls = () =>
    readFileSync(join(home, "shim", "calls.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split("\t"));
  return { home, control, request, run, calls };
}

const nowMs = () => realClock.now();
const CURSOR_MOVES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

describe("claude --print", () => {
  test("ok answers a result and exits 0", async () => {
    const s = install();
    s.control("claude", "print ok");
    const r = await s.run("claude", ["--print", "--output-format", "json"]);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout).is_error).toBe(false);
  });

  test("limit prints the error result with a reset time ahead and exits 1", async () => {
    const s = install();
    s.control("claude", "print limit 90");
    const r = await s.run("claude", ["--print", "--output-format", "json"]);
    expect(r.exitCode).toBe(1);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ type: "result", subtype: "success", is_error: true });
    expect(doc.result).toMatch(/^You've hit your limit ∙ resets \d{1,2}(:\d{2})?[ap]m \(UTC\)$/);
    const now = nowMs();
    const reset = quotaResetOf(doc.result, new Date(now))?.getTime() ?? 0;
    expect(Math.abs(reset - now - 90 * 60_000)).toBeLessThan(120_000);
  });

  test("stream-json ends with that object", async () => {
    const s = install();
    s.control("claude", "print limit 30");
    const r = await s.run("claude", ["--print", "--output-format", "stream-json", "--verbose"]);
    const last = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "");
    expect(last).toMatchObject({ type: "result", is_error: true });
    expect(r.exitCode).toBe(1);
  });

  test("limit-no-time prints the text with no reset", async () => {
    const s = install();
    s.control("claude", "print limit-no-time");
    const r = await s.run("claude", ["--print", "--output-format", "json"]);
    expect(JSON.parse(r.stdout).result).toBe("Claude usage limit reached");
    expect(r.exitCode).toBe(1);
  });

  test("each call logs one line, and --version logs a check line", async () => {
    const s = install();
    s.control("claude", "print ok");
    await s.run("claude", ["--print", "--output-format", "json"]);
    await s.run("claude", ["--version"]);
    const [model, check] = s.calls();
    expect(model?.slice(1, 4)).toEqual(["claude", "print", "model"]);
    expect(model?.[4]).toBe("--print --output-format json");
    expect(Number(model?.[0])).toBeGreaterThan(1_700_000_000_000);
    expect(check?.slice(1, 4)).toEqual(["claude", "-", "check"]);
  });

  test("real runs the next claude on PATH", async () => {
    const s = install();
    const other = tempDir();
    writeFileSync(join(other, "claude"), '#!/bin/sh\necho real-claude "$@"\n', { mode: 0o755 });
    s.control("claude", "print real");
    const r = await s.run(
      "claude",
      ["--print", "x y"],
      `${join(s.home, "bin")}:${other}:${SYSTEM_PATH}`,
    );
    expect(r.stdout.trim()).toBe("real-claude --print x y");
  });
});

describe("codex exec", () => {
  test("limit prints the Codex text with a full date on stderr and exits 1", async () => {
    const s = install();
    s.control("codex", "print limit 90");
    const r = await s.run("codex", ["exec", "--json", "-"]);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toMatch(
      /^You've hit your usage limit\. Upgrade to Pro \(https:\/\/chatgpt\.com\/explore\/pro\), visit https:\/\/chatgpt\.com\/codex\/settings\/usage to purchase more credits or try again at [A-Z][a-z]{2} \d{1,2}(st|nd|rd|th), \d{4} \d{1,2}:\d{2} [AP]M\.\n$/,
    );
    const now = nowMs();
    const reset = quotaResetOf(r.stderr, new Date(now))?.getTime() ?? 0;
    expect(Math.abs(reset - now - 90 * 60_000)).toBeLessThan(120_000);
  });

  test("limit-no-time drops the last clause", async () => {
    const s = install();
    s.control("codex", "print limit-no-time");
    const r = await s.run("codex", ["exec", "--json", "-"]);
    expect(r.stderr.trim()).toEndWith("to purchase more credits.");
    expect(usageLimitLine(r.stderr)).not.toBeNull();
    expect(quotaResetOf(r.stderr, new Date(nowMs()))).toBeNull();
  });

  test("ok answers an agent message and a completed turn", async () => {
    const s = install();
    s.control("codex", "print ok");
    const r = await s.run("codex", ["exec", "--json", "-"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("turn.completed");
    expect(s.calls()[0]?.slice(1, 4)).toEqual(["codex", "print", "model"]);
  });

  test("--version logs a check line", async () => {
    const s = install();
    await s.run("codex", ["--version"]);
    expect(s.calls()[0]?.slice(1, 4)).toEqual(["codex", "-", "check"]);
  });

  test("the session key real logs one model line and runs the next codex", async () => {
    const s = install();
    const other = tempDir();
    writeFileSync(join(other, "codex"), "#!/bin/sh\necho real-codex\n", { mode: 0o755 });
    s.control("codex", "session real");
    const r = await s.run("codex", [], `${join(s.home, "bin")}:${other}:${SYSTEM_PATH}`);
    expect(r.stdout.trim()).toBe("real-codex");
    expect(s.calls().filter((c) => c[3] === "model")).toHaveLength(1);
  });
});

/**
 * Runs a session script, which never ends by itself, and moves its control file at the given
 * delays (ms from the start); returns its stdout once the script is stopped.
 */
async function session(
  s: ReturnType<typeof install>,
  args: string[],
  steps: { readonly at: number; readonly control: string }[],
  endAt: number,
): Promise<string> {
  // hygiene-allow real-deadline: the script never ends by itself; the test stops it.
  const held = execHeld({ ...s.request("claude", args), timeoutMs: endAt + 10_000 });
  let last = 0;
  for (const step of steps) {
    await realClock.sleep(step.at - last);
    last = step.at;
    s.control("claude", step.control);
  }
  await realClock.sleep(endAt - last);
  await held.cancel();
  return (await held.done.catch(() => null))?.stdout ?? "";
}

describe("a session script", () => {
  test("prints ready, the limit text within 2 seconds of pane-limit, and ready after ok", async () => {
    const s = install();
    s.control("claude", "session ok");
    const out = await session(
      s,
      [],
      [
        { at: 1500, control: "session pane-limit 60" },
        { at: 3500, control: "session ok" },
      ],
      5500,
    );
    // The text lines, with no cursor move, empty line or input box.
    const lines = out
      .replace(CURSOR_MOVES, "")
      .split("\n")
      .filter((l) => l !== "" && l !== "❯ " && !l.startsWith("────"));
    expect(lines[0]).toBe("ready");
    expect(lines[1]).toMatch(/^You've hit your limit ∙ resets \d{1,2}(:\d{2})?[ap]m \(UTC\)$/);
    expect(lines[2]).toBe("ready");
    expect(s.calls()[0]?.slice(1, 4)).toEqual(["claude", "session", "model"]);
  }, 20_000);

  test("a resume prints resumed <id>", async () => {
    const s = install();
    s.control("claude", "session ok");
    const out = await session(s, ["--resume", "abc"], [], 1000);
    expect(out.split("\n")[0]).toBe("resumed abc");
  });

  test("pane-limit-no-time prints the text with no reset", async () => {
    const s = install();
    s.control("claude", "session pane-limit-no-time");
    const out = await session(s, [], [], 1500);
    expect(out).toContain("Claude usage limit reached");
  });
});
