/**
 * The probe server of the negative controls: accepts a TCP connection on each given
 * address and port and closes it. The connect is the evidence; no TLS is served.
 *
 * usage: bun probe.ts <addr:port> ...
 */
import { createServer } from "node:net";

for (const spec of process.argv.slice(2)) {
  const at = spec.lastIndexOf(":");
  createServer((s) => s.destroy()).listen(Number(spec.slice(at + 1)), spec.slice(0, at));
}
