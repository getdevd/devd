import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoCommand } from "../../../src/cli/repo-add.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import type {
  BranchRule,
  CodeHost,
  CodeHostError,
  Protection,
  Read,
  Unreadable,
} from "../../../src/vcs/code-host.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Answer = {
  protection: Read<Protection> | { kind: "none" };
  rules: Read<BranchRule[]>;
};

const UNUSED: Unreadable = { kind: "unreadable", detail: "not used" };

/** A host that answers the two reads of `repo add` and nothing else. */
class AnswerHost implements CodeHost {
  readonly #answer: Answer;
  readonly #asked: string[];
  constructor(answer: Answer, asked: string[]) {
    this.#answer = answer;
    this.#asked = asked;
  }
  async findPr() {
    return err<CodeHostError>({ kind: "request-failed", detail: "not used" });
  }
  async openPr() {
    return err<CodeHostError>({ kind: "request-failed", detail: "not used" });
  }
  async prState() {
    return UNUSED;
  }
  async checksAt() {
    return UNUSED;
  }
  async branchRules() {
    return this.#answer.rules;
  }
  async branchProtection(branch: string) {
    this.#asked.push(branch);
    return this.#answer.protection;
  }
  async merge() {
    return err<CodeHostError>({ kind: "request-failed", detail: "not used" });
  }
}

/** Runs `devd repo add` on a new config with a host that gives `answer`. */
async function addWith(answer: Answer) {
  const root = tempDir();
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
  writeFileSync(join(root, "bun.lock"), "");
  mkdirSync(join(root, ".git"));
  const out: string[] = [];
  const asked: string[] = [];
  const host = new AnswerHost(answer, asked);
  const deps = {
    ...depsFor(
      { home: tempDir(), clock: new FakeClock() },
      (t: string) => out.push(t),
      () => {},
    ),
    cwd: root,
    codeHost: () => host,
    repoAdd: {
      isTTY: () => false,
      gate: async (_r: string, c: { test_report?: string | undefined }) => {
        mkdirSync(join(root, ".devd"), { recursive: true });
        writeFileSync(join(root, c.test_report ?? ""), "<testsuites/>");
        return { ok: true, detail: "" };
      },
    },
  };
  const code = await repoCommand(["add", root, "--default-branch", "trunk"], deps);
  expect(code).toBe(0);
  const config = JSON.parse(readFileSync(join(root, ".devd", "config.json"), "utf8"));
  return { config, out: out.join(""), asked };
}

const read = <T>(value: T): Read<T> => ({ kind: "read", value });

test("the names of protection and of rules are written, without repeats", async () => {
  const { config, asked } = await addWith({
    protection: read({ requiredChecks: ["ci", "lint"], requiredReviews: 1 }),
    rules: read([
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: "lint", integration_id: 15368 }, { context: "e2e" }],
        },
      },
      { type: "deletion", parameters: null },
    ]),
  });
  expect(config.ship_checks).toEqual(["ci", "lint", "e2e"]);
  expect(asked).toEqual(["trunk"]);
});

test("an unprotected branch with no rules leaves the key out and says so", async () => {
  const { config, out } = await addWith({ protection: { kind: "none" }, rules: read([]) });
  expect("ship_checks" in config).toBe(false);
  expect(out.split("\n").filter((l) => l.includes("no required check was found"))).toHaveLength(1);
});

test("an unreadable read leaves the key out and gives the reason", async () => {
  const { config, out } = await addWith({
    protection: { kind: "unreadable", detail: "gh: HTTP 403" },
    rules: read([]),
  });
  expect("ship_checks" in config).toBe(false);
  expect(out).toContain("could not be read");
  expect(out).toContain("HTTP 403");
});

test("a required_status_checks rule with malformed parameters is an unreadable read", async () => {
  const { config, out } = await addWith({
    protection: read({ requiredChecks: ["ci"], requiredReviews: 0 }),
    rules: read([{ type: "required_status_checks", parameters: { required_status_checks: 3 } }]),
  });
  expect("ship_checks" in config).toBe(false);
  expect(out).toContain("could not be read");
  expect(out).toContain("cannot parse");
});
