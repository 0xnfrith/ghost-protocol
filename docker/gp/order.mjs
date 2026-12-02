// gp order call <POST> <path> --body <json> | --body-file <file> [--json]: one signed call of a hosted agent to its order service, for the skills that move media in and out and
// count what they delivered (docs/hosted.md). The call is signed with the agent's own key (NIP-98, as the config pull is), so the service knows which machine asks; the key is read
// here and never printed. Only the routes below can be called: the config answer carries the machine's other keys, and the agent reads none of them through this command.
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { agentSecret, booted, nip98, request } from "./hosted.mjs";

const ROUTES = new Set(["POST /v1/machine/media", "POST /v1/machine/usage"]);
const MAX_BODY = 64 * 1024;
const USAGE = "usage: gp order call POST <path> (--body <json> | --body-file <file>) [--json]  (paths: /v1/machine/media, /v1/machine/usage)";

// The file's text, read one byte past the limit at most: a file that is longer, or a device that never ends, is not read to its end, and the body's own size check refuses it.
function readCapped(path) {
  let fd;
  try {
    fd = openSync(path, "r");
  } catch {
    throw new GpError("bad-body", "the body file can not be read");
  }
  try {
    const buf = Buffer.alloc(MAX_BODY + 1);
    let n = 0;
    for (let got = 1; got > 0 && n < buf.length; n += got) got = readSync(fd, buf, n, buf.length - n, null);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    throw new GpError("bad-body", "the body file can not be read");
  } finally {
    closeSync(fd);
  }
}

function parse(argv) {
  const [sub, method, path, ...flags] = argv;
  if (sub !== "call" || !method || !path) throw new GpError("usage", USAGE, 2);
  let body;
  let json = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--json") json = true;
    else if ((flags[i] === "--body" || flags[i] === "--body-file") && body === undefined && flags[i + 1] !== undefined) {
      const arg = flags[++i];
      body = flags[i - 1] === "--body" ? arg : readCapped(arg);
    } else throw new GpError("usage", USAGE, 2);
  }
  if (body === undefined) throw new GpError("usage", USAGE, 2);
  return { method, path, body, json };
}

export async function order(argv, out, { fetchImpl = fetch } = {}) {
  const { method, path, body, json } = parse(argv);
  if (!ROUTES.has(`${method} ${path}`)) throw new GpError("route-refused", `${method} ${path} is not a route this command calls`, 2);
  if (Buffer.byteLength(body) > MAX_BODY) throw new GpError("bad-body", "the body is larger than 64 KiB");
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new GpError("bad-body", "the body is not a JSON object");
  const h = booted();
  if (!h || !existsSync(L.key)) throw new GpError("not-booted", "this volume was not booted from an order service");
  const res = await request(h.order_url, method, path, { body, authorization: await nip98(agentSecret(), h.order_url, method, path, body), fetchImpl });
  const answered = res.status >= 200 && res.status < 300;
  if (json) out.raw(`${JSON.stringify(res.body)}\n`);
  else {
    out.header();
    out.kv("STATUS", res.status);
    out.kv("BODY", JSON.stringify(res.body));
  }
  if (!answered) {
    if (json) return 1;
    throw new GpError("order-refused", `the order service answered ${res.status}`);
  }
  return 0;
}
