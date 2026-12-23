"use strict";
// Fa da tramite al <video>: aggiunge la password alle richieste a pezzi verso kDrive.
// La password non viene salvata: la chiede ogni volta alla pagina aperta.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.endsWith("/__video")) return;
  if (event.request.mode === "navigate") return event.respondWith(new Response("", {status: 403}));
  event.respondWith(serve(event, url).catch(() => new Response("", {status: 502})));
});
function ask(client) {
  return new Promise(ok => {
    const ch = new MessageChannel();
    ch.port1.onmessage = e => ok(e.data);
    client.postMessage("credenziali", [ch.port2]);
    setTimeout(() => ok(null), 1500);
  });
}
async function serve(event, url) {
  const own = event.clientId && await self.clients.get(event.clientId);
  let cred = null;
  for (const c of own ? [own] : await self.clients.matchAll({type: "window"})) if ((cred = await ask(c))) break;
  if (!cred) return new Response("", {status: 401});
  const size = +url.searchParams.get("size"), path = url.searchParams.get("path");
  if (!(path === cred.root || path.startsWith(cred.root + "/")) || path.split("/").some(p => p === "." || p === ".."))
    return new Response("", {status: 403});
  const range = /^bytes=(\d*)-(\d*)$/.exec(event.request.headers.get("range") || "") || [null, "0", ""];
  let start = +range[1], end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
  if (!range[1] && range[2]) { start = Math.max(0, size - +range[2]); end = size - 1; }
  if (start > end) return new Response("", {status: 416, headers: {"Content-Range": "bytes */" + size}});
  const r = await fetch(cred.url + path.split("/").map(encodeURIComponent).join("/"), {
    headers: {Authorization: cred.auth, Range: `bytes=${start}-${end}`},
    cache: "no-store", credentials: "omit", redirect: "error", signal: event.request.signal});
  if (r.status !== 206) { if (r.body) r.body.cancel(); return new Response("", {status: 502}); }
  return new Response(r.body, {status: 206, headers: {
    "Content-Type": url.searchParams.get("type") || "video/mp4", "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${size}`}});
}
