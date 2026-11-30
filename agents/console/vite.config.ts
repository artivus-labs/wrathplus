import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// `bun run dev` proxies the API to a running `bun run agent dashboard` (default port 17900).
export default defineConfig({
  plugins: [solid()],
  build: { target: "es2022", outDir: "dist" },
  server: { proxy: { "/api": "http://127.0.0.1:17900" } },
});
