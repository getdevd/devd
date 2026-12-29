import { describe, expect, test } from "bun:test";
import {
  classifyGcloud,
  type DeleteTarget,
  parseDeleteTargets,
  parseGcloud,
  unlisted,
} from "../../../src/sessions/gcloud-delete";

const g = (...w: string[]) => parseGcloud(["gcloud", ...w]);
const section = (body: string) => `# Card\n\n## Delete targets\n${body}`;

describe("parseGcloud", () => {
  test("splits options and positionals", () => {
    const r = g("--project=p", "compute", "instances", "delete", "x", "--zone", "z", "--quiet");
    expect(r.track).toBe("ga");
    expect(r.positionals).toEqual(["compute", "instances", "delete", "x"]);
    expect([...r.options]).toEqual([
      ["project", "p"],
      ["zone", "z"],
      ["quiet", true],
    ]);
    expect(g("compute", "--project", "p", "instances", "delete", "x").positionals).toEqual([
      "compute",
      "instances",
      "delete",
      "x",
    ]);
  });
  test("tracks", () => {
    expect(g("beta", "compute", "instances", "delete", "x")).toMatchObject({
      track: "beta",
      positionals: ["compute", "instances", "delete", "x"],
    });
    expect(g("alpha", "compute").track).toBe("alpha");
    const r = g("compute", "beta");
    expect(r.track).toBe("ga");
    expect(r.positionals).toEqual(["compute", "beta"]);
  });
  test("option values", () => {
    const r = g("compute", "instances", "delete", "--foo", "x");
    expect(r.positionals).toEqual(["compute", "instances", "delete", "x"]);
    expect(r.options.get("foo")).toBe(true);
    expect(g("--keep-disks=data").options.get("keep-disks")).toBe("data");
    expect(g("--keep-disks", "data").options.get("keep-disks")).toBe("data");
    expect(g("--project").options.get("project")).toBe("");
    expect(g("--zone", "a", "--zone", "b").options.get("zone")).toBe("b");
    expect(g("-q").options.get("q")).toBe(true);
    const after = g("x", "--", "--quiet");
    expect(after.positionals).toEqual(["x", "--quiet"]);
    expect(after.options.has("quiet")).toBe(false);
    expect(g("--", "beta")).toMatchObject({ track: "ga", positionals: ["beta"] });
    expect(g("beta", "--", "alpha")).toMatchObject({ track: "beta", positionals: ["alpha"] });
  });
});

describe("classifyGcloud", () => {
  test("checked commands", () => {
    expect(classifyGcloud(["compute", "instances", "delete", "a", "b"])).toEqual({
      kind: "checked",
      command: "instances-delete",
      names: ["a", "b"],
    });
    expect(classifyGcloud(["compute", "disks", "delete", "a"])).toEqual({
      kind: "checked",
      command: "disks-delete",
      names: ["a"],
    });
    expect(classifyGcloud(["compute", "snapshots", "delete", "a"])).toMatchObject({
      command: "snapshots-delete",
    });
    expect(classifyGcloud(["compute", "images", "delete"])).toEqual({
      kind: "checked",
      command: "images-delete",
      names: [],
    });
  });
  test("other classes", () => {
    expect(classifyGcloud(["compute", "instances", "set-disk-auto-delete", "x"])).toEqual({
      kind: "auto-delete",
    });
    expect(classifyGcloud(["sql", "instances", "delete", "x"])).toEqual({
      kind: "unsupported-delete",
      path: "sql instances delete",
    });
    expect(classifyGcloud(["compute", "forwarding-rules", "delete", "r"])).toEqual({
      kind: "unsupported-delete",
      path: "compute forwarding-rules delete",
    });
    expect(classifyGcloud(["compute", "instances", "describe", "delete"])).toEqual({
      kind: "unsupported-delete",
      path: "compute instances describe delete",
    });
    for (const p of [
      ["compute", "instances", "list"],
      ["compute", "instances", "stop", "x"],
      ["compute", "instances", "describe", "x"],
    ]) {
      expect(classifyGcloud(p)).toEqual({ kind: "other" });
    }
  });
});

describe("parseDeleteTargets", () => {
  test("valid section ends at next heading", () => {
    const text = section(
      "\n- gce-instance vm-1\n\n- gce-disk d1\n\n- gce-image img\n\n## Other\n- gce-disk nope\n",
    );
    expect(parseDeleteTargets(text)).toEqual({
      ok: true,
      targets: [
        { kind: "gce-instance", name: "vm-1" },
        { kind: "gce-disk", name: "d1" },
        { kind: "gce-image", name: "img" },
      ],
    });
  });
  test("section at end of text, trailing spaces", () => {
    expect(parseDeleteTargets(section("- gce-snapshot s1  "))).toEqual({
      ok: true,
      targets: [{ kind: "gce-snapshot", name: "s1" }],
    });
  });
  test("missing, empty, repeated", () => {
    expect(parseDeleteTargets("# Card\n")).toEqual({
      ok: false,
      reason: "no Delete targets section",
    });
    expect(parseDeleteTargets(section("\n\n## Other\n"))).toEqual({
      ok: false,
      reason: "Delete targets section is empty",
    });
    expect(parseDeleteTargets(section("- gce-disk a\n## Delete targets\n- gce-disk b\n"))).toEqual({
      ok: false,
      reason: "more than one Delete targets section",
    });
  });
  test("repeated heading wins over a bad line", () => {
    const r = parseDeleteTargets(section("- vm x\n## Delete targets\n- gce-disk a\n"));
    expect(r).toEqual({ ok: false, reason: "more than one Delete targets section" });
  });
  test("bad lines quote the line", () => {
    for (const bad of [
      "- gce-instance dev-*",
      "- vm x",
      "- gce-disk A_b",
      "* gce-disk x",
      "- gce-disk x extra",
    ]) {
      const r = parseDeleteTargets(section(`- gce-disk ok\n${bad}\n`));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(bad);
    }
  });
  test("fences", () => {
    expect(parseDeleteTargets("```\n## Delete targets\n- gce-disk x\n```\n")).toEqual({
      ok: false,
      reason: "no Delete targets section",
    });
    expect(
      parseDeleteTargets(section("```\nanything goes\n## Other\n```\n- gce-disk x\n")),
    ).toEqual({
      ok: true,
      targets: [{ kind: "gce-disk", name: "x" }],
    });
  });
  test("name limits", () => {
    const ok = (n: string) => parseDeleteTargets(section(`- gce-disk ${n}`)).ok;
    expect(ok("a")).toBe(true);
    expect(ok(`a${"b".repeat(62)}`)).toBe(true);
    expect(ok(`a${"b".repeat(63)}`)).toBe(false);
    expect(ok("abc-")).toBe(false);
    expect(ok("1abc")).toBe(false);
  });
});

describe("unlisted", () => {
  const disk: DeleteTarget = { kind: "gce-disk", name: "a" };
  const targets = [disk];
  test("returns missing entries once, kind-sensitive", () => {
    const inst: DeleteTarget = { kind: "gce-instance", name: "a" };
    expect(unlisted(targets, [disk, inst, inst])).toEqual([inst]);
    expect(unlisted(targets, [])).toEqual([]);
  });
});
