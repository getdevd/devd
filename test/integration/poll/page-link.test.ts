/** A stored digest asks a Claude chief of staff on HQ to publish its page; no other tool is asked. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Store } from "../../../src/core/store.ts";
import { claudeArgs } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const publishes = (store: Store) =>
  store.messagesOf(["em", "s-em"]).filter((m) => m.message_kind === "page-publish");
const pageFiles = (dot: string) => new Bun.Glob("*.html").scanSync(join(dot, "digests"));

test("a Claude chief of staff on HQ gets one publish message with the page path, once a day", async () => {
  const r = cosRig();
  r.addEm();
  await r.pass();
  const sent = publishes(r.store);
  expect(sent).toHaveLength(1);
  const [file] = [...pageFiles(r.dot)];
  expect(sent[0]?.text).toContain(join(r.dot, "digests", file ?? "none"));
  r.clock.advance(1800_000);
  await r.pass();
  expect(publishes(r.store)).toHaveLength(1);
});

test("a Codex chief of staff, a gone one and none get no publish message; the digest is stored", async () => {
  const codex = cosRig();
  codex.store.insertSession({
    session_id: "s-em",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "codex",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: T0 - 1000,
  });
  const none = cosRig();
  const gone = cosRig();
  gone.addEm("gone");
  for (const r of [codex, none, gone]) {
    await r.pass();
    expect(publishes(r.store)).toHaveLength(0);
    expect([...pageFiles(r.dot)]).toHaveLength(1);
    expect(r.store.eventsOfKind("digest.sent")).toHaveLength(1);
  }
});

const spec = (target: SessionTarget): SessionSpec => ({
  target,
  cwd: tempDir(),
  rolePromptFile: join(tempDir(), "role.md"),
  firstMessage: "go",
  env: {},
  tools: { mcpServers: {}, allowedTools: [] },
});

const TARGETS: Record<"em" | "tl" | "operator", SessionTarget> = {
  em: { role: "em" },
  tl: { role: "tl", project: "p" },
  operator: { role: "operator" },
};

const OTHERS: (keyof typeof TARGETS)[] = ["tl", "operator"];

const list = (args: string[], flag: string): string[] => {
  const at = args.indexOf(flag);
  const out: string[] = [];
  for (const a of args.slice(at + 1)) {
    if (a.startsWith("--")) break;
    out.push(a);
  }
  return out;
};

test("the role em loads the artifact tool and does not deny it; the other roles do not load it", () => {
  const args = (role: keyof typeof TARGETS) =>
    claudeArgs(spec(TARGETS[role]), "id", "m", false, undefined, undefined);
  expect(list(args("em"), "--tools")).toContain("Artifact");
  expect(list(args("em"), "--disallowedTools")).not.toContain("Artifact");
  for (const role of OTHERS) {
    expect(list(args(role), "--tools")).not.toContain("Artifact");
    expect(list(args(role), "--disallowedTools")).toContain("Artifact");
  }
});
