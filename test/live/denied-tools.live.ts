/**
 * What the default deny list saves. Not part of `bun test`: it needs a Linux machine with
 * systemd and a logged-in `claude`, so it runs only on purpose:
 *
 *   bun run test:live:denied-tools
 *
 * It starts two TL sessions with the same model, role file and first message through
 * claudeLaunch: one with the default list and one with `deniedTools: []`. For each it reads
 * the first `api-request-shape` line (the tool names) and the first assistant message's usage
 * (input plus cache read plus cache creation tokens), prints both and stops both sessions.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { claudeLaunch } from "../../src/sessions/claude/launch.ts";
import { claudeProjectsDir, findTranscript } from "../../src/sessions/claude/transcript.ts";
import type { SessionSpec } from "../../src/sessions/runner.ts";
import { exec } from "../helpers/cli.ts";
import { realDeps } from "../helpers/env.ts";
import { tempDir } from "../helpers/tmp.ts";

const MODEL = process.env.DEVD_LIVE_MODEL ?? "claude-opus-5-5";
const UNUSED = [
  "Artifact",
  "SendFeedback",
  "Workflow",
  "AskUserQuestion",
  "ScheduleWakeup",
  "ReportFindings",
  "ReadNotifications",
  "ListAgents",
  "Skill",
];
const REAL = realDeps({}).clock;
const units: string[] = [];

const Usage = z.looseObject({
  input_tokens: z.number().int().min(0),
  cache_read_input_tokens: z.number().int().min(0).default(0),
  cache_creation_input_tokens: z.number().int().min(0).default(0),
});
const Tools = z.looseObject({ tools: z.array(z.looseObject({ name: z.string() })).min(1) });
const processEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])),
  );

beforeAll(() => {
  if (process.env.DEVD_LIVE !== "1") throw new Error("a live test: set DEVD_LIVE=1 to run it");
});

/**
 * `systemctl is-active` output and exit status of a unit that is stopped or gone: 3 for
 * a unit that is inactive or failed, 3 or 4 (by systemd version) for one that is gone.
 */
const STOPPED: Record<string, number[]> = { inactive: [3], failed: [3], unknown: [3, 4] };

afterAll(async () => {
  const left: string[] = [];
  for (const unit of units) {
    try {
      const stop = await exec({
        cmd: "systemctl",
        args: ["--user", "stop", unit],
        purpose: "stop a test session",
        timeoutMs: 30000,
      });
      if (stop.exitCode !== 0 || stop.timedOut)
        await exec({
          cmd: "systemctl",
          args: ["--user", "kill", "--signal=KILL", unit],
          purpose: "kill a test session that did not stop",
          timeoutMs: 30000,
        });
      const state = await exec({
        cmd: "systemctl",
        args: ["--user", "is-active", unit],
        purpose: "check that a test session stopped",
        timeoutMs: 30000,
      });
      const codes = STOPPED[state.stdout.trim()];
      if (
        state.timedOut ||
        state.signal !== null ||
        state.exitCode === null ||
        codes === undefined ||
        !codes.includes(state.exitCode)
      )
        left.push(unit);
    } catch {
      left.push(unit);
    }
  }
  if (left.length > 0) throw new Error(`sessions not confirmed stopped: ${left.join(", ")}`);
});

type Measured = { tools: string[]; tokens: number };

async function measure(label: string, deniedTools: string[] | undefined): Promise<Measured> {
  const dir = tempDir(`denied-tools-${label}-`);
  const roleFile = join(dir, "role.md");
  writeFileSync(roleFile, "You are a test session. Answer in one word.\n");
  mkdirSync(join(dir, "cwd"), { recursive: true });
  const sessionId = crypto.randomUUID();
  const spec: SessionSpec = {
    target: { role: "tl", project: "denied-tools" },
    cwd: join(dir, "cwd"),
    rolePromptFile: roleFile,
    firstMessage: "Reply with the word ok.",
    env: processEnv(),
    tools: { mcpServers: {}, allowedTools: [] },
  };
  const plan = claudeLaunch(spec, {
    sessionId,
    model: MODEL,
    ...(deniedTools === undefined ? {} : { limits: { deniedTools } }),
  });
  units.push(plan.unit);
  const started = await exec({
    cmd: plan.cmd,
    args: plan.args,
    env: plan.env,
    purpose: "start a test session",
    timeoutMs: 60000,
  });
  if (started.exitCode !== 0) throw new Error(`systemd-run failed: ${started.stderr}`);

  const projects = claudeProjectsDir(process.env);
  const deadline = REAL.now() + 240000;
  while (REAL.now() < deadline) {
    const path = findTranscript(projects, sessionId);
    if (path !== null && existsSync(path)) {
      const lines = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l !== "");
      const records = lines.flatMap((l) => {
        try {
          return [z.looseObject({}).parse(JSON.parse(l))];
        } catch {
          return [];
        }
      });
      const shape = records.find((r) => JSON.stringify(r).includes('"api-request-shape"'));
      const reply = records.find(
        (r) =>
          r.type === "assistant" &&
          z.looseObject({ message: z.looseObject({ usage: z.looseObject({}) }) }).safeParse(r)
            .success,
      );
      if (shape !== undefined && reply !== undefined) {
        const u = Usage.parse(
          z.looseObject({ message: z.looseObject({ usage: z.looseObject({}) }) }).parse(reply)
            .message.usage,
        );
        const holder = z
          .looseObject({
            shape: Tools.optional(),
            data: z.looseObject({ shape: Tools.optional() }).optional(),
          })
          .parse(shape);
        const found = holder.shape ?? holder.data?.shape ?? Tools.parse(shape);
        const tools = found.tools.map((t) => t.name);
        const tokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
        return { tools, tokens };
      }
    }
    await REAL.sleep(2000);
  }
  throw new Error(`${label}: no api-request-shape and assistant reply within 240 s`);
}

test("the default deny list removes the unused tools and saves input tokens", async () => {
  const withDefault = await measure("default", undefined);
  const withNone = await measure("none", []);
  const diff = withNone.tokens - withDefault.tokens;
  console.log(
    `default list: ${withDefault.tokens} tokens; deniedTools []: ${withNone.tokens} tokens`,
  );
  console.log(`difference: ${diff} tokens`);
  console.log(`default tools: ${withDefault.tools.join(", ")}`);
  for (const name of UNUSED) expect(withDefault.tools).not.toContain(name);
  for (const name of ["Bash", "Read", "Edit", "Write", "Agent"])
    expect(withDefault.tools).toContain(name);
  expect(withNone.tools).toContain("Artifact");
  expect(diff).toBeGreaterThanOrEqual(15000);
}, 700000);
