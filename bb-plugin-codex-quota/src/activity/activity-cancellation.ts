/** Settle promptly on cancellation, even when an injected adapter ignores its signal. */
export const abortable = function abortable<T>(
  task: Promise<T>,
  signal: AbortSignal,
  fallback: T,
): Promise<T> {
  const { promise, resolve } = Promise.withResolvers<T>();
  const abort = () => resolve(fallback);

  const finish = (value: T) => {
    signal.removeEventListener("abort", abort);
    resolve(value);
  };
  void (async () => {
    let value: T;
    try {
      value = await task;
    } catch {
      value = fallback;
    }
    finish(value);
  })();
  if (signal.aborted) {
    resolve(fallback);
    return promise;
  }
  signal.addEventListener("abort", abort, { once: true });
  return promise;
};
