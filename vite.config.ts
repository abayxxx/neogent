import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  build: { outDir: "../dist/web", emptyOutDir: true },
  server: {
    port: 5273,
    proxy: { "/api": "http://127.0.0.1:3737" },
  },
});
