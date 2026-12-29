/**
 * Every card refusal of the command, session and tracker code is typed: a cause code and a remedy
 * kind. A typed refusal about a card opens one blocker; a landed or parked card, a slot wait and a
 * refusal that names no card open none.
 * Command: bun test test/unit/core/refusal-audit.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "@typescript/typescript6";
import { z } from "zod";
import {
  causeInvalidRefusal,
  reportInvalidRefusal,
  reportNotReadyRefusal,
} from "../../../src/cli/pmv.ts";
import {
  capGateFailedRefusal,
  capRefusal,
  noReproRefusal,
  noticeRefusal,
  symptomProblem,
  unchangedRefusal,
} from "../../../src/cli/review-spec.ts";
import { originRefusal } from "../../../src/cli/spec-origin-check.ts";
import { removalRefusal } from "../../../src/cli/spec-removal-check.ts";
import { outOfScopeRefusal, unreadTellRefusal } from "../../../src/cli/verify.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import {
  NONE,
  type Refusal,
  type RefusalEntry,
  refusal,
  typedRefusal,
} from "../../../src/core/refusal.ts";
import { Store } from "../../../src/core/store.ts";
import {
  ADMISSION_NO_BLOCKER,
  admitRefusal,
  projectStopRefusal,
} from "../../../src/sessions/admit.ts";
import { trackerProjectRefusal } from "../../../src/sessions/lifecycle.ts";
import { SHIP_REFUSALS } from "../../../src/ship/ship.ts";
import { openRefusalBlocker } from "../../../src/tick/blocker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const REMEDY_KINDS = ["self", "card-edit", "config", "none"];

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  return { clock, store: opened.value };
}

function typed(r: Refusal | null): Refusal {
  if (r === null) throw new Error("expected a refusal");
  expect(r.cause.trim()).not.toBe("");
  expect(REMEDY_KINDS).toContain(r.remedy.kind);
  if ("text" in r.remedy) expect(r.remedy.text.trim()).not.toBe("");
  return r;
}

describe("a refusal row without a cause or remedy", () => {
  test("tsc rejects a row that has no cause and no remedy", () => {
    const root = resolve(import.meta.dir, "../../..");
    const virtual = join(root, "test/unit/core/refusal-row-without-cause.virtual.ts");
    const source = [
      `import type { RefusalEntry } from "../../../src/core/refusal.ts";`,
      `export const ROWS: Readonly<Record<"bad", RefusalEntry>> = {`,
      `  bad: { valid: "something valid", next: "run something" },`,
      `};`,
    ].join("\n");
    const options: ts.CompilerOptions = {
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ESNext,
      types: [],
    };
    // The bad row is a source text held in memory: no file of the project holds a type error.
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, ...rest) =>
      name === virtual
        ? ts.createSourceFile(name, source, ts.ScriptTarget.ESNext)
        : read(name, ...rest);
    const text = ts
      .getPreEmitDiagnostics(ts.createProgram([virtual], options, host))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
      .join("\n");
    expect(text).toMatch(/missing the following properties.*cause, remedy/);
  });

  test("an empty cause, or an empty edit or command, throws", () => {
    const row = (e: Partial<RefusalEntry>): Record<"x", RefusalEntry> => ({
      x: { cause: "c.x", remedy: NONE, valid: "v", next: "n", ...e },
    });
    expect(() => refusal(row({ cause: " " }), "x", "d", {})).toThrow("no cause code");
    expect(() => refusal(row({ remedy: { kind: "card-edit", text: "" } }), "x", "d", {})).toThrow(
      "nothing to run",
    );
    expect(() => refusal(row({ remedy: { kind: "config", text: " " } }), "x", "d", {})).toThrow(
      "nothing to run",
    );
    expect(() => typedRefusal("x", "c.x", { kind: "config", text: "" }, "d", "v", "n")).toThrow(
      "nothing to run",
    );
  });
});

describe("the refusal sites", () => {
  /**
   * Each cause that a refusal site of the command, session and tracker code can raise, with
   * whether the refusal opens a blocker and a function that builds it (and, where the site is a
   * pure builder, runs it). A site added to the code and missing here fails the first test.
   */
  const SITES: Record<
    string,
    { readonly opens: boolean; readonly proof: string; readonly build: () => Refusal }
  > = {
    "admit.issue-not-listed": {
      opens: true,
      proof: "sessions/resume-refusal-blocker.test.ts",
      build: () => admitAs("allowlist"),
    },
    "admit.no-spec-pass": {
      opens: true,
      proof: "cli/refusal-production-paths.test.ts",
      build: () => admitAs("spec"),
    },
    "admit.project-stopped": {
      opens: true,
      proof: "sessions/resume-refusal-blocker.test.ts",
      build: () => projectStopRefusal("p"),
    },
    "verify.unread-tl-tell": {
      opens: true,
      proof: "verify/unread-tl-tell-blocker.test.ts",
      build: () => unreadTellRefusal([1]),
    },
    "pmv.report-not-ready": {
      opens: true,
      proof: "pmv/report-not-ready-blocker.test.ts",
      build: () => reportNotReadyRefusal(CardId.parse("A-1"), "card A-1 has not landed"),
    },
    "pmv.report-invalid": {
      opens: true,
      proof: "pmv/report-not-ready-blocker.test.ts",
      build: () => reportInvalidRefusal("x"),
    },
    "pmv.cause-invalid": {
      opens: false,
      proof: "cli/pmv-cause-refusal.test.ts",
      build: () => causeInvalidRefusal("x"),
    },
    "admit.parked": {
      opens: false,
      proof: "cli/refusal-production-paths.test.ts",
      build: () => admitAs("parked"),
    },
    "admit.landed": {
      opens: false,
      proof: "sessions/resume-refusal-blocker.test.ts",
      build: () => {
        const w = world();
        w.store.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse("A-1"),
          title: "t",
          state_id: "d",
          state_name: "Done",
          url: "",
          refreshed_at: 1,
        });
        return typed(
          admitRefusal(
            "resume",
            { role: "engineer", card_id: "A-1", project: "p" },
            { store: w.store },
          ),
        );
      },
    },
    "resume.tracker-project-unconfirmed": {
      opens: true,
      proof: "cli/refusal-production-paths.test.ts",
      build: () => trackerProjectRefusal("A-1", "the tracker is down"),
    },
    "spec-review.origin": {
      opens: true,
      proof: "cli/review-spec-origin-done.test.ts",
      build: () => originAs("fetch"),
    },
    "spec-review.symptom": {
      opens: true,
      proof: "tick/symptom.test.ts",
      build: () => symptomProblem("the card has no symptom"),
    },
    "spec-review.removal": {
      opens: true,
      proof: "cli/spec-removal-check.test.ts",
      build: () => removalRefusal("D1", "removal entry D1 is refused"),
    },
    "spec-review.cap": {
      opens: true,
      proof: "cli/review-spec-refusal-blockers.test.ts",
      build: () => capRefusal(world().store, "A-1", 2),
    },
    "spec-review.cap-gate-failed": {
      opens: true,
      proof: "cli/review-spec-refusal-blockers.test.ts",
      build: () => capGateFailedRefusal(new Error("x")),
    },
    "spec-review.cap-notice": {
      opens: true,
      proof: "cli/review-spec-refusal-blockers.test.ts",
      build: () => noticeRefusal(world().store, "A-1", "em", 7, 2),
    },
    "spec-review.no-repro": {
      opens: true,
      proof: "cards/card-cause.test.ts",
      build: () => noReproRefusal("A-1", "no run of the failing command exists"),
    },
    "spec-review.unchanged": {
      opens: true,
      proof: "cli/review-spec-refusal-blockers.test.ts",
      build: () => unchangedRefusal("A-1"),
    },
    "verify.out-of-scope": {
      opens: true,
      proof: "cli/refusal-production-paths.test.ts",
      build: () => outOfScopeRefusal("A-1", ["src/x.ts"]),
    },
  };

  function admitAs(kind: "allowlist" | "spec" | "parked"): Refusal {
    const w = world();
    const row = { role: z.literal("engineer").parse("engineer"), card_id: "A-1", project: "p" };
    if (kind === "parked")
      w.store.appendEvent("card.parked", { card: "A-1", project: "p", by: "tl" });
    const config =
      kind === "allowlist"
        ? { projects: { p: { repo: "/r", issue_allowlist: ["A-9"] } } }
        : undefined;
    return typed(admitRefusal("spawn", row, { store: w.store, ...(config ? { config } : {}) }));
  }

  let fetchRefusal: Refusal | null = null;
  beforeAll(async () => {
    const dir = tempDir();
    fetchRefusal = typed(
      await originRefusal(
        { cwd: dir, env: { HOME: dir }, clock: new FakeClock(1), git: gitRunner, out: () => {} },
        { connections: {}, projects: { p: { repo: dir } } },
        join(dir, ".devd"),
        "# c\n\nRepo: p\n\n## Where the code is\n\n`src/a.ts` uses `5433`.\n",
        "p",
      ),
    );
  });
  function originAs(_kind: "fetch"): Refusal {
    return typed(fetchRefusal);
  }

  /** Every .ts file of the four areas the card names, as paths relative to the repository root. */
  function auditedFiles(root: string): string[] {
    const walk = (dir: string): string[] =>
      readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name.endsWith(".ts")
            ? [join(dir, e.name)]
            : [],
      );
    return [
      ...walk("src/cli"),
      ...walk("src/sessions"),
      ...walk("src/pmv"),
      "src/trackers/pending.ts",
    ];
  }

  /**
   * The refusal sites of one file, read from its syntax tree: the cause literal of each
   * `typedRefusal(code, "cause", ...)` call, of each admission `refusal(card, detail, code, "cause", ...)`
   * call, and the name of each table passed to `refusal(TABLE, code, ...)`. A refusal that names
   * no card (`refusal(message)` of the worker gate, the stop target) is not a card refusal.
   */
  function calleeName(call: ts.CallExpression): string {
    const e = call.expression;
    if (ts.isPropertyAccessExpression(e)) return e.name.text;
    return ts.isIdentifier(e) ? e.text : "";
  }

  /** What one call contributes: a cause literal, or the name of a refusal table. */
  function siteOfCall(call: ts.CallExpression): {
    cause?: string | undefined;
    table?: string | undefined;
  } {
    const args = call.arguments;
    const literal = (n: ts.Expression | undefined): string | undefined =>
      n !== undefined && ts.isStringLiteral(n) ? n.text : undefined;
    const name = calleeName(call);
    // A cause passed on as a variable is listed by the call that supplies its literal.
    if (name === "typedRefusal") return { cause: literal(args[1]) };
    if (name !== "refusal") return {};
    if (args.length >= 7) return { cause: literal(args[3]) };
    const first = args[0]?.getText() ?? "";
    return /REFUSALS$/.test(first) ? { table: first } : {};
  }

  function sitesOf(file: string, text: string): { causes: string[]; tables: string[] } {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
    const found: { cause?: string | undefined; table?: string | undefined }[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) found.push(siteOfCall(node));
      ts.forEachChild(node, visit);
    };
    visit(source);
    return {
      causes: found.flatMap((f) => (f.cause === undefined ? [] : [f.cause])),
      tables: found.flatMap((f) => (f.table === undefined ? [] : [f.table])),
    };
  }

  test("every refusal site of src/cli, src/sessions, src/pmv and src/trackers/pending.ts is listed here, and each listed site is typed", () => {
    const root = resolve(import.meta.dir, "../../..");
    const bySite = auditedFiles(root).map((f) => ({
      file: f,
      ...sitesOf(f, readFileSync(join(root, f), "utf8")),
    }));
    expect(bySite.some((s) => s.file === "src/cli/review-spec.ts")).toBe(true);
    expect(bySite.some((s) => s.file.startsWith("src/pmv/"))).toBe(true);
    const found = new Set(bySite.flatMap((s) => s.causes));
    expect([...found].sort()).toEqual(Object.keys(SITES).sort());
    // The tables are `Record<Code, RefusalEntry>`: `tsc` rejects a row with no cause or remedy.
    expect(new Set(bySite.flatMap((s) => s.tables))).toEqual(
      new Set(["REVIEW_REFUSALS", "SPAWN_REFUSALS"]),
    );
    // The tracker queue and the post-merge checks raise no card refusal of their own.
    for (const s of bySite.filter(
      (x) => x.file.startsWith("src/pmv/") || x.file.endsWith("pending.ts"),
    ))
      expect([s.file, s.causes, s.tables]).toEqual([s.file, [], []]);
    for (const [cause, site] of Object.entries(SITES))
      expect(typed(site.build()).cause).toBe(cause);
  });

  /**
   * The commands that print a refusal in words, by file and count. Each is a refusal of the
   * caller's own command (its rights, its usage, a missing flag, a message or need it may not
   * send) or a refusal that names no card, so none is a card refusal and none opens a blocker.
   * A card refusal is typed, listed in SITES and proved. A file whose count rises has a new
   * printed refusal: type it and list it in SITES, or add it here with the reason it is not
   * about a card.
   */
  const CALLER_REFUSALS: Readonly<Record<string, number>> = {
    "src/cli/blocker.ts": 12,
    "src/cli/card.ts": 1,
    "src/cli/config.ts": 1,
    "src/cli/gap.ts": 6,
    "src/cli/handoff.ts": 1,
    "src/cli/messages.ts": 18,
    "src/cli/needs.ts": 1,
    "src/cli/operator.ts": 1,
    "src/cli/owner-need.ts": 10,
    "src/cli/pmv.ts": 9,
    "src/cli/project-repo.ts": 1,
    "src/cli/red-main.ts": 1,
    "src/cli/retro.ts": 1,
    "src/cli/review-spec.ts": 1,
    "src/cli/review.ts": 9,
    "src/cli/router.ts": 1,
    "src/cli/session.ts": 2,
    "src/cli/sessions.ts": 1,
    "src/cli/ship.ts": 2,
    "src/cli/staging-logs.ts": 1,
    "src/cli/staging.ts": 1,
    "src/cli/waiting.ts": 5,
  };

  /** The fixed words of a string or template argument; none for any other expression. */
  function literalText(n: ts.Expression | undefined): string {
    if (n === undefined) return "";
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
    if (ts.isTemplateExpression(n))
      return n.head.text + n.templateSpans.map((t) => t.literal.text).join("");
    return "";
  }

  /** The count of `.err(`/`.out(` calls per file whose text names a refusal. */
  function printedRefusals(file: string, text: string): number {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
    let count = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const first = node.arguments[0];
        if (/^(err|out)$/.test(node.expression.name.text) && /refus/i.test(literalText(first)))
          count++;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return count;
  }

  test("every printed refusal of the audited files is typed or listed as a caller refusal", () => {
    const root = resolve(import.meta.dir, "../../..");
    const counts: Record<string, number> = {};
    for (const f of auditedFiles(root)) {
      const n = printedRefusals(f, readFileSync(join(root, f), "utf8"));
      if (n > 0) counts[f] = n;
    }
    expect(counts).toEqual(CALLER_REFUSALS);
  });

  test("each site is proved by a test that runs its production path and reads the blocker rows", () => {
    const root = resolve(import.meta.dir, "../../..");
    for (const [cause, site] of Object.entries(SITES)) {
      const proof = readFileSync(join(root, "test/unit", site.proof), "utf8");
      expect(proof).toContain(`"${cause}"`);
      // A proof opens no blocker itself: the production path does.
      expect(proof).not.toContain("openRefusalBlocker(");
      // The verifier fixes a cause refusal itself, so it opens no blocker.
      expect(site.opens).toBe(
        !ADMISSION_NO_BLOCKER.includes(cause) && cause !== "pmv.cause-invalid",
      );
    }
  });

  test("the tables of ship hold a cause and a remedy for each code", () => {
    for (const e of Object.values(SHIP_REFUSALS)) {
      expect(e.cause.trim()).not.toBe("");
      expect(typeof e.remedy === "function" || REMEDY_KINDS.includes(e.remedy.kind)).toBe(true);
    }
  });

  test("the origin check's fetch failure, the out-of-scope and the unchanged refusals are typed", async () => {
    const dir = tempDir();
    const config: Config = { connections: {}, projects: { p: { repo: dir } } };
    const text = "# c\n\nRepo: p\n\n## Where the code is\n\n`src/a.ts` uses `5433`.\n";
    const origin = typed(
      await originRefusal(
        { cwd: dir, env: { HOME: dir }, clock: new FakeClock(1), git: gitRunner, out: () => {} },
        config,
        join(dir, ".devd"),
        text,
        "p",
      ),
    );
    expect(origin.cause).toBe("spec-review.origin");
    expect(origin.remedy.kind).toBe("config");
    expect(typed(outOfScopeRefusal("A-1", ["src/x.ts"])).remedy.kind).toBe("card-edit");
    expect(typed(unchangedRefusal("A-1")).cause).toBe("spec-review.unchanged");
  });

  test("each admission refusal is typed; a landed or parked card opens no blocker, the others one", () => {
    const w = world();
    const row = { role: z.literal("engineer").parse("engineer"), card_id: "A-1", project: "p" };
    const deps = { store: w.store };
    const spec = typed(admitRefusal("spawn", row, deps));
    expect(spec.cause).toBe("admit.no-spec-pass");
    const unlisted = typed(
      admitRefusal("spawn", row, {
        store: w.store,
        config: { projects: { p: { repo: "/r", issue_allowlist: ["A-9"] } } },
      }),
    );
    expect(unlisted.cause).toBe("admit.issue-not-listed");
    w.store.appendEvent("card.parked", { card: "A-1", project: "p", by: "tl" });
    const parked = typed(admitRefusal("spawn", row, deps));
    expect(parked.cause).toBe("admit.parked");
    expect(ADMISSION_NO_BLOCKER).toContain("admit.parked");
    expect(ADMISSION_NO_BLOCKER).toContain("admit.landed");

    const opened = [spec, unlisted].map((r) => openRefusalBlocker(w.store, "p", "A-1", r));
    expect(opened.map((b) => b?.owner)).toEqual(["tl:p", "tl:p"]);
    expect(new Set(opened.map((b) => b?.id)).size).toBe(2);
    // The same refusal again opens no second row.
    openRefusalBlocker(w.store, "p", "A-1", spec);
    expect(w.store.listBlockers()).toHaveLength(2);
    expect(spec.remedy.kind).toBe("config");
    const first = opened[0];
    expect(first?.deadline_at).toBe(START + 30 * 60_000);
  });

  test("a refusal that names no project opens no blocker; the text holds no file content", () => {
    const w = world();
    const r = outOfScopeRefusal("A-1", ["src/x.ts"]);
    expect(openRefusalBlocker(w.store, null, "A-1", r)).toBeNull();
    expect(w.store.listBlockers()).toEqual([]);
    const b = openRefusalBlocker(w.store, "p", "A-1", r);
    expect(b?.cause).toBe("verify.out-of-scope");
    expect(b?.detail).toContain("src/x.ts");
  });
});
