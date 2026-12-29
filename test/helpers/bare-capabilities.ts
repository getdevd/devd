import type { TickSeams } from "../../src/tick/types.ts";

/**
 * The capability seam of a tick test that does not read capabilities: every check answers
 * `false`, as on a host with no tool, key or browser, and no shell starts. The real seam
 * runs two or three `sh` probes on each first pass of each machine, which costs a tick
 * about 20 ms and gives a different answer on each host.
 */
export const bareCapabilities: NonNullable<TickSeams["capabilityRun"]> = async (
  _machine,
  items,
) => {
  const answers: Record<string, "false"> = {};
  for (const item of items) answers[item.key] = "false";
  return answers;
};
