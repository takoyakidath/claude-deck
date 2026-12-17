// Builds dist/: the server CLI, the hook script and the web UI.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(path.join(dist, "web"), { recursive: true });

const node = { bundle: true, platform: "node", format: "esm", target: "node20", sourcemap: true, logLevel: "warning" };
await build({ ...node, entryPoints: [path.join(root, "src/server/cli.ts")], outfile: path.join(dist, "cli.js"), external: ["node-pty", "ws", "web-push"] });
await build({ ...node, entryPoints: [path.join(root, "src/hook/hook.ts")], outfile: path.join(dist, "hook.js") });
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
for (const f of ["index.html", "manifest.webmanifest", "icon.svg", "icon-180.png", "sw.js"]) {
  fs.copyFileSync(path.join(root, "src/web", f), path.join(dist, "web", f));
}
console.log("built dist/");
