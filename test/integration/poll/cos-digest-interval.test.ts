/** With the operator split on, devd stores one digest a day at `em.digest_at`, and the chief of staff stores none. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { emDigestIntervalSeconds } from "../../../src/core/config.ts";
import { cosRig, T0 } from "../../helpers/cos-rig.ts";
import { run } from "../../helpers/hq-world.ts";

const SEC = 1000;
const HOUR = 3600 * SEC;
const AS_COS = { DEVD_SESSION_ID: "s-em", DEVD_SESSION_SECRET: "test-secret", DEVD_ROLE: "em" };

/** 48 loops of 30 minutes over 24 hours: the wakes (one for the page of each digest, none on a timer) and the digests stored. */
async function day(config: object) {
  const r = cosRig(config);
  mkdirSync(join(r.dot, "locks"), { recursive: true });
  r.addEm();
  for (let t = 0; t < 24 * 3600; t += 1800) {
    r.clock.advance(T0 + t * SEC - r.clock.now());
    await r.pass();
  }
  const digests = r.store
    .messagesOf(["owner"])
    .filter((m) => m.from_addr === "em" && m.text.startsWith("Digest"));
  return { r, wakes: r.typed.filter((x) => x.text === "audit loop").length, digests };
}

test("48 loops in 24 hours store 2 digests: one at the first pass, one at 06:00 the next day", async () => {
  const { r, wakes } = await day({});
  expect(wakes).toBe(2);
  const all = r.store.eventsOfKind("owner.push-class").filter((e) => e.data.push_kind === "digest");
  expect(all).toHaveLength(2);
  // T0 is 08:00 UTC, after the digest hour; the next digest is due at 06:00 UTC, 22 hours later.
  expect(all.map((e) => e.at)).toEqual([T0, T0 + 22 * HOUR]);
});

test("digest_interval_seconds does not change the daily digest with the split on", async () => {
  const { r } = await day({ em: { digest_interval_seconds: 3600 } });
  const all = r.store.eventsOfKind("owner.push-class").filter((e) => e.data.push_kind === "digest");
  expect(all).toHaveLength(2);
});

test("the chief of staff tell of a digest stores nothing, exits 0 and says devd sends it", async () => {
  const r = cosRig();
  r.addEm();
  const before = r.store.messagesOf(["owner"]).length;
  const res = await run(
    ["tell", "owner", "Digest block", "--class", "SUMMARY", "--kind", "digest"],
    {
      home: r.home,
      clock: r.clock,
      env: AS_COS,
    },
  );
  expect(res.code).toBe(0);
  expect(res.out).toContain("devd sends the digest");
  expect(r.store.messagesOf(["owner"])).toHaveLength(before);
  const finding = await run(["tell", "owner", "BLOCKED x", "--kind", "owner-finding"], {
    home: r.home,
    clock: r.clock,
    env: AS_COS,
  });
  expect(finding.code).toBe(0);
  expect(r.store.messagesOf(["owner"])).toHaveLength(before + 1);
});

test("with the split off the default interval is 1 hour and the tell is stored", async () => {
  expect(emDigestIntervalSeconds(cosRig().readConfig())).toBe(43200);
  const r = cosRig({ operator: { enabled: false } });
  expect(emDigestIntervalSeconds(r.readConfig())).toBe(3600);
  r.store.setOperatorOn(false);
  r.addEm();
  const before = r.store.messagesOf(["owner"]).length;
  const res = await run(
    ["tell", "owner", "Digest block", "--class", "SUMMARY", "--kind", "digest"],
    {
      home: r.home,
      clock: r.clock,
      env: AS_COS,
    },
  );
  expect(res.out).not.toContain("devd sends the digest");
  expect(r.store.messagesOf(["owner"])).toHaveLength(before + 1);
});
