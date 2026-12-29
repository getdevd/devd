import { clearAlarm, sendAlarm } from "../core/alarm.ts";
import { HQ_MACHINE, hqDisk } from "../core/config.ts";
import { type DiskReading, diskThresholds, recordDiskReading } from "../machines/disk.ts";
import type { TickCtx } from "./pass.ts";

/**
 * Rule: reads the disk use of each worker root and keeps the last reading as an event, so
 * `devd spawn` can use it. Tells the EM when the state of a worker is new: its state is
 * `warning` or `critical`, so a rise from warning to critical tells once more. A reading above
 * the warning line ends the alarm, so a new rise tells again. A failed or missing reading changes nothing, and a worker recorded as not running is not read.
 */
export async function diskUse(ctx: TickCtx, _project: string): Promise<void> {
  // HQ's own reading is stored for the resource gate; HQ has no worker notice.
  const own = ctx.seams.hostDisk?.() ?? null;
  if (own !== null) {
    const { criticalBytes } = diskThresholds(hqDisk(ctx.config));
    recordDiskReading(
      ctx.store,
      HQ_MACHINE,
      own.percent,
      own.availableBytes,
      own.availableBytes < criticalBytes,
      true,
    );
  }
  const read = ctx.seams.worker.diskUse;
  if (read === undefined) return;
  for (const machine of Object.keys(ctx.config.machines ?? {}).sort()) {
    if (machine === HQ_MACHINE) continue;
    // A machine recorded as not running is not asked: the call would fail or wake it.
    if ((ctx.store.getMachinePower(machine)?.state ?? "running") !== "running") continue;
    const reading = await read(machine);
    if (reading !== null) await observe(ctx, machine, reading);
  }
}

async function observe(ctx: TickCtx, machine: string, reading: DiskReading | number) {
  const { percent, availableBytes } =
    typeof reading === "number" ? { percent: reading, availableBytes: undefined } : reading;
  const { warningBytes, criticalBytes } = diskThresholds(ctx.config.machines?.[machine]?.disk);
  const critical = availableBytes !== undefined && availableBytes < criticalBytes;
  const warning = availableBytes !== undefined && availableBytes < warningBytes;
  recordDiskReading(ctx.store, machine, percent, availableBytes, critical);
  if (!critical && !warning) {
    clearAlarm(ctx.store, "worker-disk-full", machine);
    return;
  }
  const free =
    availableBytes === undefined
      ? ""
      : `, with ${(availableBytes / 1024 ** 3).toFixed(1)} GiB free`;
  const admission = critical ? "; devd is holding new work on this worker" : "";
  const line = `worker ${machine} disk is ${percent}% full${free}${admission}`;
  sendAlarm(
    ctx.store,
    { kind: "worker-disk-full", subject: machine, state: critical ? "critical" : "warning" },
    { kind: "worker-disk-full", type: "message", from: "owner", to: "em", text: line },
  );
}
