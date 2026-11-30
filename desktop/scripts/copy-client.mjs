// Copy the built web client (client/dist) into desktop/app for packaging.
import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "..", "client", "dist");
const dest = join(here, "..", "app");
if (!existsSync(join(src, "index.html"))) {
  console.error("client/dist not found. Run `npm run build` in client/ first.");
  process.exit(1);
}
rmSync(dest, { recursive: true, force: true });
cpSync(src, dest, { recursive: true });
console.log("copied client/dist -> desktop/app");
