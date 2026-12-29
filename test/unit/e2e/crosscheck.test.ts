import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

const load = async () => {
  const mod = await import("../../../scripts/e2e/crosscheck.ts").catch(() => null);
  expect(mod?.verifyReportAgainstBundle).toBeDefined();
  const bundle = await import("../../../scripts/e2e/bundle.ts");
  if (!mod) throw new Error("crosscheck module missing");
  return { check: mod.verifyReportAgainstBundle, writeBundle: bundle.writeBundle };
};

const PROV = { binary_sha256: "b", installer_sha256: "i", plugin_sha256: "p" };
const GOOD = { run_id: "r1", result: { pass: true }, provenance: PROV, sessions: ["s1"] };
const GOOD_PARTS = { run: { run_id: "r1" }, session: { ids: ["s1"] } };

async function setup(opts: { report?: unknown; parts?: Record<string, unknown> } = {}) {
  const { check, writeBundle } = await load();
  const root = tempDir("crosscheck-");
  const bundleDir = join(root, "bundle");
  writeBundle(bundleDir, { machine: "m1", parts: opts.parts ?? GOOD_PARTS });
  const reportPath = join(root, "report.json");
  const report = "report" in opts ? opts.report : GOOD;
  writeFileSync(reportPath, typeof report === "string" ? report : JSON.stringify(report));
  return {
    check,
    root,
    bundleDir,
    reportPath,
    run: (m = "m1", id = "r1") => check(reportPath, bundleDir, m, PROV, id),
  };
}

const fail = (reason: string) => ({ ok: false, reason });

describe("verifyReportAgainstBundle", () => {
  test("matching report and bundle pass", async () => {
    expect((await setup()).run()).toEqual({ ok: true });
  });

  test("machine and hash mismatches are bundle invalid", async () => {
    const s = await setup();
    expect(s.run("m2")).toEqual(fail("bundle invalid: machine mismatch"));
    const f = join(s.bundleDir, "run.json");
    const text = readFileSync(f, "utf8");
    writeFileSync(f, text.replace("r1", "r2"));
    expect(s.run()).toEqual(fail("bundle invalid: hash mismatch"));
  });

  test("run part problems give run id mismatch", async () => {
    expect((await setup({ parts: { run: { run_id: "r2" } } })).run()).toEqual(
      fail("run id mismatch"),
    );
    expect((await setup({ parts: { other: { run_id: "r1" } } })).run()).toEqual(
      fail("run id mismatch"),
    );
    expect((await setup({ parts: { run: {} } })).run()).toEqual(fail("run id mismatch"));
  });

  test("non-passing results give report failed", async () => {
    for (const result of [{ pass: false }, undefined, { pass: "true" }]) {
      const s = await setup({ report: { ...GOOD, result } });
      expect(s.run()).toEqual(fail("report failed"));
    }
  });

  test("bad reports give bad report", async () => {
    const s = await setup({ report: '{"run_id": "r1",' });
    expect(s.run()).toEqual(fail("bad report"));
    expect(s.check(join(s.root, "none.json"), s.bundleDir, "m1", PROV, "r1")).toEqual(
      fail("bad report"),
    );
    expect((await setup({ report: { ...GOOD, run_id: 5 } })).run()).toEqual(fail("bad report"));
    expect((await setup({ report: { result: { pass: true } } })).run()).toEqual(fail("bad report"));
  });

  test("checks run in the documented order", async () => {
    const s = await setup({ report: { ...GOOD, result: { pass: false } } });
    expect(s.run("m2")).toEqual(fail("bundle invalid: machine mismatch"));
    const t = await setup({
      report: { ...GOOD, result: { pass: false } },
      parts: { run: { run_id: "r2" } },
    });
    expect(t.run()).toEqual(fail("run id mismatch"));
    const u = await setup({ parts: { run: { run_id: "r1" } } });
    expect(u.check(join(u.root, "none.json"), u.bundleDir, "m2", PROV, "r1")).toEqual(
      fail("bad report"),
    );
  });

  test("missing bundle dir and non-JSON run part do not throw", async () => {
    const s = await setup();
    expect(s.check(s.reportPath, join(s.root, "nope"), "m1", PROV, "r1")).toEqual(
      fail("bundle invalid: missing manifest"),
    );
    const text = "not json\n";
    writeFileSync(join(s.bundleDir, "run.json"), text);
    const m = join(s.bundleDir, "manifest.json");
    const man = JSON.parse(readFileSync(m, "utf8"));
    man.parts.run = createHash("sha256").update(text).digest("hex");
    writeFileSync(m, JSON.stringify(man));
    expect(s.run()).toEqual(fail("run id mismatch"));
  });

  describe("expected hashes", () => {
    const prov = PROV;
    const rep = (provenance: unknown) => ({
      ...GOOD,
      ...(provenance === undefined ? { provenance: undefined } : { provenance }),
    });

    test("matching expected passes; a report with no provenance fails", async () => {
      const s = await setup({ report: rep(prov) });
      expect(s.check(s.reportPath, s.bundleDir, "m1", prov, "r1")).toEqual({ ok: true });
      const n = await setup({ report: rep(undefined) });
      expect(n.run()).toEqual(fail("provenance mismatch"));
    });

    test("differing, missing or non-string hashes give provenance mismatch", async () => {
      const cases = [
        { ...prov, binary_sha256: "x" },
        { ...prov, installer_sha256: "x" },
        { ...prov, plugin_sha256: "x" },
        undefined,
        { ...prov, plugin_sha256: 5 },
      ];
      for (const p of cases) {
        const s = await setup({ report: rep(p) });
        expect(s.check(s.reportPath, s.bundleDir, "m1", prov, "r1")).toEqual(
          fail("provenance mismatch"),
        );
      }
    });

    test("provenance mismatch comes after run id and before report failed", async () => {
      const a = await setup({
        report: { ...GOOD, result: { pass: false }, provenance: { ...prov, plugin_sha256: "x" } },
      });
      expect(a.run()).toEqual(fail("provenance mismatch"));
      const b = await setup({ report: GOOD, parts: { run: { run_id: "r2" } } });
      expect(b.run()).toEqual(fail("run id mismatch"));
    });
  });

  describe("sessions", () => {
    const rep = (sessions: unknown, pass = true) => ({
      run_id: "r1",
      result: { pass },
      provenance: PROV,
      ...(sessions === undefined ? {} : { sessions }),
    });
    const parts = (session?: unknown) => ({
      run: { run_id: "r1" },
      ...(session === undefined ? {} : { session }),
    });

    test("listed ids pass; absent sessions fail", async () => {
      const s = await setup({
        report: rep(["s1", "s2"]),
        parts: parts({ ids: ["s1", "s2", "s3"] }),
      });
      expect(s.run()).toEqual({ ok: true });
      expect((await setup({ report: rep(undefined) })).run()).toEqual(fail("session mismatch"));
    });

    test("unknown id, empty, number and string sessions give session mismatch", async () => {
      for (const sessions of [["s1", "s9"], [], [5], "s1", null]) {
        const s = await setup({ report: rep(sessions), parts: parts({ ids: ["s1"] }) });
        expect(s.run()).toEqual(fail("session mismatch"));
      }
    });

    test("missing, invalid or wrongly shaped session part gives session mismatch", async () => {
      expect((await setup({ report: rep(["s1"]), parts: parts() })).run()).toEqual(
        fail("session mismatch"),
      );
      expect((await setup({ report: rep(["s1"]), parts: parts({}) })).run()).toEqual(
        fail("session mismatch"),
      );
      expect((await setup({ report: rep(["s1"]), parts: parts({ ids: "s1" }) })).run()).toEqual(
        fail("session mismatch"),
      );
      const s = await setup({ report: rep(["s1"]), parts: parts({ ids: ["s1"] }) });
      const text = "not json\n";
      writeFileSync(join(s.bundleDir, "session.json"), text);
      const m = join(s.bundleDir, "manifest.json");
      const man = JSON.parse(readFileSync(m, "utf8"));
      man.parts.session = createHash("sha256").update(text).digest("hex");
      writeFileSync(m, JSON.stringify(man));
      expect(s.run()).toEqual(fail("session mismatch"));
    });

    test("session mismatch comes after provenance and before report failed", async () => {
      const prov = PROV;
      const a = await setup({ report: rep(["s9"], false), parts: parts({ ids: ["s1"] }) });
      expect(a.run()).toEqual(fail("session mismatch"));
      const b = await setup({
        report: { ...rep(["s9"]), provenance: { ...prov, plugin_sha256: "x" } },
        parts: parts({ ids: ["s1"] }),
      });
      expect(b.check(b.reportPath, b.bundleDir, "m1", prov, "r1")).toEqual(
        fail("provenance mismatch"),
      );
    });
  });

  describe("run id named by the caller", () => {
    test("an older matching report and bundle fail for a new run id", async () => {
      const s = await setup();
      expect(s.run("m1", "r2")).toEqual(fail("run id mismatch"));
    });
  });
});
