import { GhFailureError, ghFailureText } from "./gh-failure";

export type Written<T> = { ok: true; value: T } | { ok: false; message: string };

export const write = async function write<T>(run: () => Promise<T>): Promise<Written<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof GhFailureError) {
      return { message: ghFailureText(error.failure), ok: false };
    }
    if (error instanceof Error) {
      return { message: error.message, ok: false };
    }
    throw error;
  }
};
