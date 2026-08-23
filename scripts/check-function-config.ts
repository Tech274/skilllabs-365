/**
 * CI guard: every edge function directory must be declared in
 * supabase/config.toml with an explicit `verify_jwt = false` (auth is validated
 * in code against the signing-keys system) and no orphan config entries.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const FUNCTIONS_DIR = "supabase/functions";
const CONFIG = "supabase/config.toml";

const dirs = readdirSync(FUNCTIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith("_") && existsSync(join(FUNCTIONS_DIR, d.name, "index.ts")))
  .map((d) => d.name)
  .sort();

const toml = readFileSync(CONFIG, "utf8");
const declared = new Map<string, string>();
const blockRe = /\[functions\.([A-Za-z0-9_-]+)\]([\s\S]*?)(?=\n\[|$)/g;
for (let m = blockRe.exec(toml); m; m = blockRe.exec(toml)) declared.set(m[1], m[2]);

const errors: string[] = [];
for (const name of dirs) {
  const block = declared.get(name);
  if (block === undefined) {
    errors.push(`Missing [functions.${name}] block in ${CONFIG}`);
    continue;
  }
  if (!/verify_jwt\s*=\s*false/.test(block)) {
    errors.push(`[functions.${name}] must set verify_jwt = false (JWTs are validated in code)`);
  }
}
for (const name of declared.keys()) {
  if (!dirs.includes(name)) errors.push(`[functions.${name}] is declared but has no ${FUNCTIONS_DIR}/${name}/index.ts`);
}

if (errors.length > 0) {
  console.error(`Edge function config check failed (${errors.length} problem(s)):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`Edge function config OK — ${dirs.length} function(s) declared with verify_jwt = false.`);
