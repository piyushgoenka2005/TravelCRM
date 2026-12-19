import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { handleApiRequest } from "./server/apiHandler.mjs";

function neonApiPlugin(): Plugin {
  return {
    name: "neon-api-middleware",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req as { url?: string }).url;
        if (!url || !url.startsWith("/api/")) {
          next();
          return;
        }
        void handleApiRequest(req, res);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), neonApiPlugin()],
  server: {
    port: 5173,
  },
});
