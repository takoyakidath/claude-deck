#!/usr/bin/env node
// Stands in for Chromium in tests: answers the few DevTools calls claude-deck makes and
// writes every flag and every DevTools message it gets to $FAKE_CHROME_LOG, one JSON per line.
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../package.json", import.meta.url));
const { WebSocketServer } = require("ws");

const logFile = process.env.FAKE_CHROME_LOG;
const note = (o) => logFile && fs.appendFileSync(logFile, JSON.stringify(o) + "\n");
note({ argv: process.argv.slice(2), pid: process.pid });

const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))?.split("=")[1]);
const pages = [{ id: "AAAABBBBCCCCDDDDEEEEFFFF00001111", type: "page", title: "Example", url: "https://example.com/" }];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (o) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(o));
  };
  if (u.pathname === "/json/version") return json({ Browser: "FakeChrome/1" });
  if (u.pathname === "/json/list") return json(pages);
  if (u.pathname === "/json/new" && req.method === "PUT") {
    const url = decodeURIComponent(u.search.slice(1));
    note({ newPage: url });
    const p = { id: "NEWPAGE" + String(pages.length).padStart(25, "0"), type: "page", title: "", url };
    pages.push(p);
    return json(p);
  }
  res.writeHead(404);
  res.end();
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const m = req.url.match(/^\/devtools\/page\/(\w+)$/);
  if (!m || !pages.some((p) => p.id === m[1])) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      note({ target: m[1], method: msg.method, params: msg.params });
      ws.send(JSON.stringify({ id: msg.id, result: msg.method === "Page.getNavigationHistory" ? { currentIndex: 0, entries: [{ url: "https://example.com/" }] } : {} }));
      if (msg.method === "Page.startScreencast") {
        ws.send(JSON.stringify({ method: "Page.screencastFrame", params: { data: Buffer.from("fake-jpeg").toString("base64"), sessionId: 7, metadata: { deviceWidth: 1280, deviceHeight: 900 } } }));
      }
    });
  });
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
