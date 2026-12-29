import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { engineerRepo, ID1, ID2 } from "../../helpers/engineer-repo.ts";
import { raceWorkers } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(90_000);

const WORKER = join(import.meta.dir, "answer-race.worker.ts");

const Listing = z.object({
  messages: z.array(
    z.object({
      id: z.number(),
      type: z.string(),
      from_addr: z.string(),
      to_addr: z.string(),
      text: z.string(),
      reply_to: z.number().nullable(),
      acked_at: z.number().nullable(),
    }),
  ),
});

const as = (id: string) => ({ DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: id });

describe("devd tell, ask, answer, inbox, ack and messages", () => {
  test("tell from outside a session stores one owner row to the literal role address; an unknown address stores nothing", async () => {
    const t = await engineerRepo();
    const ok = await t.cli(["tell", "eng:A-1", "x"]);
    expect(ok).toMatchObject({
      code: 0,
      out: "queued 1\n",
      err: "",
    });
    const bad = await t.cli(["tell", "nobody", "x"]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain("refused");
    expect((await t.cli(["tell", "eng:nope", "x"])).code).toBe(1);
    expect((await t.cli(["tell", "tl:other", "x"])).code).toBe(1);

    const rows = t.db((s) => s.messagesOf(["owner", "eng:A-1", "nobody"]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: "message",
      from_addr: "owner",
      to_addr: "eng:A-1",
      text: "x",
    });
    // A role with no live session is valid, and so is the configured project's TL.
    expect((await t.cli(["tell", "tl:p1", "y"])).code).toBe(0);
    expect((await t.cli(["tell", "em", "y"])).code).toBe(0);
  });

  test("ask to the owner shows in inbox in text and JSON; the owner's answer goes to the asker, and an ack empties the inbox", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    // Only an EM session may push to the owner.
    const EM = "00000000-0000-4000-8000-0000000000e1";
    t.db((s) =>
      s.insertSession({
        session_id: EM,
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "fake",
        handle: EM,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    const asked = await t.cli(
      ["ask", "owner", "BLOCKED which colour?", "--class", "goal", "--default", "skip"],
      t.worktree("A-1"),
      as(EM),
    );
    expect(asked).toMatchObject({ code: 0, err: "" });
    const id = Number(
      /^queued (\d+); only dependent work waits; continue independent work; do not wait or poll for the answer\n$/.exec(
        asked.out,
      )?.[1],
    );
    expect(id).toBeGreaterThan(0);

    const text = await t.cli(["inbox", "--peek"]);
    expect(text.out).toContain(`${id}  ask`);
    expect(text.out).toContain("BLOCKED which colour?");
    const json = Listing.parse(JSON.parse((await t.cli(["inbox", "--json", "--peek"])).out));
    expect(json.messages).toMatchObject([{ id, type: "ask", from_addr: EM, to_addr: "owner" }]);

    const answered = await t.cli(["answer", String(id), "blue"]);
    expect(answered).toMatchObject({ code: 0, err: "" });
    const reply = t.db((s) => s.messagesOf([EM])).find((m) => m.reply_to !== null);
    expect(reply).toMatchObject({
      type: "message",
      from_addr: "owner",
      to_addr: EM,
      reply_to: id,
      text: "blue",
    });
    const asker = await t.cli(["inbox", "--peek"], t.worktree("A-1"), as(EM));
    expect(asker.out).toContain(`message re ${id}  owner  blue`);

    expect((await t.cli(["ack", String(id)])).code).toBe(0);
    expect(
      Listing.parse(JSON.parse((await t.cli(["inbox", "--json", "--peek"])).out)).messages,
    ).toEqual([]);
  });

  test("answer for a tell and an unknown id each exit 1 and change nothing", async () => {
    const t = await engineerRepo();
    await t.cli(["tell", "owner", "BLOCKED fyi"]);
    await t.cli(["ask", "owner", "BLOCKED q", "--class", "goal", "--default", "skip"]);
    const [tell, ask] = t.db((s) => s.messagesOf(["owner"]));
    expect((await t.cli(["answer", String(ask?.id), "a"])).code).toBe(0);
    const before = t.db((s) => s.messagesOf(["owner"]));

    for (const id of [tell?.id, 999]) {
      const res = await t.cli(["answer", String(id), "again"]);
      expect(res.code).toBe(1);
      expect(res.err).toContain("refused");
    }
    expect(t.db((s) => s.messagesOf(["owner"]))).toEqual(before);
  });

  test("two answer processes started together: both exit 0 and two answers are stored", async () => {
    const t = await engineerRepo();
    await t.cli(["ask", "owner", "BLOCKED q", "--class", "goal", "--default", "skip"]);
    const ask = t.db((s) => s.messagesOf(["owner"]))[0];

    const results = await raceWorkers(
      WORKER,
      [
        [t.repo.home, String(ask?.id)],
        [t.repo.home, String(ask?.id)],
      ],
      join(tempDir(), "barrier"),
    );
    expect(results.map((r) => r.exitCode).sort()).toEqual([0, 0]);
    const answers = t.db((s) => s.messagesOf(["owner"])).filter((m) => m.reply_to !== null);
    expect(answers).toHaveLength(2);
  });

  test("ack with a message addressed to someone else exits 1 and acks neither; a valid ack twice changes nothing", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.cli(["tell", "owner", "BLOCKED mine"]);
    await t.cli(["tell", "eng:B-2", "theirs"]);
    const [mine, theirs] = t.db((s) => s.messagesOf(["owner", "eng:B-2"]));

    const refused = await t.cli(["ack", String(mine?.id), String(theirs?.id)]);
    expect(refused.code).toBe(1);
    expect(t.db((s) => s.getMessage(Number(mine?.id)))?.acked_at).toBeNull();
    expect(t.db((s) => s.getMessage(Number(theirs?.id)))?.acked_at).toBeNull();
    // A session cannot ack the owner's message either.
    expect((await t.cli(["ack", String(mine?.id)], t.worktree("A-1"), as(ID1))).code).toBe(1);

    expect((await t.cli(["ack", String(mine?.id)])).code).toBe(0);
    const first = t.db((s) => s.getMessage(Number(mine?.id)))?.acked_at;
    expect(first).not.toBeNull();
    t.clock.advance(5_000);
    expect((await t.cli(["ack", String(mine?.id)])).code).toBe(0);
    expect(t.db((s) => s.getMessage(Number(mine?.id)))?.acked_at).toBe(first ?? -1);
  });

  test("messages lists a session's sent and received messages in order, in text and JSON", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.cli(["tell", ID1, "hello"]);
    await t.cli(["ask", "em", "q"], t.worktree("A-1"), as(ID1));
    await t.cli(["tell", "em", "unrelated"]);

    const json = Listing.parse(JSON.parse((await t.cli(["messages", ID1, "--json"])).out));
    expect(json.messages.map((m) => [m.type, m.from_addr, m.to_addr, m.text])).toEqual([
      ["message", "owner", ID1, "hello"],
      ["ask", ID1, "tl:p1", "q"],
    ]);
    const text = await t.cli(["messages", ID1]);
    expect(text.out.indexOf("hello")).toBeGreaterThanOrEqual(0);
    expect(text.out.indexOf("hello")).toBeLessThan(text.out.indexOf("q"));
    expect(text.out).not.toContain("unrelated");
    expect((await t.cli(["messages", "nobody"])).code).toBe(1);
  });

  test("a role address is owned by the session whose row names it, not by an unrelated session", async () => {
    const t = await engineerRepo();
    await t.spawn("A-1");
    await t.spawn("A-2");
    await t.cli(["tell", "eng:A-1", "for A-1"]);
    const msg = t.db((s) => s.messagesOf(["eng:A-1"]))[0];
    expect(msg?.to_addr).toBe("eng:A-1");

    // The unrelated session (eng:A-2) cannot ack it and does not see it.
    expect((await t.cli(["ack", String(msg?.id)], t.worktree("A-2"), as(ID2))).code).toBe(1);
    expect((await t.cli(["inbox", "--peek"], t.worktree("A-2"), as(ID2))).out).not.toContain(
      "for A-1",
    );
    expect((await t.cli(["messages", ID2])).out).not.toContain("for A-1");

    // The session that owns eng:A-1 sees it in its inbox, lists it by id and by role, and acks it.
    expect((await t.cli(["inbox", "--peek"], t.worktree("A-1"), as(ID1))).out).toContain("for A-1");
    expect((await t.cli(["messages", ID1])).out).toContain("for A-1");
    expect((await t.cli(["messages", "eng:A-1"])).out).toContain("for A-1");
    expect((await t.cli(["ack", String(msg?.id)], t.worktree("A-1"), as(ID1))).code).toBe(0);
    expect(t.db((s) => s.getMessage(Number(msg?.id)))?.acked_at).not.toBeNull();
    // Still addressed to the role, not rewritten to the session id.
    expect(t.db((s) => s.getMessage(Number(msg?.id)))?.to_addr).toBe("eng:A-1");
  });
});
