import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    emptyOutDir: true,
    lib: {
      cssFileName: "preview",
      entry: fileURLToPath(new URL("./preview.tsx", import.meta.url)),
      fileName: () => "preview.js",
      formats: ["es"],
    },
    outDir: "public/project-settings-preview",
    rollupOptions: { output: { inlineDynamicImports: true } },
    target: "esnext",
  },
  // The SDK slot harness uses React's act(), which needs the development build.
  define: { "process.env.NODE_ENV": JSON.stringify("development") },
  plugins: [
    {
      generateBundle() {
        this.emitFile({
          fileName: "index.html",
          source: readFileSync(new URL("./index.html", import.meta.url), "utf8"),
          type: "asset",
        });
        this.emitFile({
          fileName: "table.html",
          source: readFileSync(new URL("./index.html", import.meta.url), "utf8"),
          type: "asset",
        });
      },
      name: "fixture-preview-html",
    },
  ],
  publicDir: false,
  resolve: { alias: { "@": fileURLToPath(new URL("../../", import.meta.url)) } },
  root: fileURLToPath(new URL("../../", import.meta.url)),
});
