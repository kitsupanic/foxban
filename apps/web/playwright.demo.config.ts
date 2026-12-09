import { defineConfig, devices } from "@playwright/test";

// The demo smoke test (ADR 0021): builds the demo (`build:demo`, which checks it holds the demo) and serves the static
// files, with no API, database or GitHub stub behind them.
const port = Number(process.env.DEMO_PORT ?? 4174);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DEMO_PORT must be a valid TCP port");
const origin = `http://localhost:${port}`;

export default defineConfig({
  testDir: "./e2e-demo",
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  outputDir: "test-results-demo",
  reporter: "list",
  use: { baseURL: origin, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `pnpm run build:demo && pnpm exec vite preview --mode demo --port ${port} --strictPort`,
    url: `${origin}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
