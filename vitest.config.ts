import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react-swc";
import path from "path";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    // The readiness cache is plain TS shared with the edge runtime but its test
    // is written for Vitest, so it is included explicitly (Deno skips it).
    include: ["src/**/*.{test,spec}.{ts,tsx}", "supabase/functions/_shared/readiness-cache.test.ts"],
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
