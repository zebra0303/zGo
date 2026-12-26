import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["__tests__/**/*.test.ts"],
    // Isolate all server tests on an in-memory SQLite database
    env: {
      ZGO_DB_PATH: ":memory:",
    },
  },
});
