export function fixtureReply<Args extends unknown[], T>(
  build: (...args: Args) => T,
): (...args: Args) => Promise<Awaited<T>> {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}
