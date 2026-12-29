/**
 * scripts/test-run.sh, the test gate, on fake test trees (part 5 of 5; the helpers are in
 * test/helpers/test-run-fixture.ts). The cases run at once: each has its own root and its own
 * system temp dir, and every case proves the gate removes its run root when it ends.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { pollUntil } from "../../helpers/race.ts";
import {
  awaitReady,
  caseDir,
  failures,
  GATE_MS,
  gate,
  TEST_MS,
  type Tree,
  UNIT_OK,
} from "../../helpers/test-run-fixture.ts";

describe("scripts/test-run.sh: two integration files at once", () => {
  const names = (...ns: string[]) => ns.map((n) => `test/integration/${n}.test.ts`);

  /**
   * A stub file that logs its start and end to `log`, runs `body` (shell) and ends with its
   * exit code. `afterEnd` (shell) runs once the end line is logged. `body` ends at once or waits, bounded, for its partner's ready file.
   */
  function stub(log: string, name: string, body = "", afterEnd = ""): string {
    return `echo "start ${name}" >> "${log}"\n(\n${body}\n)\nrc=$?\necho "end ${name}" >> "${log}"\n${afterEnd}exit $rc\n`;
  }

  /** A pair of stub bodies that overlap: each marks itself ready and waits for the other. */
  function pair(dir: string, mine: string, other: string, after = ""): string {
    return `echo 1 > "${dir}/${mine}.ready"\n${awaitReady(`${dir}/${other}.ready`)}${after}`;
  }

  async function overlapGate(
    work: string,
    files: Readonly<Record<string, string>>,
    extra: Partial<Tree> = {},
  ) {
    const all: Record<string, string> = { ...UNIT_OK };
    const budgets: Record<string, number> = {};
    for (const [name, text] of Object.entries(files)) {
      all[`test/integration/${name}.test.ts`] = text;
      budgets[`${name}.test.ts`] = 30;
    }
    const r = await gate({
      files: all,
      budgets,
      git: true,
      env: { DEVD_TEST_RUN_CORES: "4" },
      ...extra,
    });
    const tsv = readFileSync(join(r.root, ".git/devd-test-run/integration.tsv"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => l.split("\t"));
    const logPath = join(work, "log");
    const events = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => l.split(" "))
      : [];
    return { ...r, tsv, events };
  }

  /** The most files running at once, and each file's start count, from the log. */
  function shape(events: readonly string[][]) {
    const running = new Set<string>();
    const starts = new Map<string, number>();
    let peak = 0;
    for (const [kind, name = ""] of events) {
      if (kind === "start") {
        running.add(name);
        starts.set(name, (starts.get(name) ?? 0) + 1);
        peak = Math.max(peak, running.size);
      } else running.delete(name);
    }
    return { peak, starts };
  }

  test.concurrent(
    "a failing file of two overlapped ones fails the gate and is named, whichever it is",
    async () => {
      for (const failing of ["b-left", "c-right"]) {
        const work = caseDir();
        const log = join(work, "log");
        const body = (me: string, other: string) =>
          pair(work, me, other, me === failing ? "exit 1\n" : "");
        const r = await overlapGate(work, {
          "b-left": stub(log, "b-left", body("b-left", "c-right")),
          "c-right": stub(log, "c-right", body("c-right", "b-left")),
        });
        expect(r.code).toBe(1);
        expect(failures(r.out)).toEqual([`  test/integration/${failing}.test.ts failed (exit 1)`]);
        expect(shape(r.events).peak).toBe(2);
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "the result is the same when the second file ends before the first",
    async () => {
      for (const failing of ["b-left", "c-right"]) {
        const work = caseDir();
        const log = join(work, "log");
        // The later file (c-right) ends first: it writes its done marker after its end line is
        // logged, and the earlier one waits for that marker before it logs its own end line.
        const done = `${work}/c-right.done`;
        const early = pair(work, "b-left", "c-right", awaitReady(done));
        const late = pair(work, "c-right", "b-left");
        const r = await overlapGate(work, {
          "b-left": stub(log, "b-left", early + (failing === "b-left" ? "exit 1\n" : "")),
          "c-right": stub(
            log,
            "c-right",
            late + (failing === "c-right" ? "exit 1\n" : ""),
            `echo 1 > "${done}"\n`,
          ),
        });
        expect(r.events.map((e) => e.join(" "))).toContain("end c-right");
        expect(r.events.findIndex((e) => e.join(" ") === "end c-right")).toBeLessThan(
          r.events.findIndex((e) => e.join(" ") === "end b-left"),
        );
        expect(r.code).toBe(1);
        expect(failures(r.out)).toEqual([`  test/integration/${failing}.test.ts failed (exit 1)`]);
      }
    },
    TEST_MS,
  );

  test.concurrent(
    "the gate returns only after both overlapped files have ended",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const r = await overlapGate(work, {
        // The left file fails at once; the right one ends later, after the left one is done.
        "b-left": stub(
          log,
          "b-left",
          `${pair(work, "b-left", "c-right")}echo 1 > "${work}/b.done"\nexit 1\n`,
        ),
        "c-right": stub(
          log,
          "c-right",
          `${pair(work, "c-right", "b-left", awaitReady(`${work}/b.done`))}sleep 0.3\n: > "${work}/c.ended"\n`,
        ),
      });
      expect(r.code).toBe(1);
      expect(existsSync(join(work, "c.ended"))).toBe(true);
      expect(r.events.map((e) => e.join(" "))).toContain("end c-right");
    },
    TEST_MS,
  );

  test.concurrent(
    "with one file left, it runs alone",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const r = await overlapGate(work, {
        "b-left": stub(log, "b-left", pair(work, "b-left", "c-right")),
        "c-right": stub(log, "c-right", pair(work, "c-right", "b-left")),
        "d-last": stub(log, "d-last", "sleep 0.2"),
      });
      expect(r.code).toBe(0);
      const lines = r.events.map((e) => e.join(" "));
      const start = lines.indexOf("start d-last");
      const end = lines.indexOf("end d-last");
      expect(start).toBeGreaterThan(-1);
      // Everything before it has ended, and nothing starts or ends inside its span.
      expect(end).toBe(start + 1);
      expect(lines.slice(0, start).filter((l) => l.startsWith("start"))).toHaveLength(
        lines.slice(0, start).filter((l) => l.startsWith("end")).length,
      );
    },
    TEST_MS,
  );

  test.concurrent(
    "every discovered file runs exactly once and never more than two at the same time",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const files = ["a-first", "b-one", "c-two", "d-three", "e-four", "f-five", "g-six"];
      const r = await overlapGate(
        work,
        Object.fromEntries(files.map((n) => [n, stub(log, n, "sleep 0.1")])),
      );
      expect(r.code).toBe(0);
      const { peak, starts } = shape(r.events);
      expect(peak).toBeLessThanOrEqual(2);
      expect(Object.fromEntries(starts)).toEqual(Object.fromEntries(files.map((n) => [n, 1])));
      expect(r.tsv.map((row) => row[0]).sort()).toEqual(names(...files).sort());
      expect(r.tsv.map((row) => row[3])).toEqual(files.map(() => "pass"));
    },
    TEST_MS,
  );

  test.concurrent(
    "a run that skips a file fails, and so does a run that repeats one",
    async () => {
      // Shell array expansions, built apart so the string holds no template placeholder.
      const all = `"$\{integration_files[@]}"`;
      const loop = `for f in ${all}; do`;
      const cases: [string, string, RegExp][] = [
        ["skip", `for f in "$\{integration_files[@]:0:2}"; do`, /ran 2 of 3 files/],
        ["repeat", `for f in ${all} "$\{integration_files[1]}"; do`, /more than once/],
      ];
      for (const [, replacement, message] of cases) {
        const work = caseDir();
        const log = join(work, "log");
        const r = await overlapGate(
          work,
          {
            "a-first": stub(log, "a-first"),
            "b-one": stub(log, "b-one"),
            "c-two": stub(log, "c-two"),
          },
          { scriptEdit: (script) => script.replace(loop, replacement) },
        );
        expect(r.code).toBe(1);
        expect(failures(r.out).join("\n")).toMatch(message);
      }
    },
    TEST_MS,
  );
  test.concurrent(
    "the shared binary is built once, before any file, and the first two files overlap",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const ready = join(work, "build.ready");
      const release = join(work, "build.release");
      // The build holds at a barrier: it says it is ready, then waits (bounded) for the release.
      const build = `echo "build-start" >> "${log}"\necho 1 > "${ready}"\n${awaitReady(release)}: > "$1"\necho "build-end" >> "${log}"`;
      // No file puts the binary in the cache: the two start together, or the barrier fails.
      const gateRun = overlapGate(
        work,
        {
          "a-left": stub(log, "a-left", pair(work, "a-left", "b-right")),
          "b-right": stub(log, "b-right", pair(work, "b-right", "a-left")),
        },
        { env: { DEVD_TEST_RUN_CORES: "4", DEVD_TEST_RUN_BUILD_CMD: build } },
      );
      // While the build is held, the log holds the build start and no file start. The
      // release and the wait for the gate come last, whatever the checks do.
      let held = false;
      let whileHeld: string[] = [];
      try {
        held = await pollUntil(() => existsSync(ready), 60_000);
        whileHeld = readFileSync(log, "utf8")
          .split("\n")
          .filter((l) => l !== "");
      } finally {
        writeFileSync(release, "1\n");
        await gateRun.catch(() => undefined);
      }
      const r = await gateRun;
      expect(held).toBe(true);
      expect(whileHeld).toEqual(["build-start"]);
      expect(r.code).toBe(0);
      const lines = r.events.map((e) => e.join(" "));
      expect(lines.filter((l) => l === "build-start")).toHaveLength(1);
      expect(lines.indexOf("build-end")).toBeGreaterThan(lines.indexOf("build-start"));
      const firstFile = lines.findIndex((l) => l.startsWith("start "));
      expect(firstFile).toBeGreaterThan(lines.indexOf("build-end"));
      // Both start before either ends.
      const startsEnd = Math.max(lines.indexOf("start a-left"), lines.indexOf("start b-right"));
      const endsStart = Math.min(lines.indexOf("end a-left"), lines.indexOf("end b-right"));
      expect(startsEnd).toBeLessThan(endsStart);
      expect(shape(r.events).peak).toBe(2);
    },
    TEST_MS,
  );

  test.concurrent(
    "a failed shared build fails the gate and starts no file",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const r = await overlapGate(
        work,
        {
          "a-left": stub(log, "a-left"),
          "b-right": stub(log, "b-right"),
        },
        { env: { DEVD_TEST_RUN_CORES: "4", DEVD_TEST_RUN_BUILD_CMD: "exit 1" } },
      );
      expect(r.code).toBe(1);
      expect(failures(r.out)).toEqual(["  the devd binary build failed (exit 1)"]);
      expect(r.events).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "a free slot takes the next file as soon as any file ends, not when the oldest does",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      // a-slow ends only after c-third has started. With a wait for the oldest file, c-third
      // could not start until a-slow was reaped, so a-slow would give up and fail.
      const r = await overlapGate(work, {
        "a-slow": stub(log, "a-slow", awaitReady(`${work}/c-third.ready`)),
        "b-quick": stub(log, "b-quick", "true"),
        "c-third": stub(log, "c-third", `echo 1 > "${work}/c-third.ready"\n`),
      });
      expect(r.code).toBe(0);
      const order = r.events.map((e) => e.join(" "));
      const at = (line: string) => order.indexOf(line);
      expect(at("start c-third")).toBeGreaterThan(at("end b-quick"));
      expect(at("start c-third")).toBeLessThan(at("end a-slow"));
      expect(shape(r.events).peak).toBe(2);
    },
    TEST_MS,
  );

  test.concurrent(
    "a failing file that is not the oldest is named while the oldest still runs",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      // a-slow ends only after b-fail has failed and its slot was reaped for c-after to start.
      const r = await overlapGate(work, {
        "a-slow": stub(log, "a-slow", awaitReady(`${work}/c-after.ready`)),
        "b-fail": stub(log, "b-fail", "exit 1"),
        "c-after": stub(log, "c-after", `echo 1 > "${work}/c-after.ready"\n`),
      });
      expect(r.code).toBe(1);
      expect(failures(r.out)).toEqual(["  test/integration/b-fail.test.ts failed (exit 1)"]);
      expect(shape(r.events).starts.get("c-after")).toBe(1);
      expect(r.tsv.map((row) => row[3]).sort()).toEqual(["failed", "pass", "pass"]);
    },
    TEST_MS,
  );

  test.concurrent(
    "DEVD_TEST_RUN_FILE_JOBS sets the number of files at once, whatever the cores",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      // Two groups of three: a file ends only when its whole group has started.
      const names = ["g0", "g1", "g2", "h0", "h1", "h2"];
      const body = (i: number) => {
        const mine = names.slice(Math.floor(i / 3) * 3, Math.floor(i / 3) * 3 + 3);
        const me = names[i] ?? "";
        return `echo 1 > "${work}/${me}.ready"\n${mine
          .filter((n) => n !== me)
          .map((n) => awaitReady(`${work}/${n}.ready`))
          .join("")}`;
      };
      const r = await overlapGate(
        work,
        Object.fromEntries(names.map((n, i) => [n, stub(log, n, body(i))])),
        { env: { DEVD_TEST_RUN_CORES: "16", DEVD_TEST_RUN_FILE_JOBS: "3" } },
      );
      expect(r.code).toBe(0);
      expect(shape(r.events).peak).toBe(3);
    },
    TEST_MS,
  );

  test.concurrent(
    "six files on two slots each run once, and never more than two at a time",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const names = ["f0", "f1", "f2", "f3", "f4", "f5"];
      const r = await overlapGate(
        work,
        Object.fromEntries(names.map((n) => [n, stub(log, n, "sleep 0.1")])),
      );
      expect(r.code).toBe(0);
      const { peak, starts } = shape(r.events);
      expect(peak).toBeLessThanOrEqual(2);
      expect([...starts.entries()]).toEqual(names.map((n) => [n, 1]));
      expect(r.tsv).toHaveLength(6);
    },
    TEST_MS,
  );

  test.concurrent(
    "a full gate runs one file per core at once from 8 cores up, else half, and at least one",
    async () => {
      for (const [cores, want] of Object.entries({
        "1": 1,
        "2": 1,
        "4": 2,
        "7": 3,
        "8": 8,
        "12": 12,
      })) {
        const work = caseDir();
        const log = join(work, "log");
        // Two groups of `want` files. A file ends only when all of its group has started, so
        // the run passes only if `want` files run at once; the peak shows it never runs more.
        const names = Array.from({ length: want * 2 }, (_, i) => `f${String(i).padStart(2, "0")}`);
        const body = (i: number) => {
          const mine = names.slice(Math.floor(i / want) * want, Math.floor(i / want) * want + want);
          const me = names[i] ?? "";
          const others = mine.filter((n) => n !== me);
          return `echo 1 > "${work}/${me}.ready"\n${others.map((n) => awaitReady(`${work}/${n}.ready`)).join("")}`;
        };
        const r = await overlapGate(
          work,
          {
            ...Object.fromEntries(names.map((n, i) => [n, stub(log, n, body(i))])),
          },
          { env: { DEVD_TEST_RUN_CORES: cores } },
        );
        expect(r.code).toBe(0);
        expect(shape(r.events).peak).toBe(want);
      }
    },
    TEST_MS,
  );
});

describe("scripts/test-run.sh: the shared devd binary", () => {
  /** Every build the case started: one line per call of the build entry, whatever bun it ran. */
  const buildCount = (rows: readonly string[][]) =>
    rows.filter((l) => l[0] === "build-entry").length;
  /** An integration file that asks the real helper for the binary and runs what it returns. */
  const probe = (log: string) => {
    const helper = JSON.stringify(join(REPO_ROOT, "test/helpers/cli.ts"));
    const direct = JSON.stringify(join(REPO_ROOT, "test/helpers/gate-binary.ts"));
    const code = `import { buildHostBinary } from ${helper};\nimport { gateBinary } from ${direct};\nfor (const p of [await buildHostBinary(), gateBinary(process.env)]) {\nconst r = Bun.spawnSync([p], { timeout: 10_000, killSignal: "SIGKILL" });\nconsole.log(p, r.stdout.toString().trim());\n}`;
    return `echo "int-start $(date +%s%N) $DEVD_TEST_BINARY" >> "${log}"\n"$REAL_BUN" -e '${code}' >> "${log}.ran"\n`;
  };
  const files = (log: string, extra: Record<string, string> = {}) => ({
    "test/integration/a.test.ts": probe(log),
    "test/integration/b.test.ts": probe(log),
    ...extra,
  });
  const budgets = { "a.test.ts": 30, "b.test.ts": 30 };
  const lines = (log: string) =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => l.split(" "))
      : [];
  const envFor = (log: string, more: Record<string, string> = {}) => {
    return {
      FAKE_BUILD_LOG: log,
      DEVD_BUILD_LOG: log,
      // The gate's own default build entry, not the stub the other cases use.
      DEVD_TEST_RUN_BUILD_CMD: "",
      REAL_BUN: process.execPath,
      ...more,
    };
  };

  test.concurrent(
    "the whole gate tree builds the binary once, and the build ends before the first integration test starts",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const r = await gate({
        files: { ...UNIT_OK, ...files(log) },
        budgets,
        env: envFor(log),
      });
      expect(r.code).toBe(0);
      const rows = lines(log);
      expect(buildCount(rows)).toBe(1);
      const end = BigInt(rows.find((l) => l[0] === "build-end")?.[1] ?? "-1");
      const starts = rows.filter((l) => l[0] === "int-start").map((l) => BigInt(l[1] ?? "0"));
      expect(starts).toHaveLength(2);
      expect(end > 0n).toBe(true);
      expect(starts.every((t) => t >= end)).toBe(true);
    },
    TEST_MS,
  );

  test.concurrent(
    "a second run of the build command in the gate, through the existing variable, is counted",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const r = await gate({
        files: { ...UNIT_OK, ...files(log) },
        budgets,
        env: envFor(log),
        scriptEdit: (script) =>
          script.replace(
            /^(\s*)(supervise "\$limit" "the devd binary build" bash -c "\$build_cmd" build "\$bin_path")$/m,
            (_m, ind: string, call: string) => `${ind}${call}\n${ind}${call}`,
          ),
      });
      expect(r.code).toBe(0);
      // The count the case above expects to be 1 is 2 for this mutated gate.
      expect(buildCount(lines(log))).toBe(2);
    },
    TEST_MS,
  );

  test.concurrent(
    "builds made by integration files through an absolute path, a relative path or a short-lived run are counted",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      writeFileSync(join(work, "x.ts"), "console.log(1);\n");
      const r = await gate({
        files: {
          ...UNIT_OK,
          ...files(log, {
            // The real bun by its absolute path, a light bundle of a one-line file.
            "test/integration/c.test.ts": `DEVD_BUILD_FLAGS= DEVD_TEST_RUN_BUILD_BUN="$REAL_BUN" bash scripts/build-binary.sh "${work}/y.js" "${work}/x.ts"\n`,
            // A relative output and entry path, from another directory.
            "test/integration/d.test.ts": `s="$PWD/scripts/build-binary.sh"; cd "${work}" && DEVD_BUILD_FLAGS= DEVD_TEST_RUN_BUILD_BUN="$REAL_BUN" bash "$s" ./z.js ./x.ts\n`,
            // A builder that ends at once.
            "test/integration/e.test.ts": `DEVD_TEST_RUN_BUILD_BUN=true bash scripts/build-binary.sh "${work}/q.js"\n`,
          }),
        },
        budgets: { ...budgets, "c.test.ts": 30, "d.test.ts": 30, "e.test.ts": 30 },
        env: envFor(log),
      });
      expect(r.code).toBe(0);
      const rows = lines(log);
      expect(rows.filter((l) => l[0] === "build-start")).toHaveLength(1);
      // The gate's own build and the three above.
      expect(buildCount(rows)).toBe(4);
      expect(existsSync(join(work, "y.js")) && existsSync(join(work, "z.js"))).toBe(true);
    },
    TEST_MS,
  );

  test.concurrent(
    "every integration helper runs the gate's binary, never a decoy at the default path",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const bin = join(work, "elsewhere", "devd");
      const r = await gate({
        files: { ...UNIT_OK, ...files(log) },
        budgets,
        env: envFor(log, { DEVD_TEST_RUN_BINARY: bin, FAKE_BUILD_DECOY: "1" }),
      });
      expect(r.code).toBe(0);
      const ran = readFileSync(`${log}.ran`, "utf8")
        .split("\n")
        .filter((l) => l !== "");
      expect(ran).toEqual(Array(4).fill(`${bin} gate-binary`));
    },
    TEST_MS,
  );

  test.concurrent(
    "the integration helpers fail when the gate path names no file, whatever sits at the default path",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const bin = join(work, "elsewhere", "devd");
      const cache = join(work, "cache");
      mkdirSync(cache);
      writeFileSync(join(cache, "devd"), "#!/bin/sh\necho decoy\n");
      chmodSync(join(cache, "devd"), 0o755);
      const cli = JSON.stringify(join(REPO_ROOT, "test/helpers/cli.ts"));
      const direct = JSON.stringify(join(REPO_ROOT, "test/helpers/gate-binary.ts"));
      const code = `import { buildHostBinary } from ${cli};\nimport { gateBinary } from ${direct};\nconst a = await buildHostBinary().catch((e) => "ERR " + e.message);\nlet b = "";\ntry { b = gateBinary(process.env); } catch (e) { b = "ERR " + (e as Error).message; }\nconsole.log(a);\nconsole.log(b);`;
      const out = await exec({
        cmd: process.execPath,
        args: ["-e", code],
        purpose: "test: the helpers fail on a missing gate path",
        timeoutMs: GATE_MS,
        env: childEnv(
          join(work, "home"),
          envFor(log, { DEVD_TEST_BINARY: bin, DEVD_TEST_RUN_CACHE: cache }),
        ),
      });
      const rows = out.stdout.split("\n").filter((l) => l !== "");
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toContain("ERR");
      expect(rows[1]).toContain(bin);
    },
    TEST_MS,
  );

  test.concurrent(
    "the helper has no fallback build when the gate gave no binary",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const helper = join(REPO_ROOT, "test/helpers/cli.ts");
      const code = `import { buildHostBinary } from ${JSON.stringify(helper)};\nconsole.log(await buildHostBinary().catch((e) => "ERR " + e.message));`;
      const out = await exec({
        cmd: process.execPath,
        args: ["-e", code],
        purpose: "test: the helper has no fallback build",
        timeoutMs: GATE_MS,
        env: childEnv(join(work, "home"), envFor(log)),
      });
      expect(out.stdout).toContain("ERR DEVD_TEST_BINARY");
      expect(lines(log)).toEqual([]);
    },
    TEST_MS,
  );

  test.concurrent(
    "an old binary is gone before the build starts, and a failed build stops the gate before any integration test",
    async () => {
      const work = caseDir();
      const log = join(work, "log");
      const bin = join(work, "old", "devd");
      mkdirSync(join(work, "old"));
      writeFileSync(bin, "#!/bin/sh\necho old-binary\n");
      chmodSync(bin, 0o755);
      const r = await gate({
        files: { ...UNIT_OK, ...files(log) },
        budgets,
        env: envFor(log, { DEVD_TEST_RUN_BINARY: bin, FAKE_BUILD_FAIL: "1" }),
      });
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("the devd binary build failed");
      const rows = lines(log);
      expect(rows.filter((l) => l[0] === "build-start")).toHaveLength(1);
      expect(rows.filter((l) => l[0] === "stale-present")).toEqual([]);
      expect(existsSync(bin)).toBe(false);
      expect(rows.filter((l) => l[0] === "int-start")).toHaveLength(0);
    },
    TEST_MS,
  );
});
