import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { mcpPlugin } from "@lovable.dev/mcp-js/stacks/supabase/vite";
import { contentSecurityPolicy, securityHeaders } from "./scripts/security-headers";

/**
 * Injects the production CSP as a <meta http-equiv> at build time so the policy
 * is enforced even on hosts that do not read `public/_headers`.
 * (frame-ancestors is header-only; `_headers` + the dev server cover it.)
 */
function cspMetaPlugin() {
  return {
    name: "csp-meta",
    apply: "build" as const,
    transformIndexHtml(html: string) {
      const policy = contentSecurityPolicy({ extraOrigins: process.env.CSP_EXTRA_ORIGINS })
        .split("; ")
        .filter(d => !d.startsWith("frame-ancestors"))
        .join("; ");
      return html.replace(
        "</head>",
        `  <meta http-equiv="Content-Security-Policy" content="${policy}" />\n  </head>`,
      );
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
    headers: securityHeaders({ dev: true, extraOrigins: process.env.CSP_EXTRA_ORIGINS }),
  },
  preview: {
    headers: securityHeaders({ dev: true, extraOrigins: process.env.CSP_EXTRA_ORIGINS }),
  },
  plugins: [react(), mcpPlugin(), cspMetaPlugin(), mode === "development" && componentTagger()].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
}));
