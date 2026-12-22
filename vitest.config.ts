import { defineConfig } from "vitest/config";

// Unit tests (npm test). Separate from vite.config.ts: the React Router plugin is not needed to test modules.
// tests/setup.ts points every setting at nothing real: no database, Redis, SMS or AI model is used.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    setupFiles: ["tests/setup.ts"],
  },
});
