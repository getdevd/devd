/** What the tick send sites share: a tell seam that stores in a real store, and a tick context. */
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import type { CommandResult, TellFn } from "../../../src/tick/types.ts";
import { fakeFactory } from "../fake-tracker.ts";
import { StubRunner } from "../stub-runner.ts";
import { tempDir } from "../tmp.ts";
import { NOW, type Ran } from "./kit.ts";

const OK: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

/** The tick's `devd tell`, stored in `store` as the nested command stores it: `[tell, to, text]`. */
export function storeTell(store: Store): TellFn {
  return async (argv, _before, sendAs, kind) => {
    const to = argv[1];
    const text = argv[2];
    if (to === undefined || text === undefined) throw new Error(`a tell with no text: ${argv}`);
    store.addMessage({ kind, type: "message", from: sendAs ?? "devd", to, text });
    return OK;
  };
}

const never = async (): Promise<never> => {
  throw new Error("no such call");
};

/** A store on a file, so a site may run a second store on it. */
export function fileStore(clock = new FakeClock(NOW)): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** A tick context over `store`; its `tell` stores the notice. `over` replaces any field. */
export function tickCtx(store: Store, clock: FakeClock, over: Partial<TickCtx> = {}): TickCtx {
  const home = tempDir();
  return {
    config: {},
    env: { HOME: home },
    tracker: fakeFactory({}).factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: {
      store,
      clock,
      runner: new StubRunner(),
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
    },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: storeTell(store),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
    ...over,
  };
}

/** A merged card with a title, as the release rules read it. */
export function mergedCard(store: Store, id: string, title: string, repo: string, at: number) {
  store.upsertCard({
    card_id: CardId.parse(id),
    repo,
    card_class: null,
    spawn_time: null,
    merge_time: at,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  store.saveCardText({
    card_id: LinearId.parse(id),
    connection: "c",
    title,
    description: "",
    saved_at: 1,
  });
}

/** Runs `call` on `store` and returns what it stored after the rows that were there before. */
export async function ranOn(store: Store, call: () => Promise<unknown> | unknown): Promise<Ran> {
  const after = store.maxMessageId();
  await call();
  return { store, after };
}
