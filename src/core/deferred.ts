/**
 * An error that says "not now", not "failed": the work waits for a later pass. Code that
 * turns errors into warnings or records lets this one through.
 */
export class Deferred extends Error {}
