import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const apiPort = Number(process.env.API_PORT ?? 8787);
if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) throw new Error("API_PORT must be a valid TCP port");
const apiOrigin = `http://localhost:${apiPort}`;

const buildId = process.env.FOXBAN_BUILD_ID?.trim() || crypto.randomUUID();

function foxbanBuildIdPlugin(id: string): Plugin {
  const versionPayload = JSON.stringify({ buildId: id });
  return {
    name: "foxban-build-id",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "foxban-version.json",
        source: versionPayload,
      });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url && (req.url === "/foxban-version.json" || req.url.startsWith("/foxban-version.json?"))) {
          res.statusCode = 200;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          res.end(versionPayload);
          return;
        }
        next();
      });
    },
  };
}

const source = (path: string) => fileURLToPath(new URL(`./src/${path}`, import.meta.url));

/**
 * `vite --mode demo` (ADR 0132): the typed API client, the socket factory and the demo shell resolve to
 * their in-browser versions under `src/demo/`, so only the demo build contains them. Matched on the
 * resolved file, so every import path of a module is swapped; the demo modules' own type-only imports
 * of the originals are erased before resolution.
 */
function demoModulesPlugin(): Plugin {
  const swaps = new Map([
    [source("lib/api.ts"), source("demo/api.ts")],
    [source("lib/socket-factory.ts"), source("demo/socket-factory.ts")],
    [source("lib/demo-shell.ts"), source("demo/shell.tsx")],
  ]);
  return {
    name: "foxban-demo-modules",
    enforce: "pre",
    async resolveId(id, importer, options) {
      const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
      return (resolved && swaps.get(resolved.id)) ?? null;
    },
  };
}

export default defineConfig(({ mode }) => ({
  define: {
    __FOXBAN_BUILD_ID__: JSON.stringify(buildId),
  },
  plugins: [foxbanBuildIdPlugin(buildId), ...(mode === "demo" ? [demoModulesPlugin()] : []), react(), tailwindcss()],
  // The demo's static files, kept apart from the instance's `dist`.
  build: mode === "demo" ? { outDir: "dist-demo" } : {},
  server: {
    port: Number(process.env.VITE_PORT ?? 5173),
    // The demo has no instance behind it: nothing is proxied.
    proxy: mode === "demo" ? undefined : {
      "/boards": { target: apiOrigin, ws: true, changeOrigin: true },
      "/presence": { target: apiOrigin, ws: true, changeOrigin: true },
      "/auth": { target: apiOrigin, changeOrigin: true },
      "/me": { target: apiOrigin, changeOrigin: true },
      "^/mcp(?:/|$)": { target: apiOrigin, changeOrigin: true },
      "/users": { target: apiOrigin, changeOrigin: true },
      "/invites": { target: apiOrigin, changeOrigin: true },
      "/github-app": { target: apiOrigin, changeOrigin: true },
      "/workspaces": { target: apiOrigin, changeOrigin: true },
      "/access-changes": { target: apiOrigin, changeOrigin: true },
    },
  },
}));

