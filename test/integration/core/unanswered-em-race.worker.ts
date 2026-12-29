import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { pollOnce } from "../../../src/poll/poll.ts";
import { awaitStart } from "../../helpers/race.ts";

const [dir, index, path, now] = Bun.argv.slice(2);
if (!dir || !index || !path || !now) throw new Error("missing arguments");
const clock = new FakeClock(Number(now));
const opened = Store.open(path, clock);
if (!opened.ok) throw new Error(opened.error.kind);
awaitStart(dir, index);
await pollOnce({
  store: opened.value,
  clock,
  config: {},
  env: {},
  tracker: () => {
    throw new Error("no tracker");
  },
});
opened.value.close();
