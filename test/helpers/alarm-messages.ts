import type { MessageRow, Store } from "../../src/core/store.ts";

/**
 * The stored messages of one kind, oldest first: what an alarm sent. A kind that was split into
 * one kind per role matches by its old name too, `kind-lead` and `kind-em`.
 */
export function messagesOfKind(store: Store, kind: string, to?: string): MessageRow[] {
  const addrs =
    to === undefined ? store.eventsOfKind("alarm.state").map((e) => e.data.message) : null;
  const ids = new Set(addrs);
  const rows =
    to === undefined ? [...ids].map((id) => store.getMessage(Number(id))) : store.messagesOf([to]);
  return rows.filter(
    (m): m is MessageRow =>
      m !== null &&
      (m.message_kind === kind ||
        m.message_kind === `${kind}-lead` ||
        m.message_kind === `${kind}-em`),
  );
}

/** An array whose contents `fill` rewrites before every read, so it follows the store. */
function liveArray<T>(fill: (into: T[]) => void): T[] {
  const target: T[] = [];
  const handler: ProxyHandler<T[]> = {
    get(t, key, receiver) {
      fill(t);
      return Reflect.get(t, key, receiver);
    },
    ownKeys(t) {
      fill(t);
      return Reflect.ownKeys(t);
    },
    getOwnPropertyDescriptor(t, key) {
      fill(t);
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
    has(t, key) {
      fill(t);
      return Reflect.has(t, key);
    },
  };
  return new Proxy(target, handler);
}

/**
 * A list that holds the entries a test's `tell` seam stored and the messages of `kind` to `to`
 * that an alarm stored, oldest first. It reads the store each time it is used.
 */
export function withAlarmTold(
  store: Store,
  pushed: { id: number; text: string }[],
  kind: string,
  to: string,
): { id: number; text: string }[] {
  return liveArray<{ id: number; text: string }>((into) => {
    const rows = [
      ...pushed,
      ...messagesOfKind(store, kind, to).map((m) => ({ id: m.id, text: m.text })),
    ];
    rows.sort((a, b) => a.id - b.id);
    into.length = 0;
    into.push(...rows);
  });
}

/** The alarm messages of `kind`, as the `["tell", to, text]` lines a tell seam used to record; read from the store each time. */
export function alarmArgv(store: Store, kind: string): string[][] {
  return liveArray<string[]>((into) => {
    into.length = 0;
    for (const m of messagesOfKind(store, kind)) into.push(["tell", m.to_addr, m.text]);
  });
}

/** The audit alarm messages as `to|text` lines, oldest first, read from the store each time. */
export function alarmLines(store: () => Store, kindPrefix: string): string[] {
  return liveArray<string>((into) => {
    into.length = 0;
    const s = store();
    for (const e of s.eventsOfKind("alarm.state")) {
      if (typeof e.data.kind !== "string" || !e.data.kind.startsWith(kindPrefix)) continue;
      const m = e.data.message === undefined ? null : s.getMessage(Number(e.data.message));
      if (m !== null) into.push(`${m.to_addr}|${m.text}`);
    }
  });
}

/** A store whose message write throws while `fail.on` is set: the send fails and nothing is kept. */
export function failingSends(store: Store, fail: { on: boolean }): Store {
  return new Proxy(store, {
    get(target, key) {
      if (key === "addDevdMessage")
        return (...args: Parameters<Store["addDevdMessage"]>) => {
          if (fail.on) throw new Error("the send failed");
          return target.addDevdMessage(...args);
        };
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** The audit alarm messages as the tell calls they replaced, read from the store each time. */
export function alarmTells(store: Store, kindPrefix: string) {
  return liveArray<{ argv: readonly string[]; sendAs: string | undefined }>((into) => {
    into.length = 0;
    for (const e of store.eventsOfKind("alarm.state")) {
      if (typeof e.data.kind !== "string" || !e.data.kind.startsWith(kindPrefix)) continue;
      const m = e.data.message === undefined ? null : store.getMessage(Number(e.data.message));
      if (m !== null) into.push({ argv: ["tell", m.to_addr, m.text], sendAs: m.from_addr });
    }
  });
}
