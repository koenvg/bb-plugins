export const resolveSyncFixture = <T>(compute: () => T): Promise<Awaited<T>> => {
  try {
    return Promise.resolve(compute());
  } catch (error) {
    return Promise.reject(error);
  }
};

export const fixtureReply =
  <Args extends unknown[], T>(
    build: (...args: Args) => T,
  ): ((...args: Args) => Promise<Awaited<T>>) =>
  (...args: Args): Promise<Awaited<T>> =>
    resolveSyncFixture(() => build(...args));
