import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev, proxy API/media/gateway to a local mosaic-server.
const target = process.env.MOSAIC_SERVER || "http://localhost:8080";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target, ws: true },
      "/media": target,
    },
  },
  build: { chunkSizeWarningLimit: 1200 },
});
