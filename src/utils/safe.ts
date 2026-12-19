/**
 * Surface an error thrown by a user callback WITHOUT interrupting the caller —
 * same contract as a DOM event listener: other listeners still run and the error
 * shows up in the console / global error handlers (`window.onerror`, Sentry…).
 */
export function reportHandlerError(err: unknown): void {
  if (typeof reportError === 'function') {
    reportError(err);
  } else {
    setTimeout(() => { throw err; });
  }
}

/** Call every fn with `args`; one throwing never prevents the rest from running. */
export function callAll<A extends unknown[]>(fns: Iterable<(...args: A) => void>, ...args: A): void {
  for (const fn of fns) {
    try {
      fn(...args);
    } catch (err) {
      reportHandlerError(err);
    }
  }
}
