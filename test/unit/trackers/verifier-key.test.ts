import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardNextRig } from "../../helpers/card-next-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

const noKey = { DEVD_TEST_KEY: "" };
const create = (): string[] => {
  const bodyFile = join(tempDir(), "body.md");
  writeFileSync(bodyFile, "## Problem\n\nx\n");
  return [
    "create",
    "disposable",
    "--body-file",
    bodyFile,
    "--type",
    "bug",
    "--priority",
    "low",
    "--project",
    "p",
  ];
};

function rig(verifier: boolean) {
  const t = cardNextRig();
  t.withStore((s) =>
    s.insertSession({
      session_id: "v1",
      name: "ver:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: "v1",
      cwd: "/w",
      status: "running",
      started_at: 1,
      ...(verifier ? { verifier: true } : {}),
    }),
  );
  t.writePollEnv("DEVD_TEST_KEY=fromfile\n");
  return t;
}
const env = {
  ...noKey,
  DEVD_ROLE: "engineer",
  DEVD_SESSION_ID: "v1",
  DEVD_SESSION_SECRET: "test-secret",
};

describe("a verifier session reads the tracker key from poll.env", () => {
  test("card create works for a verifier row, and the key stays out of env", async () => {
    const t = rig(true);
    const res = await t.cli(create(), env);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/[A-Z]+-\d+/);
    expect(t.built.map((b) => b.apiKey)).toEqual(["fromfile"]);
  });

  test("no verifier row, a wrong secret, or DEVD_VERIFIER in env gets no key", async () => {
    const plain = rig(false);
    const wrong = rig(true);
    const flagged = rig(true);
    const cases = [
      { t: plain, res: await plain.cli(create(), env) },
      { t: plain, res: await plain.cli(create(), { ...env, DEVD_VERIFIER: "1" }) },
      { t: wrong, res: await wrong.cli(create(), { ...env, DEVD_SESSION_SECRET: "wrong" }) },
      {
        t: flagged,
        res: await flagged.cli(create(), { ...noKey, DEVD_VERIFIER: "1", DEVD_ROLE: "engineer" }),
      },
    ];
    for (const { t, res } of cases) {
      expect(res.code).toBe(2);
      expect(res.err).toContain("DEVD_TEST_KEY");
      expect(t.built).toEqual([]);
    }
  });
});
