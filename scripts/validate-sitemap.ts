// Validates public/sitemap.xml (and any child sitemaps referenced by an index):
// well-formedness, required fields, absolute HTTPS <loc>, value ranges and limits.
// Exits non-zero on any error so CI fails.

import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

const PUBLIC_DIR = resolve("public");
const MAX_URLS = 50000;
const CHANGEFREQ = ["always", "hourly", "daily", "weekly", "monthly", "yearly", "never"];

const errors: string[] = [];

function fail(msg: string) {
  errors.push(msg);
}

function read(file: string): string | null {
  const p = resolve(PUBLIC_DIR, file);
  if (!existsSync(p)) {
    fail(`${file}: file not found`);
    return null;
  }
  return readFileSync(p, "utf8");
}

function checkWellFormed(file: string, xml: string) {
  if (!xml.startsWith(`<?xml version="1.0" encoding="UTF-8"?>`)) {
    fail(`${file}: missing or malformed XML declaration`);
  }
  // Minimal well-formedness: tag balance + no stray unescaped ampersands.
  const stack: string[] = [];
  const tagRe = /<\/?([A-Za-z][\w:.-]*)[^>]*?(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml))) {
    const raw = m[0];
    if (raw.startsWith("<?") || raw.startsWith("<!")) continue;
    if (raw.startsWith("</")) {
      if (stack.pop() !== m[1]) fail(`${file}: unbalanced closing tag </${m[1]}>`);
    } else if (!m[2]) {
      stack.push(m[1]);
    }
  }
  if (stack.length) fail(`${file}: unclosed tag(s) <${stack.join(">, <")}>`);
  if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(xml)) {
    fail(`${file}: unescaped ampersand`);
  }
}

function tagValues(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1].trim());
}

function validateUrlset(file: string, xml: string) {
  if (!xml.includes(`xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"`)) {
    fail(`${file}: missing sitemaps.org namespace`);
  }
  const urlBlocks = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => m[1]);
  if (!urlBlocks.length) fail(`${file}: contains no <url> entries`);
  if (urlBlocks.length > MAX_URLS) fail(`${file}: ${urlBlocks.length} urls exceeds the ${MAX_URLS} limit`);

  const seen = new Set<string>();
  urlBlocks.forEach((block, i) => {
    const locs = tagValues(block, "loc");
    if (locs.length !== 1) {
      fail(`${file}: url #${i + 1} must have exactly one <loc>`);
      return;
    }
    const loc = locs[0];
    if (!/^https:\/\/[^\s<>"]+$/.test(loc)) fail(`${file}: invalid <loc> "${loc}" (must be absolute https URL)`);
    if (seen.has(loc)) fail(`${file}: duplicate <loc> "${loc}"`);
    seen.add(loc);

    for (const cf of tagValues(block, "changefreq")) {
      if (!CHANGEFREQ.includes(cf)) fail(`${file}: invalid <changefreq> "${cf}" for ${loc}`);
    }
    for (const p of tagValues(block, "priority")) {
      const n = Number(p);
      if (Number.isNaN(n) || n < 0 || n > 1) fail(`${file}: invalid <priority> "${p}" for ${loc}`);
    }
    for (const lm of tagValues(block, "lastmod")) {
      if (Number.isNaN(Date.parse(lm))) fail(`${file}: invalid <lastmod> "${lm}" for ${loc}`);
    }
  });
  return urlBlocks.length;
}

const root = read("sitemap.xml");
let totalUrls = 0;
let filesChecked = 0;

if (root) {
  checkWellFormed("sitemap.xml", root);
  filesChecked++;
  if (root.includes("<sitemapindex")) {
    const locs = tagValues(root, "loc");
    if (!locs.length) fail("sitemap.xml: sitemap index has no <sitemap><loc> entries");
    for (const loc of locs) {
      if (!/^https:\/\//.test(loc)) fail(`sitemap.xml: index <loc> "${loc}" must be an absolute https URL`);
      const child = loc.split("/").pop() as string;
      const xml = read(child);
      if (!xml) continue;
      checkWellFormed(child, xml);
      totalUrls += validateUrlset(child, xml) ?? 0;
      filesChecked++;
    }
  } else {
    totalUrls += validateUrlset("sitemap.xml", root) ?? 0;
  }
}

// robots.txt must advertise the sitemap.
const robotsPath = resolve(PUBLIC_DIR, "robots.txt");
if (!existsSync(robotsPath)) {
  fail("robots.txt: file not found");
} else if (!/^\s*Sitemap:\s*https:\/\/\S+sitemap\.xml\s*$/im.test(readFileSync(robotsPath, "utf8"))) {
  fail("robots.txt: missing a `Sitemap: https://.../sitemap.xml` directive");
}

if (errors.length) {
  console.error(`Sitemap validation failed (${errors.length} problem(s)):`);
  for (const e of errors) console.error(` - ${e}`);
  process.exit(1);
}

console.log(`Sitemap validation passed (${filesChecked} file(s), ${totalUrls} urls).`);
