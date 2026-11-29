import path from "node:path";
import react from "@vitejs/plugin-react-swc";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
      { find: "@erp/shared/constants", replacement: path.resolve(__dirname, "../packages/shared/src/constants.ts") },
      { find: "@erp/shared/permissions", replacement: path.resolve(__dirname, "../packages/shared/src/permissions.ts") },
      { find: "@erp/shared", replacement: path.resolve(__dirname, "../packages/shared/src/index.ts") },
    ],
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
