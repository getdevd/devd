/**
 * Checks one negative control of the egress run: the control's run must FAIL and name its
 * host, with a connect under the expected unit. Exit 0 means the control behaved.
 *
 * usage: bun control.ts --run <dir> --allowlist <network.json> --name <label> --host <host>
 *        [--unit session|poll]
 * A control with `--host` set to an address names a fixture connect with no lookup.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  checkControl,
  checkRun,
  POLL_MAIN,
  POLL_UNIT,
  readLines,
  readProcs,
  SESSION_MAIN,
  SESSION_UNIT,
} from "./check.ts";

const loose = z.any();

const { values } = parseArgs({
  options: {
    run: { type: "string" },
    allowlist: { type: "string" },
    name: { type: "string" },
    host: { type: "string" },
    unit: { type: "string" },
    kind: { type: "string" },
    also: { type: "string", multiple: true },
    sets: { type: "string" },
  },
});
if (!values.run || !values.allowlist || !values.name || !values.host) {
  process.stderr.write(
    "usage: control.ts --run <dir> --allowlist f --name n --host h [--unit session|poll]\n",
  );
  process.exit(2);
}
const dir = values.run;
const read = (f: string) => readLines(join(dir, f), loose);
const report = checkRun({
  resolved: read("resolver.jsonl"),
  dropped: read("dropped.jsonl"),
  news: read("news.jsonl"),
  execs: read("execs.jsonl"),
  connects: read("connects.jsonl"),
  procs: readProcs(join(dir, "procs.jsonl")),
  allowlist: JSON.parse(readFileSync(values.allowlist, "utf8")),
  sets: values.sets === undefined ? {} : JSON.parse(readFileSync(values.sets, "utf8")),
});
const unit =
  values.unit === "session" ? SESSION_UNIT : values.unit === "poll" ? POLL_UNIT : undefined;
const main =
  values.unit === "session" ? SESSION_MAIN : values.unit === "poll" ? POLL_MAIN : undefined;
const KindArg = z.enum(["unlisted", "unnamed", "ambiguous"]).optional();
const parsedKind = KindArg.safeParse(values.kind);
if (!parsedKind.success) {
  process.stderr.write("control.ts: --kind must be unlisted, unnamed or ambiguous\n");
  process.exit(2);
}
const kind = parsedKind.data;
const verdict = checkControl(report, {
  name: values.name,
  host: values.host,
  unit,
  ...(main === undefined ? {} : { main }),
  ...(kind === undefined ? {} : { kind }),
  also: values.also ?? [],
});
process.stdout.write(`${verdict.ok ? "OK" : "BROKEN"} ${verdict.why}\n`);
process.exit(verdict.ok ? 0 : 1);
