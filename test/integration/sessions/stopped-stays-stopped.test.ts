import { describe, expect, test } from "bun:test";
import type { NewSession } from "../../../src/core/store.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

const row = (t: T, id = "w1") => t.db((s) => s.getSession(id));

/** Starts the TL or EM through devd spawn; the session id. */
async function started(t: T, role: "tl" | "em"): Promise<string> {
  const res = await t.cli(role === "tl" ? ["spawn", "tl", "--project", "p1"] : ["spawn", "em"]);
  expect(res.code).toBe(0);
  await t.runner.drain();
  const found = t.db((s) => s.listSessions()).find((r) => r.role === role);
  return found?.session_id ?? "";
}

function session(t: T, address: string, role: "tl" | "em"): NewSession {
  return {
    session_id: "w1",
    name: address,
    role,
    card_id: null,
    project: role === "tl" ? "px" : null,
    machine: "hq",
    runtime: "fake",
    handle: "w1",
    cwd: t.repo.dir,
    status: "running",
    started_at: 1,
  };
}

const cases: ReadonlyArray<{ role: "tl" | "em"; address: string }> = [
  { role: "tl", address: "tl:p1" },
  { role: "em", address: "em" },
];
const notices: ReadonlyArray<{ kind: string; from: string; text: string }> = [
  { kind: "message", from: "owner", text: "carry on" },
  { kind: "Engineer-ended notice", from: "devd", text: "eng:A-1 ended its turn" },
];

describe("a stopped TL or EM stays stopped until devd resume", () => {
  for (const { role, address } of cases) {
    for (const n of notices) {
      test(`${role} with a ${n.kind}: stop holds, resume delivers`, async () => {
        const t = await engineerRepo();
        const id = await started(t, role);
        const stopped = await t.cli(["stop", address]);
        expect(stopped).toMatchObject({ code: 0, err: "" });
        expect(row(t, id)).toMatchObject({ status: "gone", exit_reason: "stop" });
        const send = (text: string) =>
          t.db((s) =>
            s.addMessage({
              kind: "session-tell",
              type: "message",
              from: n.from,
              to: address,
              text,
            }),
          );
        send(n.text);
        for (const cmd of ["poll", "sessions", "tick"]) {
          expect((await t.cli([cmd])).code).toBe(0);
        }
        expect(t.runner.resumes).toEqual([]);
        expect(row(t, id)?.status).toBe("gone");

        // A message that arrives after the stop changes nothing either.
        send("later");
        for (const cmd of ["poll", "sessions", "tick"]) {
          expect((await t.cli([cmd])).code).toBe(0);
        }
        expect(t.runner.resumes).toEqual([]);

        const res = await t.cli(["resume", address]);
        expect(res.code).toBe(0);
        expect(t.runner.resumes).toHaveLength(1);
        expect(row(t, id)?.status).toBe("running");
        // The resumed session reads both items from its inbox.
        const inbox = await t.cli(["inbox"], t.repo.dir, {
          DEVD_SESSION_SECRET: t.runner.secretOf(id),
          DEVD_SESSION_ID: id,
        });
        expect(inbox.code).toBe(0);
        expect(inbox.out).toContain(n.text);
        expect(inbox.out).toContain("later");
        // The prompt hook leaves inbox delivery and acknowledgement to the session.
        const pending = t.db((s) => s.pendingMessages([address]));
        const hook = await t.cli(
          ["hook", "UserPromptSubmit"],
          t.repo.dir,
          { DEVD_SESSION_SECRET: t.runner.secretOf(id), DEVD_SESSION_ID: id },
          JSON.stringify({ session_id: id, prompt: "hi" }),
        );
        expect(hook.code).toBe(0);
        expect(hook.out).not.toContain(n.text);
        expect(hook.out).not.toContain("later");
        expect(t.db((s) => s.pendingMessages([address]))).toEqual(pending);
      });

      test(`${role} with a ${n.kind} and no exit reason still resumes`, async () => {
        const t = await engineerRepo();
        t.db((s) => {
          s.insertSession(session(t, address, role));
          s.recordSessionExit("w1", null);
          s.addMessage({
            kind: "session-tell",
            type: "message",
            from: n.from,
            to: address,
            text: n.text,
          });
        });
        await t.cli(["poll"]);
        expect(t.runner.resumes).toHaveLength(1);
      });
    }
  }
});
