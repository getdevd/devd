import { describe, expect, test } from "bun:test";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { engineerRepo, ID1 } from "../../helpers/engineer-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const CALLER = "00000000-0000-4000-8000-0000000000c1";
const own = () => lastingTempDir("devd-stop-tell-", () => {});

describe("devd stop by a TL or EM session", () => {
  const callers: ["tl:p1" | "em", "tl" | "em"][] = [
    ["tl:p1", "tl"],
    ["em", "em"],
  ];
  test.each(callers)("%s leaves no exit tell and names itself in the event", async (name, role) => {
    const t = await engineerRepo({}, own());
    await t.spawn("A-1");
    t.db((s) => {
      s.insertSession({
        session_id: CALLER,
        name,
        role,
        card_id: null,
        project: role === "tl" ? "p1" : null,
        machine: "hq",
        runtime: "claude",
        handle: "h-caller",
        cwd: t.worktree("A-1"),
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret("caller-secret"),
      });
    });
    const before = t.db((s) => s.messagesOf(["tl:p1"])).length;
    const res = await t.cli(["stop", "eng:A-1", "--reason", "fixture cleanup"], undefined, {
      DEVD_SESSION_ID: CALLER,
      DEVD_SESSION_SECRET: "caller-secret",
    });
    expect(res.code).toBe(0);
    expect(t.db((s) => s.getSession(ID1))).toMatchObject({ status: "gone", exit_reason: "stop" });
    expect(t.db((s) => s.messagesOf(["tl:p1"])).length).toBe(before);
    const ev = t.db((s) => s.eventsOfKind("session.exit")).find((e) => e.data.session === ID1);
    expect(ev?.data.reason).toBe(name);
  });
});
