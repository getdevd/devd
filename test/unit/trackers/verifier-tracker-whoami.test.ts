import { describe, expect, test } from "bun:test";
import { cardNextRig } from "../../helpers/card-next-rig.ts";

const noKey = { DEVD_TEST_KEY: "" };
const env = {
  ...noKey,
  DEVD_ROLE: "engineer",
  DEVD_SESSION_ID: "v1",
  DEVD_SESSION_SECRET: "test-secret",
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

describe("devd tracker opens its connection by the same verifier rule as devd card", () => {
  test("a verifier row reads the key from poll.env", async () => {
    const t = rig(true);
    await t.devd(["tracker", "whoami", "--project", "p"], env);
    expect(t.built.map((b) => b.apiKey)).toEqual(["fromfile"]);
  });

  test("an engineer row, a wrong secret or DEVD_VERIFIER in env gets no key", async () => {
    const plain = rig(false);
    const wrong = rig(true);
    const flagged = rig(true);
    const cases = [
      { t: plain, res: await plain.devd(["tracker", "whoami", "--project", "p"], env) },
      {
        t: plain,
        res: await plain.devd(["tracker", "whoami", "--project", "p"], {
          ...env,
          DEVD_VERIFIER: "1",
        }),
      },
      {
        t: wrong,
        res: await wrong.devd(["tracker", "whoami", "--project", "p"], {
          ...env,
          DEVD_SESSION_SECRET: "wrong",
        }),
      },
      {
        t: flagged,
        res: await flagged.devd(["tracker", "whoami", "--project", "p"], {
          ...noKey,
          DEVD_VERIFIER: "1",
          DEVD_ROLE: "engineer",
        }),
      },
    ];
    for (const { t, res } of cases) {
      expect(res.code).toBe(2);
      expect(res.err).toContain("DEVD_TEST_KEY");
      expect(t.built).toEqual([]);
    }
  });
});
