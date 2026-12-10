import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/openui/skyburn/",
  plugins: [react()],
  build: {
    outDir: "dist/client",
    sourcemap: false,
  },
  server: {
    port: 5174,
    proxy: {
      "/api": "http://127.0.0.1:3850",
      "^/openui/?$": "http://127.0.0.1:3850",
      "/openui/assets": "http://127.0.0.1:3850",
    },
  },
});
