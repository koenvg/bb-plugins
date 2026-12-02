import { test as base, expect } from "@playwright/test";

export const test = base.extend<{ localOnly: undefined }>({
  localOnly: [
    async ({ context, page, baseURL }, runFixture) => {
      const errors: string[] = [];
      const external: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === baseURL) {
          return route.continue();
        }
        external.push(route.request().url());
        return route.abort();
      });
      try {
        await runFixture(undefined);
      } finally {
        expect(errors, "No browser exceptions").toEqual([]);
        expect(external, "No attempted external traffic").toEqual([]);
      }
    },
    { auto: true },
  ],
});
export { expect } from "@playwright/test";
