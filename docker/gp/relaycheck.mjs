// One NIP-42 login to a relay, to tell its answer apart:
//   connected           the relay accepted the login (or asked for none)
//   refused-not-member  the relay refused it ("restricted: not a relay member",
//                       or any other refusal of the login)
//   refused-at-handshake  the relay answered the WebSocket upgrade with an
//                       HTTP 4xx in place of the connection: the answer then
//                       also has status (the HTTP status) and wwwAuthenticate
//                       (the relay's `www-authenticate`, or "")
//   unreachable         no connection, or no answer in time (a 5xx, a
//                       redirect or any other status in place of the upgrade
//                       too: the relay, or its proxy, is not there now)
//
// The upgrade is the adapter's relay socket (src/socket.mjs): a relay that
// answers it with 401 and `www-authenticate: Nostr` gets it once more with a
// NIP-98 `Authorization` signed by the same signer, and a relay that refuses that
// too is refused-at-handshake. Then NIP-42, as below.
// The login is signed by the given signer and carries the owner's NIP-OA
// tag when one is given. With no event it sends nothing else and reads nothing
// else.
//
// With an event (already signed), it sends that event once the login is
// accepted (or at once on a relay that asks for none) and waits for the
// relay's OK for it: the answer then also has sent (true or false) and, on a
// refusal, the relay's reason in detail. A relay that asks for no login at
// first but refuses the event with "auth-required:" gets the login when it
// sends its challenge, and the event once more.
import { adapter } from "./paths.mjs";

export async function relayCheck({ url, signer, tag, event, timeoutMs = 10000, quietMs = 3000, WebSocketImpl }) {
  const { RelaySocket, describeRefusal, isRefusal } = await import(adapter("src/socket.mjs"));
  return await new Promise((resolve) => {
    let ws;
    let done = false;
    let quiet;
    const finish = (relay, detail = "", sent, refused) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(quiet);
      try {
        ws.close();
      } catch {
        // already closed
      }
      const r = { relay, detail: String(detail).slice(0, 200) };
      if (refused) {
        r.status = refused.status;
        r.wwwAuthenticate = refused.wwwAuthenticate ?? "";
      }
      if (event) r.sent = sent === true;
      resolve(r);
    };
    const timer = setTimeout(() => finish("unreachable", "no answer in time"), timeoutMs);
    try {
      ws = WebSocketImpl ? new WebSocketImpl(url) : new RelaySocket(url, { signer });
    } catch (err) {
      finish("unreachable", err?.message ?? "could not connect");
      return;
    }
    let challenged = false;
    let authId = null;
    let loggedIn = false;
    let resent = false;
    const send = () => ws.send(JSON.stringify(["EVENT", event]));
    const open = (detail) => {
      loggedIn = true;
      if (event) send();
      else finish("connected", detail);
    };
    ws.onopen = () => {
      // A relay that asks for no login within quietMs is open.
      quiet = setTimeout(() => open("the relay asked for no login"), quietMs);
    };
    ws.onerror = (e) => {
      if (isRefusal(e?.refused)) finish("refused-at-handshake", `the relay refused the connection (${describeRefusal(e.refused)})${ws.httpAuth ? " with the agent's Nostr HTTP auth" : ""}`, false, e.refused);
      else finish("unreachable", e?.message ?? "connection error");
    };
    ws.onclose = () => finish("unreachable", "the relay closed the connection");
    ws.onmessage = (m) => {
      let msg;
      try {
        msg = JSON.parse(typeof m.data === "string" ? m.data : Buffer.from(m.data).toString("utf8"));
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;
      if (msg[0] === "AUTH" && typeof msg[1] === "string" && !challenged) {
        challenged = true;
        clearTimeout(quiet);
        const tags = [["relay", url], ["challenge", msg[1]]];
        if (tag) tags.push(tag);
        signer.sign({ kind: 22242, created_at: Math.floor(Date.now() / 1000), tags, content: "" }).then(
          (ev) => {
            if (done) return;
            authId = ev.id;
            ws.send(JSON.stringify(["AUTH", ev]));
          },
          () => finish("unreachable", "could not sign the login"),
        );
      } else if (msg[0] === "OK" && authId !== null && msg[1] === authId) {
        if (msg[2] !== true) finish("refused-not-member", msg[3] ?? "");
        else if (event && !resent && loggedIn) {
          resent = true;
          send();
        } else open(msg[3] ?? "");
      } else if (event && msg[0] === "OK" && msg[1] === event.id) {
        const why = String(msg[3] ?? "");
        if (msg[2] === true) finish("connected", why, true);
        else if (/^auth-required:/.test(why) && !challenged) {
          // the login follows the relay's challenge, then the event once more
        } else finish("connected", why, false);
      }
    };
  });
}
