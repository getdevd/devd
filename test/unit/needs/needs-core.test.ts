import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside a test, so a base without it fails by assertion, not by a load error. */
async function needs() {
  const mod = await import("../../../src/core/needs.ts").catch(() => null);
  expect(mod?.ensureNeeds).toBeDefined();
  if (mod === null) throw new Error("needs.ts did not load");
  return mod;
}

function openStore(clock = new FakeClock(1_000)) {
  const store = Store.open(join(tempDir("needs-"), "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  expect(typeof store.value.addNeed).toBe("function");
  return store.value;
}

test("an install that needs sudo, a system package or a card credential is refused as machine level", async () => {
  const { credentialVarsOf, repoLevelRefusal } = await needs();
  const card = credentialVarsOf("Call the API with STRIPE_API_KEY set.");
  expect(card).toEqual(["STRIPE_API_KEY"]);
  expect(repoLevelRefusal("sudo make", [])).toContain("machine");
  expect(repoLevelRefusal("apt-get install x", [])).toContain("machine");
  expect(repoLevelRefusal('curl -H "k: $STRIPE_API_KEY" x', card)).toContain("machine");
  expect(repoLevelRefusal("uv sync", card)).toBeNull();
  expect(repoLevelRefusal("bun install --frozen-lockfile", card)).toBeNull();
});

test("a failing check runs check, install, check, then the criterion, with one install", async () => {
  const { ensureNeeds, storeNeeds } = await needs();
  const store = openStore();
  store.addNeed("r", "probe", "install", "check");
  const log: string[] = [];
  let installed = false;
  const runner = async (cmd: string) => {
    log.push(cmd);
    if (cmd === "install") installed = true;
    return cmd === "check" ? installed : true;
  };
  const blocked = await ensureNeeds(storeNeeds(store), "r", runner);
  if (blocked === null) log.push("criterion");
  expect(log).toEqual(["check", "install", "check", "criterion"]);
  expect(store.listNeeds("r")[0]?.status).toBe("ready");
});

test("a passing check runs no install", async () => {
  const { ensureNeeds, storeNeeds } = await needs();
  const store = openStore();
  store.addNeed("r", "probe", "install", "check");
  const log: string[] = [];
  const blocked = await ensureNeeds(storeNeeds(store), "r", async (cmd) => {
    log.push(cmd);
    return true;
  });
  expect(blocked).toBeNull();
  expect(log).toEqual(["check"]);
});

test("a check that always fails leaves the need missing after one or two installs and names it", async () => {
  const { ensureNeeds, storeNeeds } = await needs();
  const store = openStore();
  store.addNeed("r", "probe", "install", "check");
  let installs = 0;
  const blocked = await ensureNeeds(storeNeeds(store), "r", async (cmd) => {
    if (cmd === "install") installs += 1;
    return false;
  });
  expect(blocked).toBe("probe");
  expect(installs).toBeGreaterThanOrEqual(1);
  expect(installs).toBeLessThanOrEqual(2);
  expect(store.listNeeds("r")[0]?.status).toBe("missing");
});

test("the status is installing during the install, then ready or missing, and wait returns after", async () => {
  const { ensureNeed, storeNeeds, waitNeed } = await needs();
  const clock = new FakeClock(1_000);
  const store = openStore(clock);
  store.addNeed("r", "good", "install", "check");
  store.addNeed("r", "bad", "install", "check-bad");
  const seen: string[] = [];
  let up = false;
  // `devd needs install` sets this before it starts the detached process.
  store.setNeedStatus("r", "good", "installing");
  const good = ensureNeed(
    { install: "install", check_cmd: "check" },
    async (cmd) => {
      if (cmd === "install") {
        seen.push(store.listNeeds("r").find((n) => n.name === "good")?.status ?? "");
        up = true;
        return true;
      }
      return up;
    },
    (s) => {
      store.setNeedStatus("r", "good", s);
    },
  );
  const waited = waitNeed(storeNeeds(store), "r", "good", clock);
  await good;
  expect(seen).toEqual(["installing"]);
  expect(await waited).toBe("ready");
  expect(store.listNeeds("r").find((n) => n.name === "good")?.status).toBe("ready");
  await ensureNeed(
    { install: "i", check_cmd: "c" },
    async () => false,
    (s) => {
      store.setNeedStatus("r", "bad", s);
    },
  );
  expect(await waitNeed(storeNeeds(store), "r", "bad", clock)).toBe("missing");
});

test("a need still installing after the install budget is set missing by the wait", async () => {
  const { storeNeeds, waitNeed } = await needs();
  const clock = new FakeClock(0);
  const store = openStore(clock);
  store.addNeed("r", "lost", "install", "check");
  store.setNeedStatus("r", "lost", "installing");
  // No process runs the install: only the deadline ends the wait.
  expect(await waitNeed(storeNeeds(store), "r", "lost", clock)).toBe("missing");
  expect(store.listNeeds("r")[0]?.status).toBe("missing");
  expect(clock.now()).toBeGreaterThan(60 * 60_000);
});
