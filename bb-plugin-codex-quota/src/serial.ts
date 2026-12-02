export const whileAsync = async function whileAsync(step: () => Promise<boolean>): Promise<void> {
  const steps = function* steps() {
    for (;;) {
      yield step();
    }
  };
  for await (const keepGoing of steps()) {
    if (!keepGoing) {
      break;
    }
  }
};

export const forEachSerial = async function forEachSerial<T>(
  items: Iterable<T>,
  work: (item: T) => Promise<unknown>,
): Promise<void> {
  const steps = function* steps() {
    for (const item of items) {
      yield work(item);
    }
  };
  for await (const result of steps()) {
    void result;
  }
};

export const someSerial = async function someSerial<T>(
  items: Iterable<T>,
  predicate: (item: T) => Promise<boolean>,
): Promise<boolean> {
  const steps = function* steps() {
    for (const item of items) {
      yield predicate(item);
    }
  };
  for await (const matched of steps()) {
    if (matched) {
      return true;
    }
  }
  return false;
};

export const everySerial = async function everySerial<T>(
  items: Iterable<T>,
  predicate: (item: T) => Promise<boolean>,
): Promise<boolean> {
  const steps = function* steps() {
    for (const item of items) {
      yield predicate(item);
    }
  };
  for await (const valid of steps()) {
    if (!valid) {
      return false;
    }
  }
  return true;
};
