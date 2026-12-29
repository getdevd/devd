import { expect, test } from "bun:test";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeLaunch } from "../../../src/sessions/claude/launch.ts";
import { codexLaunch } from "../../../src/sessions/codex/launch.ts";
import { type EngineerLaunch, type SessionSpec, sessionEnv } from "../../../src/sessions/runner.ts";

const card = LinearId.parse("A-1");
const spec = (target: SessionSpec["target"], env: SessionSpec["env"] = {}): SessionSpec => ({
  target,
  cwd: "/repo/.devd/worktrees/A-1",
  rolePromptFile: "/home/u/.devd/roles/role.md",
  firstMessage: "Start.",
  env,
  tools: { mcpServers: {}, allowedTools: [] },
});
const codex: EngineerLaunch = { runner: "codex", provider: "openai" };
const env = (target: SessionSpec["target"], caller: SessionSpec["env"] = {}) =>
  sessionEnv(spec(target, caller), "id", { uid: () => 1, exists: () => false });

test("only an ordinary Codex Engineer launch carries the patch marker, and a caller cannot add it", () => {
  const mark = (e: Record<string, string>) => e.DEVD_CODEX_ENGINEER;
  expect(mark(env({ role: "engineer", card, launch: codex }))).toBe("1");
  expect(mark(env({ role: "engineer", card }))).toBeUndefined();
  expect(mark(env({ role: "engineer", card, launch: codex, verifier: true }))).toBeUndefined();
  expect(mark(env({ role: "engineer", card, launch: codex, tester: true }))).toBeUndefined();
  expect(mark(env({ role: "em" }))).toBeUndefined();
  // A value in the promoting process is never inherited, for any session.
  const inherited = { DEVD_CODEX_ENGINEER: "1" };
  expect(mark(env({ role: "engineer", card }, inherited))).toBeUndefined();
  expect(mark(env({ role: "engineer", card, launch: codex, verifier: true }, inherited))).toBe(
    undefined,
  );
});

test("the launch unsets an absent marker at the final process boundary, for every runner and role", () => {
  const unsets = (plan: { args: string[] }) =>
    plan.args.flatMap((a, i, all) => (all[i - 1] === "-u" ? [a] : []));
  const send = (target: SessionSpec["target"], launcher: "codex" | "claude") => {
    const s = spec(target);
    return launcher === "codex"
      ? codexLaunch(
          { ...s, target },
          { sessionId: "id", model: "m", roleInstructions: "role", codexHome: "/h" },
        )
      : claudeLaunch(s, { sessionId: "id", model: "m" });
  };
  const ordinary = send({ role: "engineer", card, launch: codex }, "codex");
  expect(ordinary.env.DEVD_CODEX_ENGINEER).toBe("1");
  expect(unsets(ordinary)).not.toContain("DEVD_CODEX_ENGINEER");
  const verifier: SessionSpec["target"] = { role: "engineer", card, launch: codex, verifier: true };
  const tester: SessionSpec["target"] = { role: "engineer", card, launch: codex, tester: true };
  for (const target of [verifier, tester]) {
    const plan = send(target, "codex");
    expect("DEVD_CODEX_ENGINEER" in plan.env).toBe(false);
    expect(unsets(plan)).toContain("DEVD_CODEX_ENGINEER");
  }
  const claude = send({ role: "engineer", card }, "claude");
  expect(unsets(claude)).toContain("DEVD_CODEX_ENGINEER");
});
