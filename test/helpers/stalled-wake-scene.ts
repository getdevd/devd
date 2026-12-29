/** The scene and the readers that the tests of `devd poll` waking a waiting session share. */
import { expect } from "bun:test";
import type { PaneReading } from "../../src/sessions/runner.ts";
import { engineerRepo, ID1, ID2 } from "./engineer-repo.ts";

export type T = Awaited<ReturnType<typeof engineerRepo>>;
export type Role = "tl" | "em" | "engineer";

export const TEXT = "ready cards are waiting";
const NAMES: Record<Role, string> = { tl: "tl:p1", em: "em", engineer: "eng:A-1" };
const SEC = 1000;

/**
 * A live session of `role` that the Stop hook never marked idle, and its id. With `em`, a
 * running EM exists too (the first session, so its id is `ID1` and the TL's is `ID2`).
 */
export async function scene(role: Role, em = false) {
  const t = await engineerRepo();
  if (em) expect((await t.cli(["spawn", "em"])).code).toBe(0);
  if (role === "tl") expect((await t.cli(["spawn", "tl", "--project", "p1"])).code).toBe(0);
  else if (role === "em" && !em) expect((await t.cli(["spawn", "em"])).code).toBe(0);
  else if (role === "engineer") await t.spawn("A-1");
  await t.runner.drain();
  const id = role === "tl" && em ? ID2 : ID1;
  return { t, id, name: NAMES[role] };
}

export const say = (t: T, to: string, text = TEXT) =>
  t.db((s) => s.addMessage({ kind: "owner-line", type: "message", from: "owner", to, text }));
// The tests of the wake limit run for an hour; the blocker of a ready card would restart the TL
// at its deadline, so each step closes it first.
export const ago = (t: T, seconds: number) => {
  t.db((s) => {
    for (const b of s.listBlockers()) s.closeBlocker(b.id, "test", "self");
  });
  t.clock.advance(seconds * SEC);
};
export const pane = (t: T, quiet_s: number, tool_running: PaneReading["tool_running"] = false) => {
  t.runner.paneReading = { quiet_s, tool_running };
};
export const resumed = (t: T) => t.runner.resumes.map((r) => r.session.sessionId);
/** The tells devd poll stored for `to` whose text contains `what`. */
export const pollTells = (t: T, to: string, what: string) =>
  t.db((s) => s.messagesOf([to])).filter((m) => m.from_addr === "poll" && m.text.includes(what));

// The restart of the TL at a missed blocker deadline is a new session: it is no wake of this one.
export const wakes = (t: T) =>
  t.runner.resumes.filter((r) => r.session.sessionId === t.runner.resumes[0]?.session.sessionId);
