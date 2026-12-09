import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { INSTANCE_PATHS, instancePathPattern, SOCKET_PATHS } from "./src/lib/instance-paths.ts";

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

// Forward slashes, as Vite resolves ids, so the swap below also matches on Windows.
const source = (path: string) => normalizePath(fileURLToPath(new URL(`./src/${path}`, import.meta.url)));

/**
 * `vite --mode demo` (ADR 0021): the typed API client, the socket factory and the demo shell resolve to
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

/**
 * The instance build (ADR 0021): any module of the demo, or the sample board it starts from, failing the build when
 * imported. Exact where `check-no-demo.mjs`, run after it, only looks for marker strings.
 */
function noDemoModulesPlugin(): Plugin {
  const demoDir = source("demo/");
  return {
    name: "foxban-no-demo-modules",
    load(id) {
      const file = normalizePath(id.split("?")[0]!);
      if (file.startsWith(demoDir) || file.endsWith("/packages/shared/src/sample-board.ts")) {
        this.error(`${file} is demo code and must not be imported outside the demo build (ADR 0021).`);
      }
      return null;
    },
  };
}

export default defineConfig(({ mode }) => ({
  define: {
    __FOXBAN_BUILD_ID__: JSON.stringify(buildId),
  },
  plugins: [
    foxbanBuildIdPlugin(buildId),
    ...(mode === "demo" ? [demoModulesPlugin()] : [noDemoModulesPlugin()]),
    react(),
    tailwindcss(),
  ],
  // The demo's static files, kept apart from the instance's `dist`.
  build: mode === "demo" ? { outDir: "dist-demo" } : {},
  server: {
    port: Number(process.env.VITE_PORT ?? 5173),
    // The demo has no instance behind it: nothing is proxied.
    proxy:
      mode === "demo"
        ? undefined
        : Object.fromEntries(
            INSTANCE_PATHS.map((segment) => [
              instancePathPattern(segment),
              { target: apiOrigin, ws: SOCKET_PATHS.includes(segment), changeOrigin: true },
            ]),
          ),
  },
}));
