import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // `supabase/functions/mcp/index.ts` is a build artifact of the MCP server
  // bundler, not hand-written source, so linting it is noise.
  { ignores: ["dist", "supabase/functions/mcp/index.ts"] },

  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }],
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
  {
    // Edge functions run on Deno, not in the browser, and talk to Supabase
    // through service clients that have no generated types available in this
    // (Node/Vite) tsconfig — `any` there is unavoidable, so surface it as a
    // warning rather than a build-blocking error.
    files: ["supabase/functions/**/*.ts"],
    languageOptions: { globals: { ...globals.node, Deno: "readonly" } },
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
);

