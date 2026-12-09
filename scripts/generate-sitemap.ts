// Runs before `vite dev` and `vite build` (predev/prebuild hooks).
// Writes public/sitemap.xml. When the total URL count exceeds MAX_URLS_PER_FILE
// (or more than one group is present), sitemap.xml becomes a sitemap index that
// references public/sitemap-<group>-<n>.xml child files.

import { readdirSync, unlinkSync, writeFileSync } from "fs";
import { resolve } from "path";

const BASE_URL = "https://skillhub365.co.in";

// Sitemaps protocol hard limit is 50,000 URLs per file. Kept low enough that
// the split happens well before any real limit is reached.
const MAX_URLS_PER_FILE = 1000;

type ChangeFreq = "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";

interface SitemapEntry {
  path: string;
  lastmod?: string;
  changefreq?: ChangeFreq;
  priority?: string;
  /** "public" routes are crawlable; "internal" routes are listed but disallowed in robots.txt. */
  group?: "public" | "internal";
}

const entries: SitemapEntry[] = [
  // Public routes
  { path: "/", changefreq: "weekly", priority: "1.0" },
  { path: "/login", changefreq: "monthly", priority: "0.8" },
  { path: "/signup", changefreq: "monthly", priority: "0.8" },
  { path: "/student", changefreq: "weekly", priority: "0.9" },
  { path: "/instructor", changefreq: "weekly", priority: "0.9" },
  { path: "/cloud-access", changefreq: "weekly", priority: "0.9" },
  { path: "/applications", changefreq: "weekly", priority: "0.9" },
  { path: "/sessions", changefreq: "weekly", priority: "0.8" },

  // Internal / admin-only routes (excluded from crawling via robots.txt)
  { path: "/vms", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/regions", changefreq: "monthly", priority: "0.3", group: "internal" },
  { path: "/costs", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/health", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/security", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/labs", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/audit-log", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/users", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/settings", changefreq: "monthly", priority: "0.3", group: "internal" },
  { path: "/reports", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/access-catalogue", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/admin/resource-providers", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/admin/ai-status", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/cloud-reports", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/admin/provisioning-export", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/admin/provisioning-status", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/provisioning-errors", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/credential-validation", changefreq: "weekly", priority: "0.3", group: "internal" },
  { path: "/admin/readiness-audit", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/watchdog-queue", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/audit-log", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/session-lifecycle", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/provisioning-retries", changefreq: "daily", priority: "0.3", group: "internal" },
  { path: "/admin/applications", changefreq: "weekly", priority: "0.3", group: "internal" },
];

function renderUrlset(chunk: SitemapEntry[]) {
  const urls = chunk.map((e) =>
    [
      `  <url>`,
      `    <loc>${BASE_URL}${e.path}</loc>`,
      e.lastmod ? `    <lastmod>${e.lastmod}</lastmod>` : null,
      e.changefreq ? `    <changefreq>${e.changefreq}</changefreq>` : null,
      e.priority ? `    <priority>${e.priority}</priority>` : null,
      `  </url>`,
    ]
      .filter(Boolean)
      .join("\n"),
  );

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...urls,
    `</urlset>`,
  ].join("\n");
}

function renderIndex(files: string[]) {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...files.map((f) => [`  <sitemap>`, `    <loc>${BASE_URL}/${f}</loc>`, `  </sitemap>`].join("\n")),
    `</sitemapindex>`,
  ].join("\n");
}

function chunkBy<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out.length ? out : [[]];
}

// Remove previously generated child sitemaps so stale files never linger.
for (const file of readdirSync(resolve("public"))) {
  if (/^sitemap-[a-z]+-\d+\.xml$/.test(file)) unlinkSync(resolve("public", file));
}

const groups: Array<"public" | "internal"> = ["public", "internal"];
const written: string[] = [];

for (const group of groups) {
  const groupEntries = entries.filter((e) => (e.group ?? "public") === group);
  if (!groupEntries.length) continue;
  chunkBy(groupEntries, MAX_URLS_PER_FILE).forEach((chunk, i) => {
    const name = `sitemap-${group}-${i + 1}.xml`;
    writeFileSync(resolve("public", name), renderUrlset(chunk));
    written.push(name);
  });
}

if (written.length > 1) {
  writeFileSync(resolve("public/sitemap.xml"), renderIndex(written));
  console.log(`sitemap.xml index written (${written.length} sitemaps, ${entries.length} urls)`);
} else {
  // Single small sitemap: inline it and drop the redundant child file.
  writeFileSync(resolve("public/sitemap.xml"), renderUrlset(entries));
  written.forEach((f) => unlinkSync(resolve("public", f)));
  console.log(`sitemap.xml written (${entries.length} entries)`);
}
