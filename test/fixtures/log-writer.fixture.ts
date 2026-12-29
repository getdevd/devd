/** Test child: appends numbered lines to one log through the logger. usage: <path> <worker> <count> */
import { FakeClock } from "../../src/core/clock.ts";
import { JsonlFileLogger } from "../../src/core/log.ts";

const [path, worker, count] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: <path> <worker> <count>");
const logger = new JsonlFileLogger(path, new FakeClock(1));
for (let i = 0; i < Number(count); i++) {
  logger.log({ kind: "message", level: "info", text: `n=${worker}-${i} ${"x".repeat(60)}` });
}
