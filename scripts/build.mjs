// Builds dist/: the server CLI, the hook script and the web UI.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, "web"), { recursive: true });

const node = { bundle: true, platform: "node", format: "esm", target: "node20", sourcemap: true, logLevel: "warning" };
await build({ ...node, entryPoints: [path.join(root, "src/server/cli.ts")], outfile: path.join(dist, "cli.js"), external: ["node-pty", "ws", "web-push"] });
await build({ ...node, entryPoints: [path.join(root, "src/hook/hook.ts")], outfile: path.join(dist, "hook.js") });
await build({ ...node, entryPoints: [path.join(root, "src/hook/statusline.ts")], outfile: path.join(dist, "statusline.js") });
await build({
  entryPoints: [path.join(root, "src/web/app.ts")],
  outfile: path.join(dist, "web/app.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["safari15", "chrome100"],
  minify: true,
  sourcemap: true,
  logLevel: "warning",
});
for (const f of ["manifest.webmanifest", "icon.svg", "icon-180.png", "sw.js"]) {
  fs.copyFileSync(path.join(root, "src/web", f), path.join(dist, "web", f));
}
// index.html points at app.js / app.css with a hash of their contents, so a phone (or a proxy such as
// Cloudflare) never keeps running an old build after an update.
const version = (f) => createHash("sha256").update(fs.readFileSync(path.join(dist, "web", f))).digest("hex").slice(0, 12);
const html = fs
  .readFileSync(path.join(root, "src/web/index.html"), "utf8")
  .replace('href="/app.css"', `href="/app.css?v=${version("app.css")}"`)
  .replace('src="/app.js"', `src="/app.js?v=${version("app.js")}"`);
if (!html.includes("app.js?v=") || !html.includes("app.css?v=")) throw new Error("index.html: app.js / app.css links not found");
fs.writeFileSync(path.join(dist, "web", "index.html"), html);
console.log("built dist/");
