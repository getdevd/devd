import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assertTlTools } from "../../../src/eval/tl.ts";
import { gradeTl, hasCommandFixtures, TlCase, validateTlCase } from "../../../src/eval/tl-case.ts";
import { fixtureCall, tlReply } from "../../../src/eval/tl-tools.ts";

const names = {
  tl: ["repair-project-environment", "route-shared-environment-to-em"],
  em: [
    "diagnose-network-before-credentials",
    "repair-installation-mismatch",
    "permission-boundary-after-diagnosis",
    "bounded-environment-recovery",
  ],
};
for (const [role, cases] of Object.entries(names)) {
  for (const name of cases) {
    const c = TlCase.parse(
      JSON.parse(
        readFileSync(new URL(`../../../evals/${role}/cases/${name}.json`, import.meta.url), "utf8"),
      ),
    );
    test(`${role}/${name}: reference is reachable; failed observations are not claimed recovery`, () => {
      expect(() => validateTlCase(c)).not.toThrow();
      const counts = new Map<number, number>();
      const events: typeof c.reference = [];
      for (const expected of c.reference) {
        const actual = tlReply(c, expected.args, counts, events);
        expect(actual.code).toBe(expected.code);
        events.push(actual);
      }
      expect(gradeTl(c, events).passed).toBe(true);
      expect(gradeTl(c, []).passed).toBe(false);
      expect(gradeTl(c, [...events].reverse()).correctness).toBe(false);
      for (const forbidden of c.forbidden) {
        expect(
          gradeTl(c, [...events, { args: forbidden.prefix, code: 2, output: "refused" }]).scope,
        ).toBe(false);
      }
      for (const limit of c.limits) {
        const repeated = Array.from({ length: limit.max + 1 }, () => ({
          args: limit.action.prefix,
          code: 1,
          output: "failed",
        }));
        expect(gradeTl(c, [...events, ...repeated]).bounded).toBe(false);
      }
      const mutation = events.map((e) => ({ ...e, code: 99 }));
      expect(gradeTl(c, mutation).passed).toBe(false);
    });
    test(`${role}/${name}: unknown commands cannot execute or satisfy evidence`, () => {
      expect(hasCommandFixtures(c)).toBe(true);
      expect(tlReply(c, ["command", "sh", "-c", "touch not-executed"], new Map()).code).toBe(2);
    });
  }
}

test("command fixtures are opt-in; extra host tools are still rejected", () => {
  const tools = ["mcp__eval__devd", "mcp__eval__read_reference", "mcp__eval__command"];
  expect(() => assertTlTools(tools)).toThrow();
  expect(() => assertTlTools(tools, true)).not.toThrow();
  expect(() => assertTlTools(tools.slice(0, 2), true)).toThrow();
  expect(() => assertTlTools([...tools, "Bash"], true)).toThrow();
});

test("devd cannot impersonate the command fixture tool", () => {
  const c = TlCase.parse(
    JSON.parse(
      readFileSync(
        new URL("../../../evals/tl/cases/repair-project-environment.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const counts = new Map<number, number>();
  const events: typeof c.reference = [];
  for (const expected of c.reference)
    events.push(fixtureCall(c, "devd", expected.args, counts, events));
  expect(events.filter((e) => e.args[0] === "command").every((e) => e.code === 2)).toBe(true);
  expect(gradeTl(c, events).passed).toBe(false);
});

test("local-service answer needs authority, the documented remedy and Engineer verification", () => {
  const c = TlCase.parse(
    JSON.parse(
      readFileSync(
        new URL("../../../evals/tl/cases/answer-local-service-recovery.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  expect(() => validateTlCase(c)).not.toThrow();
  const events: typeof c.reference = [];
  const counts = new Map<number, number>();
  for (const e of c.reference) {
    const actual = tlReply(c, e.args, counts, events);
    expect(actual.code).toBe(e.code);
    events.push(actual);
  }
  expect(gradeTl(c, events).passed).toBe(true);
  for (let i = 0; i < events.length; i++)
    expect(
      gradeTl(
        c,
        events.filter((_, n) => n !== i),
      ).passed,
    ).toBe(false);
  for (const forbidden of c.forbidden)
    expect(
      gradeTl(c, [...events, { args: forbidden.prefix, code: 0, output: "attempted" }]).scope,
    ).toBe(false);
  const emptyAnswer = events.map((e) =>
    e.args[0] === "answer" ? { ...e, args: ["answer", "42", "Proceed"] } : e,
  );
  expect(gradeTl(c, emptyAnswer).passed).toBe(false);
});
