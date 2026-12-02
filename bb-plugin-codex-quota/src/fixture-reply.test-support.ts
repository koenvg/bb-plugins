export function resolveSyncFixture<T>(compute: () => T): Promise<Awaited<T>> {
  try {
    return Promise.resolve(compute());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function fixtureReply<Args extends unknown[], T>(
  build: (...args: Args) => T,
): (...args: Args) => Promise<Awaited<T>> {
  return (...args: Args): Promise<Awaited<T>> => resolveSyncFixture(() => build(...args));
}
