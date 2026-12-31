// claude-deck service worker: shows Web Push notifications and opens the session on tap.
// It caches nothing, so the app always talks to the live server. When the server cannot be reached,
// it shows a short page of its own instead of the browser's or Cloudflare's error page.
"use strict";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_) {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = typeof data.title === "string" ? data.title : "claude-deck";
  const url = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === "string" ? data.body : "",
      tag: typeof data.tag === "string" ? data.tag : undefined,
      icon: "/icon-180.png",
      badge: "/icon-180.png",
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    (async () => {
      const target = new URL(path, self.location.origin).href;
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of all) {
        if (new URL(c.url).origin === self.location.origin) {
          await c.focus();
          if ("navigate" in c) {
            try {
              await c.navigate(target);
            } catch (_) {
              c.postMessage({ type: "open", url: path });
            }
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});

const OFFLINE = `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>claude-deck</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;gap:12px;padding:24px;box-sizing:border-box;
background:#111318;color:#e8eaf0;font:16px/1.7 system-ui,sans-serif}h1{font-size:20px;margin:0}p{margin:0}
button{font:inherit;padding:12px 20px;border:0;border-radius:8px;background:#e8eaf0;color:#111318}</style>
<h1>PCにつながりません</h1><p>スマホの電波と、PCとclaude-deckが動いているかを確かめてください。つながりしだい開きます。</p>
<button onclick="location.reload()">もう一度つなぐ</button>
<script>setTimeout(()=>location.reload(),15000)</script></html>`;

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    (async () => {
      try {
        const res = await fetch(event.request);
        // claude-deck never answers a page load with an HTML 5xx; Cloudflare does when the PC is off.
        if (res.status < 500 || !(res.headers.get("content-type") ?? "").includes("html")) return res;
      } catch (_) {
        // no network
      }
      return new Response(OFFLINE, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    })(),
  );
});
