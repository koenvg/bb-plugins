import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  root: fileURLToPath(new URL("../../", import.meta.url)),
  server: {
    allowedHosts: [".koenvg.be"],
    hmr: { clientPort: 443 },
    host: "127.0.0.1",
    port: 4179,
    strictPort: true,
  },
});
