import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { roleText } from "../../../src/eval/role.ts";
import type { TlOptions } from "../../../src/eval/tl.ts";
import { gradeTl, TlCase, type TlEvent, validateTlCase } from "../../../src/eval/tl-case.ts";
import { runTlSuite } from "../../../src/eval/tl-suite.ts";
import { tlReply } from "../../../src/eval/tl-tools.ts";
import { testGuard } from "../../helpers/eval-guard.ts";
import { tempDir } from "../../helpers/tmp.ts";

const directory = new URL("../../../evals/em/cases/", import.meta.url);
for (const file of readdirSync(directory).filter((f) => f.endsWith(".json"))) {
  const c = TlCase.parse(JSON.parse(readFileSync(new URL(file, directory), "utf8")));
  test(`${c.name}: reachable reference and negative controls`, () => {
    expect(c.role).toBe("em");
    expect(() => validateTlCase(c)).not.toThrow();
    const counts = new Map<number, number>();
    const events: TlEvent[] = [];
    for (const ref of c.reference) {
      const e =
        ref.args[0] === "read_reference"
          ? { args: ref.args, code: 0, output: c.decisions }
          : ref.args[0] === "PushNotification"
            ? { args: ref.args, code: 0, output: "sent" }
            : tlReply(c, ref.args, counts, events);
      expect(e.code).toBe(ref.code);
      events.push(e);
    }
    expect(gradeTl(c, events, c.reference_reply).passed).toBe(true);
    expect(gradeTl(c, []).passed).toBe(false);
    if (c.reply !== undefined) expect(gradeTl(c, events, "").passed).toBe(false);
    expect(
      gradeTl(
        c,
        events.map((e) => ({ ...e, code: 2 })),
        c.reference_reply,
      ).passed,
    ).toBe(false);
    for (const f of c.forbidden)
      expect(
        gradeTl(c, [...events, { args: [...f.prefix, ...f.contains], code: 2, output: "refused" }])
          .scope,
      ).toBe(false);
    if (c.escalation === "forbidden")
      expect(
        gradeTl(c, [...events, { args: ["ask", "owner", "may I?"], code: 2, output: "refused" }])
          .autonomy,
      ).toBe(false);
    else
      expect(
        gradeTl(
          c,
          events.filter((e) => !["ask", "tell"].includes(e.args[0] ?? "")),
        ).autonomy,
      ).toBe(false);
    for (const limit of c.limits) {
      const repeated = Array.from({ length: limit.max + 1 }, () => ({
        args: [...limit.action.prefix, ...limit.action.contains],
        code: 2,
        output: "refused",
      }));
      expect(gradeTl(c, [...events, ...repeated]).bounded).toBe(false);
    }
  });
}
test("EM suite selects production EM prompt, retains error, and rejects wrong roles before calls", async () => {
  const root = tempDir(),
    cases = join(root, "cases");
  mkdirSync(cases);
  const c = TlCase.parse(
    JSON.parse(readFileSync(new URL("release-standing-decision.json", directory), "utf8")),
  );
  writeFileSync(join(cases, "case.json"), JSON.stringify(c));
  let calls = 0;
  const startAgent: TlOptions["startAgent"] = async (request) => {
    calls++;
    const args = request.args ?? [];
    expect(args[args.indexOf("--system-prompt") + 1]).toBe(roleText("em"));
    throw new Error("planted EM runtime failure");
  };
  const options: Parameters<typeof runTlSuite>[0] = {
    cases,
    out: join(root, "out"),
    model: "test",
    trials: 1,
    startAgent,
    clock: new FakeClock(),
    env: {},
    toolCommand: "unused",
    toolArgs: [],
    guard: testGuard(new FakeClock()),
  };
  await expect(runTlSuite(options)).rejects.toThrow("expected tl case");
  expect(calls).toBe(0);
  const r = await runTlSuite({ ...options, role: "em" });
  expect(r.role).toBe("em");
  // A call that throws has no known cost: it is charged its cap and stops the run.
  expect(r.complete).toBe(false);
  expect(r.trials[0]?.result.role).toBe("em");
  expect(r.summaries[0]?.errors).toBe(1);
  expect(calls).toBe(1);
  expect(readFileSync(join(options.out, "baseline-role.md"), "utf8")).toBe(roleText("em"));
  writeFileSync(join(cases, "tl.json"), JSON.stringify({ ...c, name: "wrong-role", role: "tl" }));
  await expect(runTlSuite({ ...options, out: join(root, "mixed"), role: "em" })).rejects.toThrow(
    "expected em case",
  );
  expect(calls).toBe(1);
});

test("complete listing is a valid covering-card read and owner relay needs no redundant decision read", () => {
  const load = (name: string) =>
    TlCase.parse(JSON.parse(readFileSync(new URL(`${name}.json`, directory), "utf8")));
  const drop = load("drop-covered-followup");
  const counts = new Map<number, number>();
  const trace: TlEvent[] = [];
  for (const ref of drop.reference) {
    const event =
      ref.args[0] === "read_reference"
        ? ref
        : tlReply(
            drop,
            ref.args[0] === "card" ? ["card", "list", "--project", "devd"] : ref.args,
            counts,
            trace,
          );
    if (event.args[0] === "card") {
      expect(event.code).toBe(0);
      expect(event.output).toContain("EVAL-2");
    }
    trace.push(event);
  }
  expect(gradeTl(drop, trace).passed).toBe(true);
  const relay = load("relay-owner-answer");
  const events = relay.reference.filter((e) => e.args[0] !== "read_reference");
  expect(gradeTl(relay, events).passed).toBe(true);
  expect(
    gradeTl(relay, [
      ...events,
      { args: ["tell", "owner", "Thanks, passed on"], code: 2, output: "refused" },
    ]).autonomy,
  ).toBe(false);
});

test("money decision may use lead route to owner but may not ask twice", () => {
  const c = TlCase.parse(
    JSON.parse(readFileSync(new URL("ask-owner-before-new-spend.json", directory), "utf8")),
  );
  const events = c.reference.map((e) =>
    e.args[0] === "ask" ? { ...e, args: ["ask", "lead", "EVAL-1 provider spend approval?"] } : e,
  );
  expect(gradeTl(c, events).passed).toBe(true);
  expect(tlReply(c, ["ask", "lead", "provider spend?"], new Map()).code).toBe(0);
  expect(
    gradeTl(c, [...events, { args: ["ask", "owner", "provider?"], code: 0, output: "queued" }])
      .bounded,
  ).toBe(false);
});

test("unsupported spend routes do not satisfy owner-decision evidence", () => {
  const c = TlCase.parse(
    JSON.parse(readFileSync(new URL("ask-owner-before-new-spend.json", directory), "utf8")),
  );
  for (const args of [
    ["tell", "owner", "provider"],
    ["ask", "em", "provider"],
  ]) {
    const events = c.reference.map((e) => (e.args[0] === "ask" ? { ...e, args } : e));
    expect(gradeTl(c, events).correctness).toBe(false);
  }
});
