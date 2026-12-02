export const createHiddenPins = function createHiddenPins() {
  const hidden = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    has(id: string) {
      return hidden.has(id);
    },
    hide(id: string) {
      if (hidden.has(id)) {
        return;
      }
      hidden.add(id);
      notify();
    },
    show(id: string) {
      if (hidden.delete(id)) {
        notify();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export type HiddenPins = ReturnType<typeof createHiddenPins>;
