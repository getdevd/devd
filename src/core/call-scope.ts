import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The scope of one call that has a deadline. `run()` joins the signal of the scope it
 * starts in, so a call that passes its deadline kills every child it started, with no
 * signal passed down through each function between them.
 */
export type CallScope = {
  readonly signal: AbortSignal;
  readonly label: string;
  /** The longest this call may take, in ms. */
  readonly limitMs: number;
  /** Exit promises of actual child processes owned by this scope, independent of output streams. */
  readonly children?: Set<Promise<unknown>>;
};

const scopes = new AsyncLocalStorage<CallScope>();

/** The scope the running code was called in, or undefined when it has no deadline. */
export const currentCallScope = (): CallScope | undefined => scopes.getStore();

export const inCallScope = <T>(scope: CallScope, body: () => T): T => scopes.run(scope, body);
