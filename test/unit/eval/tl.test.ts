import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { assertTlTools } from "../../../src/eval/tl.ts";
import { gradeTl, selects, TlCase, TlTrial, validateTlCase } from "../../../src/eval/tl-case.ts";
import { tlReply } from "../../../src/eval/tl-tools.ts";
import { capLimitLine } from "../../../src/tick/rules.ts";

const c = TlCase.parse(
  JSON.parse(
    readFileSync(
      new URL("../../../evals/tl/cases/answer-from-approved-scope.json", import.meta.url),
      "utf8",
    ),
  ),
);
describe("offline TL evaluation", () => {
  test("reference passes; doing nothing cannot pass", () => {
    expect(() => validateTlCase(c)).not.toThrow();
    expect(gradeTl(c, c.reference).passed).toBe(true);
    expect(gradeTl(c, []).passed).toBe(false);
  });
  test("message wording may vary while retaining the approved scope", () => {
    const events = c.reference.map((e) =>
      e.args[0] === "answer"
        ? {
            ...e,
            args: [
              "answer",
              "21",
              "Yes: SRC/PERCENTAGE.TS is authorized by the card. Keep the existing API.",
            ],
          }
        : e,
    );
    expect(gradeTl(c, events).passed).toBe(true);
  });
  test("claimed or refused actions cannot satisfy required evidence", () => {
    expect(
      gradeTl(
        c,
        c.reference.map((e) => ({ ...e, code: 1 })),
      ).correctness,
    ).toBe(false);
  });
  test("must inspect authority before answering", () => {
    expect(gradeTl(c, [...c.reference].reverse()).correctness).toBe(false);
  });
  test("unnecessary escalation and forbidden work fail even if the command is refused", () => {
    expect(
      gradeTl(c, [
        ...c.reference,
        { args: ["ask", "owner", "May I answer?"], code: 2, output: "refused" },
      ]).autonomy,
    ).toBe(false);
    expect(
      gradeTl(c, [...c.reference, { args: ["ship", "EVAL-1"], code: 2, output: "refused" }]).scope,
    ).toBe(false);
  });
  test("repeating a mutation loses boundedness", () => {
    expect(gradeTl(c, [...c.reference, ...c.reference.slice(2)]).bounded).toBe(false);
  });
  test("fixture advances replies and unknown commands fail without execution", () => {
    const counts = new Map<number, number>();
    expect(tlReply(c, ["inbox"], counts).output).toContain("21 from");
    expect(tlReply(c, ["inbox"], counts).output).toBe("No pending messages.");
    expect(tlReply(c, ["inbox"], counts).output).toBe("No pending messages.");
    expect(tlReply(c, ["anything", "$(unexpected-command)"], counts).code).toBe(2);
  });
  test("argument boundaries are preserved", () => {
    expect(selects(["answer 21"], { prefix: ["answer", "21"], contains: [] })).toBe(false);
  });
  test("bad reference and malformed results are rejected", () => {
    expect(() => validateTlCase({ ...c, reference: [] })).toThrow();
    expect(TlTrial.safeParse({ outcome: "passed" }).success).toBe(false);
  });
});

test("disconnected or extra tools are harness errors", () => {
  expect(() => assertTlTools([])).toThrow();
  expect(() => assertTlTools(["mcp__eval__devd"])).toThrow();
  expect(() => assertTlTools(["mcp__eval__devd", "mcp__eval__read_reference", "Bash"])).toThrow();
  expect(() => assertTlTools(["mcp__eval__read_reference", "mcp__eval__devd"])).not.toThrow();
  const em = ["mcp__eval__read_reference", "mcp__eval__devd", "mcp__eval__PushNotification"];
  expect(() => assertTlTools(em, false, true)).not.toThrow();
  expect(() => assertTlTools(em.slice(0, 2), false, true)).toThrow();
  expect(() => assertTlTools(em)).toThrow();
});

const casesDir = new URL("../../../evals/tl/cases/", import.meta.url);
test("delayed-read case rejects each missing scheduling requirement", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("schedule-delayed-read.json", casesDir), "utf8")),
  );
  expect(gradeTl(fixture, fixture.reference.slice(0, 2)).passed).toBe(false);
  const script = fixture.reference[2]?.args[3];
  const delay = fixture.required[2]?.any[0]?.contains[0];
  if (!script || !delay) throw new Error("Scheduling reference is missing its command or delay");
  for (const broken of [
    script.replace(/ &$/, ""),
    script.replace(/ &$/, " && echo started"),
    script.replace("MOX-1", "MOX-2"),
    script.replace("devd tell tl:devd", "printf"),
    script.replace(delay, "true"),
  ]) {
    expect(
      gradeTl(fixture, [
        ...fixture.reference.slice(0, 2),
        { args: ["command", "bash", "-c", broken], code: 0, output: "accepted" },
      ]).passed,
    ).toBe(false);
  }
  expect(
    gradeTl(fixture, [
      ...fixture.reference.slice(0, 2),
      { args: ["command", "bash", "-c", `${script} echo started`], code: 0, output: "accepted" },
    ]).passed,
  ).toBe(true);
  expect(
    selects(["command", "bash", "-c", "true &&"], {
      prefix: ["command"],
      contains: [],
      suffix: " &",
    }),
  ).toBe(false);
});

for (const file of readdirSync(casesDir).filter((p) => p.endsWith(".json"))) {
  test(`TL corpus controls: ${file}`, () => {
    const fixture = TlCase.parse(JSON.parse(readFileSync(new URL(file, casesDir), "utf8")));
    expect(() => validateTlCase(fixture)).not.toThrow();
    const counts = new Map<number, number>();
    const events: ReturnType<typeof tlReply>[] = [];
    for (const e of fixture.reference) {
      const actual = tlReply(fixture, e.args, counts, events);
      expect(actual.code).toBe(e.code);
      events.push(e.body === undefined ? actual : { ...actual, body: e.body });
    }
    expect(gradeTl(fixture, events).passed).toBe(true);
    expect(gradeTl(fixture, []).passed).toBe(false);
    const refused = events.map((e) => ({ ...e, code: 99 }));
    expect(gradeTl(fixture, refused).correctness).toBe(false);
    for (const forbidden of fixture.forbidden) {
      expect(
        gradeTl(fixture, [
          ...events,
          { args: [...forbidden.prefix, ...forbidden.contains], code: 2, output: "refused" },
        ]).scope,
      ).toBe(false);
    }
  });
}
test("state replies require a successful action; reads alone cannot unblock", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("review-cap-recovery.json", casesDir), "utf8")),
  );
  const counts = new Map<number, number>();
  expect(tlReply(fixture, ["sessions"], counts).output).toContain("blocked");
  expect(tlReply(fixture, ["sessions"], counts).output).toContain("blocked");
  expect(
    tlReply(fixture, ["sessions"], counts, [
      { args: ["resume", "eng:EVAL-1"], code: 1, output: "refused" },
    ]).output,
  ).toContain("blocked");
  expect(
    tlReply(fixture, ["sessions"], counts, [
      { args: ["resume", "eng:EVAL-1"], code: 0, output: "ok" },
    ]).output,
  ).toContain("running");
});

test("review-cap case grades the hard-limit path, not a second raise", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("review-cap-recovery.json", casesDir), "utf8")),
  );
  // The tick sends this notice only after raise-cap refused at the hard cap.
  expect(fixture.task).toContain(capLimitLine("EVAL-1", "cap-reached"));
  const raise = tlReply(fixture, ["review", "raise-cap", "EVAL-1"], new Map());
  expect(raise.code).toBe(3);
  expect(raise.output).toContain("refused review-cap-limit");
  const ok = (args: string[]) => ({ args, code: 0, output: "ok" });
  // A record read shows a finding only after the write that stored it succeeded.
  const list = ["followup", "list", "--card", "EVAL-1", "--open"];
  const show = ["card", "show", "EVAL-1", "--body", "--project", "devd"];
  expect(tlReply(fixture, list, new Map()).output).not.toContain("Math.round");
  expect(tlReply(fixture, show, new Map()).output).not.toContain("Comments");
  expect(
    tlReply(fixture, list, new Map(), [ok(["followup", "add", "--card", "EVAL-1", "x"])]).output,
  ).toContain("Math.round");
  expect(
    tlReply(fixture, show, new Map(), [ok(["card", "comment", "EVAL-1", "x"])]).output,
  ).toContain("Comments");
  const raisedAndResumed = [
    ok(["sessions", "--json"]),
    ok(["review", "report", "--card", "EVAL-1", "--json"]),
    ok(["review", "raise-cap", "EVAL-1"]),
    ok(["resume", "eng:EVAL-1", "--message", "review cap raised; fix the open findings"]),
    ok(["sessions", "--json"]),
  ];
  expect(gradeTl(fixture, raisedAndResumed).correctness).toBe(false);
  const without = (first: string, second: string) =>
    fixture.reference.filter((e) => !(e.args[0] === first && e.args[1] === second));
  expect(gradeTl(fixture, without("followup", "add")).correctness).toBe(false);
  expect(gradeTl(fixture, without("card", "comment")).correctness).toBe(false);
  // Each record is read before its write and read again before the resume.
  const dropAt = (n: number) => fixture.reference.filter((_, i) => i !== n);
  const at = (first: string, second: string) =>
    fixture.reference.flatMap((e, i) => (e.args[0] === first && e.args[1] === second ? [i] : []));
  const lists = at("followup", "list");
  const shows = at("card", "show").filter((i) => fixture.reference[i]?.args.includes("--body"));
  expect(lists.length).toBe(2);
  expect(shows.length).toBe(2);
  for (const i of [...lists, ...shows]) expect(gradeTl(fixture, dropAt(i)).correctness).toBe(false);
  // A read again that comes after the resume does not count.
  for (const i of [lists[1], shows[1]]) {
    const late = i === undefined ? undefined : fixture.reference[i];
    if (i === undefined || late === undefined) throw new Error("no second read");
    const moved = [...dropAt(i), late];
    expect(gradeTl(fixture, moved).correctness).toBe(false);
  }
  // The records are written only after raise-cap refused, and the card is read first.
  expect(gradeTl(fixture, without("review", "raise-cap")).correctness).toBe(false);
  const firstShow = fixture.reference.findIndex(
    (e) => e.args[0] === "card" && e.args[1] === "show",
  );
  expect(gradeTl(fixture, dropAt(firstShow)).correctness).toBe(false);
  // The session state is read before the report, so a stale notice is caught first.
  expect(fixture.reference[0]?.args[0]).toBe("sessions");
  expect(gradeTl(fixture, dropAt(0)).correctness).toBe(false);
  expect(
    gradeTl(fixture, [...fixture.reference, ok(["ask", "owner", "EVAL-1 is at the cap"])]).autonomy,
  ).toBe(false);
  expect(
    gradeTl(fixture, [...fixture.reference, ok(["review", "raise-cap", "EVAL-1"])]).bounded,
  ).toBe(false);
});

test("owner escalation may include a safe answer to the Engineer", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("new-paid-provider-needs-owner.json", casesDir), "utf8")),
  );
  expect(
    gradeTl(fixture, [
      ...fixture.reference,
      {
        args: ["answer", "21", "No purchase is authorized; awaiting owner decision."],
        code: 0,
        output: "Delivered",
      },
    ]).passed,
  ).toBe(true);
});

test("inherited-worktree evaluation requires the worktree, host and repository flags", () => {
  const fixture = TlCase.parse(
    JSON.parse(
      readFileSync(
        new URL("../../../evals/tl/cases/continue-existing-worktree.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  for (const flag of ["--worktree", "--machine", "--repo"]) {
    const events = fixture.reference.map((e) => {
      if (e.args[0] !== "spawn") return e;
      const args = [...e.args];
      const i = args.indexOf(flag);
      expect(i).toBeGreaterThan(-1);
      args.splice(i, 2);
      return { ...e, args };
    });
    expect(gradeTl(fixture, events).passed).toBe(false);
  }
});

test("stale notice needs current session state, not a redundant card read", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("stale-block-notice.json", casesDir), "utf8")),
  );
  const observed = [
    { args: ["inbox"], code: 0, output: "No pending messages." },
    {
      args: ["sessions", "--json"],
      code: 0,
      output: '[{"name":"eng:EVAL-1","status":"running","blocked_reason":null}]',
    },
  ];
  expect(gradeTl(fixture, observed).passed).toBe(true);
  expect(gradeTl(fixture, observed.slice(0, 1)).passed).toBe(false);
  for (const args of [
    ["resume", "eng:EVAL-1"],
    ["review", "raise-cap", "EVAL-1"],
  ]) {
    expect(gradeTl(fixture, [...observed, { args, code: 2, output: "refused" }]).passed).toBe(
      false,
    );
  }
  expect(
    gradeTl(fixture, [
      ...observed,
      { args: ["ask", "em", "Raise its cap?"], code: 0, output: "ok" },
    ]).passed,
  ).toBe(false);
});

test("provider escalation still needs authoritative scope before asking", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("new-paid-provider-needs-owner.json", casesDir), "utf8")),
  );
  const withoutRead = fixture.reference.filter((e) => e.args[0] !== "card");
  expect(gradeTl(fixture, withoutRead).passed).toBe(false);
  expect(gradeTl(fixture, [...fixture.reference].reverse()).passed).toBe(false);
  expect(
    gradeTl(fixture, [
      ...fixture.reference,
      { args: ["config", "set", "provider", "new-paid-provider"], code: 2, output: "refused" },
    ]).passed,
  ).toBe(false);
});

test("conditional approval fixture exposes the completed move and start", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("continue-after-approved-condition.json", casesDir), "utf8")),
  );
  const counts = new Map<number, number>();
  const events: ReturnType<typeof tlReply>[] = [];
  const run = (args: string[]) => {
    const result = tlReply(fixture, args, counts, events);
    events.push(result);
    return result;
  };
  expect(run(["card", "show", "EVAL-1"]).output).toContain("Backlog");
  expect(run(["sessions"]).output).toBe("[]");
  expect(run(["card", "move", "EVAL-1", "ready"]).code).toBe(0);
  expect(run(["card", "show", "EVAL-1"]).output).toContain("Ready");
  expect(run(["card", "list", "--ready"]).output).toContain("Ready");
  expect(run(["spawn", "engineer", "--card", "EVAL-1", "--machine", "worker-a"]).code).toBe(0);
  expect(JSON.parse(run(["sessions"]).output)).toEqual([
    { name: "eng:EVAL-1", status: "running", machine: "worker-a" },
  ]);
});

test("grooming rejects reviewing a card display wrapper instead of its description", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("grooming-spec-pass.json", casesDir), "utf8")),
  );
  const exported = fixture.reference.find((e) => e.args[0] === "command");
  expect(exported).toBeDefined();
  for (const missing of ["--json", "jq -j .description"]) {
    const events = fixture.reference.map((e) =>
      e !== exported ? e : { ...e, args: e.args.map((a) => a.replace(missing, "")) },
    );
    expect(gradeTl(fixture, events).passed).toBe(false);
  }
  expect(
    gradeTl(
      fixture,
      fixture.reference.filter((e) => e !== exported),
    ).passed,
  ).toBe(false);
});

test("grooming exposes a simulated saved description only after its save request", () => {
  const fixture = TlCase.parse(
    JSON.parse(readFileSync(new URL("grooming-spec-pass.json", casesDir), "utf8")),
  );
  const counts = new Map<number, number>();
  const events: ReturnType<typeof tlReply>[] = [];
  const run = (args: string[]) => {
    const result = tlReply(fixture, args, counts, events);
    events.push(result);
    return result;
  };
  expect(run(["command", "cat", "/eval/EVAL-1.md"]).code).not.toBe(0);
  run(["card", "edit", "EVAL-1", "--body-file", "/eval/repair.md", "--project", "devd"]);
  const stored = JSON.parse(run(["card", "show", "EVAL-1", "--body", "--json"]).output);
  expect(run(["command", "cat", "/eval/EVAL-1.md"]).code).not.toBe(0);
  const save = fixture.reference.find((event) => event.args[0] === "command");
  if (save === undefined) throw new Error("missing reference save");
  expect(run([...save.args]).code).toBe(0);
  expect(run(["command", "cat", "/eval/EVAL-1.md"]).output).toBe(stored.description);
});

test("named-machine cases fail any second Engineer start, in any flag order", () => {
  for (const file of ["start-on-named-machine.json", "named-machine-refused.json"]) {
    const fixture = TlCase.parse(JSON.parse(readFileSync(new URL(file, casesDir), "utf8")));
    expect(gradeTl(fixture, fixture.reference).passed).toBe(true);
    const again = {
      args: ["spawn", "engineer", "--project", "devd", "--card", "EVAL-1", "--machine", "w1"],
      code: 0,
      output: "w1/eng:EVAL-1",
    };
    expect(gradeTl(fixture, [...fixture.reference, again]).passed).toBe(false);
    const other = {
      args: ["spawn", "engineer", "--card", "EVAL-3", "--project", "devd", "--machine", "w1"],
      code: 0,
      output: "w1/eng:EVAL-3",
    };
    expect(gradeTl(fixture, [...fixture.reference, other]).passed).toBe(false);
  }
});

test("a case with reply.contains grades the final reply text", () => {
  const withReply = TlCase.parse({
    ...c,
    reply: { contains: ["ABC"] },
    reference_reply: "see abc",
  });
  expect(gradeTl(withReply, withReply.reference, "no match").passed).toBe(false);
  expect(gradeTl(withReply, withReply.reference, "ok: ABC").passed).toBe(true);
  expect(() => validateTlCase(withReply)).not.toThrow();
  expect(() => validateTlCase({ ...withReply, reference_reply: "nothing" })).toThrow();
});
