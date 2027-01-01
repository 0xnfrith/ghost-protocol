// The relay connection's own WebSocket (src/socket.mjs) against a bare server: what it asks for at the opening, and a large message both ways.
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocketServer } from "ws";
import { RelaySocket } from "../src/socket.mjs";

/** A server that would compress if it were asked to, and sends each message back. */
async function echoServer(t) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: 32 * 1024 * 1024, perMessageDeflate: { threshold: 0 } });
  await once(wss, "listening");
  const asked = [];
  wss.on("connection", (ws, req) => {
    asked.push(req.headers["sec-websocket-extensions"]);
    ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
  });
  t.after(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });
  return { url: `ws://127.0.0.1:${wss.address().port}`, asked };
}

const opened = (ws) =>
  new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = (e) => reject(new Error(e.message));
  });

test("the connection asks for no compression, also from a server that offers it", async (t) => {
  const { url, asked } = await echoServer(t);
  const ws = new RelaySocket(url);
  await opened(ws);
  assert.deepEqual(asked, [undefined]);
  assert.equal(ws.ws.extensions, "");
  ws.close();
});

test("a large message arrives whole, both ways", async (t) => {
  const { url } = await echoServer(t);
  const ws = new RelaySocket(url);
  await opened(ws);
  const text = JSON.stringify(["EVENT", "large", { content: "é0123456789".repeat(700_000) }]);
  const back = new Promise((resolve, reject) => {
    ws.onmessage = (e) => resolve(e.data);
    ws.onclose = (e) => reject(new Error(`closed ${e.code}`));
  });
  ws.send(text);
  assert.ok((await back) === text, "the message came back as it was sent");
  ws.close();
});
