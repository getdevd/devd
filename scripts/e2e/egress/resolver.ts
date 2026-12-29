/**
 * The logging resolver of the egress run. It caches nothing and sets every TTL to 0. A name
 * in the --fixed map answers from the map (the `*.unlisted.test` probes); every other
 * name goes to the upstream server. Each A or AAAA answer is logged as {t, name, addr}.
 *
 * usage: bun resolver.ts --listen <addr> --upstream <addr> --log <file> [--fixed <json file>]
 * --fixed: {"<name>": "<ipv4>", ...}; a name that is not in it and ends in .test gets NXDOMAIN.
 */

import { createSocket } from "node:dgram";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { systemClock } from "../../../src/core/clock.ts";
import { answerA, parse, zeroTtls } from "./dns.ts";

const { values } = parseArgs({
  options: {
    listen: { type: "string" },
    upstream: { type: "string" },
    log: { type: "string" },
    fixed: { type: "string" },
  },
});
if (!values.listen || !values.upstream || !values.log) {
  process.stderr.write("usage: resolver.ts --listen a --upstream a --log f [--fixed f]\n");
  process.exit(2);
}
const log = values.log;
const upstream = values.upstream;
const fixed: Record<string, string> = values.fixed
  ? JSON.parse(readFileSync(values.fixed, "utf8"))
  : {};

/**
 * Audit stamps its records with the kernel's coarse clock, which can run a few ms behind real
 * time. A file's mtime is stamped by the same clock. Each lookup is stamped by writing a byte to
 * a clock file and reading its mtime, before the answer goes to the client. A connect that
 * follows the answer is stamped by the kernel after that write, so its audit stamp is never
 * before the lookup's stamp: the order of events is the order of the stamps, with no slack.
 */
const clockFile = `${log}.clock`;

function coarseNow(): number {
  appendFileSync(clockFile, "x");
  return Math.floor(statSync(clockFile).mtimeMs);
}

function record(name: string, addr: string): void {
  appendFileSync(log, `${JSON.stringify({ t: coarseNow(), name, addr })}\n`);
}

const server = createSocket("udp4");
server.on("message", (msg, from) => {
  let q: ReturnType<typeof parse>;
  try {
    q = parse(msg);
  } catch {
    return;
  }
  const fix = fixed[q.qname];
  if (fix !== undefined || q.qname.endsWith(".test")) {
    const out = answerA(msg, fix ?? null);
    if (fix !== undefined && q.qtype === 1) record(q.qname, fix);
    server.send(out, from.port, from.address);
    return;
  }
  const client = createSocket("udp4");
  const cancel = systemClock.timer(5000, () => client.close());
  client.on("message", (reply) => {
    cancel();
    client.close();
    try {
      for (const a of parse(reply).answers) record(q.qname, a.addr);
      server.send(zeroTtls(reply), from.port, from.address);
    } catch {
      // A reply that does not parse is dropped; the client retries.
    }
  });
  client.send(msg, 53, upstream);
});
server.bind(53, values.listen);
