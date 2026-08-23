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
    // CI runs `npm run test:coverage`; the thresholds guard the pure policy /
    // readiness / audit libraries that the guards depend on.
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      include: [
        "src/lib/budget-policy.ts",
        "src/lib/platform-audit.ts",
        "src/lib/vm-lab-readiness.ts",
        "src/lib/vm-template-binding.ts",
        "src/lib/access-requests.ts",
      ],
      thresholds: { statements: 85, branches: 70, functions: 70, lines: 85 },
    },
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
