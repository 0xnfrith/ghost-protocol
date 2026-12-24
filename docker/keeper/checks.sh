# shellcheck shell=bash
# The checks of the key's wall (docker/keeper/gp-keeper), part of docker/test, which sources this file: it uses its image ($IMAGE), run_id,
# check, volume, run_in, tag_as and test_sock. Every key is made up here. Each check looks from where the agent looks: as node.
# shellcheck disable=SC2154,SC2034 # those names are docker/test's

fresh_key() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
wall_owner="$(printf '%064d' 0 | tr 0 a)"
# json_of <container> <field>: one field of gp status --json. until_is <container> <field> <value> <seconds>.
json_of() { docker exec "$1" gp status --json 2>/dev/null | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)[sys.argv[1]]))' "$2" 2>/dev/null; }
until_is() { local _; for _ in $(seq 1 "$4"); do [ "$(json_of "$1" "$2")" = "$3" ] && return 0; sleep 1; done; return 1; }
settled() { local _; for _ in $(seq 1 60); do docker exec "$1" grep -Eq '^(needs-claude|running|error) ' /data/.gp/agent-state 2>/dev/null && return 0; sleep 0.5; done; return 1; }
pubkey_of() { docker run --rm -i --user node --entrypoint node -w /opt/ghost-protocol/adapters/buzz "$IMAGE" --input-type=module -e '
import { keySigner } from "/opt/ghost-protocol/adapters/buzz/src/signer.mjs"; import { readFileSync } from "node:fs";
console.log((await keySigner(readFileSync(0, "utf8"))).pubkey);'; }
# behind_the_wall <container> <public key>: the agent has that key, only root and the key process read it, and its old place is empty.
behind_the_wall() { [ "$(json_of "$1" key) $(json_of "$1" agent_pubkey)" = "\"hidden\" \"$2\"" ] && ! docker exec "$1" test -e /data/.gp/agent.key; }

# --- What the agent can reach
volume wall
w="$run_id-wall"
containers+=("$w")
out="$(run_in "$v" init --name "Wall Test" --relay ws://127.0.0.1:9 --owner "$wall_owner" 2>/dev/null)" || true
wall_pub="$(sed -n 's/^GP_AGENT_PUBKEY=//p' <<<"$out")"
out="$(run_in "$v" init --name "Wall Test" --relay ws://127.0.0.1:9 --owner "$wall_owner" 2>/dev/null)" || true
check "key: a second gp init makes no second key" test -n "$wall_pub" -a "$(sed -n 's/^GP_AGENT_PUBKEY=//p' <<<"$out")" = "$wall_pub"
docker run -d --name "$w" --restart unless-stopped -v "$v:/data" -e CLAUDE_CODE_OAUTH_TOKEN=not-a-real-token "$IMAGE" >/dev/null
for _ in $(seq 1 60); do docker exec "$w" test -s /data/.local/state/ghost-protocol/agent/pane-pid 2>/dev/null && break; sleep 1; done
check "key: gp init's key is behind the wall, and gp status says hidden" behind_the_wall "$w" "$wall_pub"
# shellcheck disable=SC2016 # expands in the container
check "key: the agent cannot open it, and cannot after it renamed the folder" docker exec -u node "$w" sh -c '! cat /data/.gp-key/agent.key 2>/dev/null && ! ls /data/.gp-key 2>/dev/null && mv /data/.gp-key /data/moved && ! cat /data/moved/agent.key 2>/dev/null; rc=$?; mv /data/moved /data/.gp-key; exit $rc'
# Everything the agent's user can read: each file outside /proc and /sys, and each process's environment, arguments, open files and memory. The key comes on
# stdin, so that this search is not what it finds; it says how much it read, so that a search that read nothing does not pass.
cat >"$fake/search.py" <<'PY'
import os, re, stat, sys
key = sys.stdin.read().strip()
needles = [key.encode(), key.upper().encode(), bytes.fromhex(key)]
found, files, procs, refused = [], 0, 0, []
def look(path, limit=64 << 20):
    try:
        with open(path, "rb") as f:
            data = f.read(limit)
    except OSError:
        return False
    if any(n in data for n in needles): found.append(path)
    return True
for top, dirs, names in os.walk("/"):
    if top == "/": dirs[:] = [d for d in dirs if d not in ("proc", "sys", "dev")]
    for n in names:
        p = os.path.join(top, n)
        try:
            if stat.S_ISREG(os.lstat(p).st_mode): files += look(p)
        except OSError: pass
for pid in filter(str.isdigit, os.listdir("/proc")):
    if int(pid) == os.getpid(): continue
    d = "/proc/" + pid
    if look(d + "/cmdline"): procs += 1
    if not look(d + "/environ"):
        refused.append(pid)
        continue
    try:
        for fd in os.listdir(d + "/fd"):
            if stat.S_ISREG(os.stat(d + "/fd/" + fd).st_mode): look(d + "/fd/" + fd)
    except OSError: pass
    try:
        with open(d + "/maps") as m, open(d + "/mem", "rb", 0) as mem:
            for line in m:
                a, b, mode = re.match(r"([0-9a-f]+)-([0-9a-f]+) (\S+)", line).groups()
                a, b = int(a, 16), int(b, 16)
                if "r" not in mode or b - a > 512 << 20: continue
                try:
                    mem.seek(a)
                    if any(n in mem.read(b - a) for n in needles): found.append("%s memory" % d)
                except (OSError, OverflowError, ValueError): pass
    except OSError: pass
print("files=%s processes=%s refused=%s found=%s" % ("some" if files > 1000 else files, "some" if procs > 5 else procs, "some" if len(refused) >= 3 else refused, found))
PY
chmod 0755 "$fake"; chmod 0644 "$fake/search.py"; docker cp "$fake/search.py" "$w:/tmp/search.py" >/dev/null
search() { docker exec "$1" cat /data/.gp-key/agent.key | docker exec -i -u node "$1" python3 -I /tmp/search.py; }
check "key: no file, environment, argument list, open file or memory the agent can read holds it" test "$(search "$w")" = "files=some processes=some refused=some found=[]"
docker exec -i -u node "$w" sh -c 'cat >/data/work/plant' < <(docker exec "$w" cat /data/.gp-key/agent.key)
check "key: (and that search does find a key that lies open)" grep -q "found=\['/data/work/plant'" <<<"$(search "$w")"
docker exec "$w" rm /data/work/plant
# shellcheck disable=SC2016 # expands in the container
check "key: nothing of the agent's can get more rights" docker exec "$w" sh -c 'for p in /proc/[0-9]*; do [ "$(stat -c %u "$p" 2>/dev/null)" = 1000 ] || continue; grep -q "^NoNewPrivs:.*1" "$p/status" 2>/dev/null || [ ! -e "$p" ] || exit 1; done'
check "key: the agent cannot leave the owner's word for a way back, or ask for the key's old place" docker exec -u node "$w" sh -c '! touch /run/gp-keeper/rollback-asked 2>/dev/null && ! ls /run/gp-keeper 2>/dev/null && ! /usr/local/lib/gp/gp-keeper put-back 2>/dev/null && ! gp key put-back >/dev/null 2>&1'

# --- What the key process signs
cat >"$fake/ask.py" <<'PY'
import json, socket, sys, time
def ask(q):
    s = socket.socket(socket.AF_UNIX); s.settimeout(10); s.connect("/run/gp-key/sign.sock")
    s.sendall(json.dumps(q).encode() + b"\n")
    return json.loads(s.makefile().readline())
e = lambda **o: {"op": "sign", "event": {"kind": 9, "created_at": int(time.time()), "tags": [], "content": "x", **o}}
said = {"event": ask(e()), "hash": ask({"op": "sign", "event": "ab" * 32}), "hash2": ask({"op": "sign", "hash": "ab" * 32}), "kind": ask(e(kind=1)), "ahead": ask(e(created_at=int(time.time()) + 3600))}
print(" ".join("%s=%s" % (k, "signed" if "event" in v else "refused" if "error" in v else "?") for k, v in said.items()))
PY
chmod 0644 "$fake/ask.py"; docker cp "$fake/ask.py" "$w:/tmp/ask.py" >/dev/null
check "key: a message is signed; a bare hash, a kind that is not on the list and a time an hour ahead are refused" test "$(docker exec -u node "$w" python3 -I /tmp/ask.py)" = "event=signed hash=refused hash2=refused kind=refused ahead=refused"

# --- The Buzz tools, on the key's side: a file from the workspace goes out, and one from the relay comes in. The relay is the adapter's stand-in.
cat >"$fake/tools.mjs" <<'JS'
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFakeRelay } from "./fake-relay.mjs";
const relay = await startFakeRelay();
// The keeper reads the relay's address from the agent's settings each time the tools start.
const cfg = JSON.parse(readFileSync("/data/.gp/config.json", "utf8"));
writeFileSync("/data/.gp/config.json", JSON.stringify({ ...cfg, relay_url: relay.url }));
const pub = readFileSync("/run/gp-key/pubkey", "utf8").trim();
const id = randomUUID();
relay.metadata(id, { type: "stream", visibility: "public", members: [] });
relay.roster(id, [pub]);
const bytes = Buffer.concat([Buffer.from("made up "), randomBytes(3000)]);
writeFileSync("/data/work/media/plan é.bin", bytes);
const path = execFileSync("/opt/ghost-protocol/tools/attach/gp-attach", ["/data/work/media/plan é.bin"], { encoding: "utf8", env: { ...process.env, GP_ATTACH_ROOT: "/data/work" } }).trim();
const client = new Client({ name: "check", version: "1" });
await client.connect(new StdioClientTransport({ command: "node", args: ["/opt/ghost-protocol/adapters/buzz/src/launch.mjs", "buzz-mcp"], env: { PATH: process.env.PATH, HOME: "/data", BUZZ_KEY_SOCKET: "/run/gp-key" }, stderr: "inherit" }));
const call = async (name, args) => (await client.callTool({ name, arguments: args })).content.map((c) => c.text ?? "").join("\n");
const sent = await call("send", { channel: id, text: "a file", audience: "everyone", files: [path] });
const up = relay.stats.uploads.at(-1);
const url = relay.addMedia(Buffer.from("made up too"), "text/plain", "txt").url;
const got = await call("media_get", { url });
const file = got.match(/\/srv\/ghost-protocol\/gp-key\/media\/[^\s"`)]+/)?.[0];
const read = file ? readFileSync(file, "utf8") : got;
console.log(JSON.stringify({ sent: Boolean(up && up.accepted && up.pubkey === pub && bytes.equals(up.data)), got: read === "made up too" }));
if (!up || read !== "made up too") console.error(sent, got);
process.exit(0);
JS
docker cp "$fake/tools.mjs" "$w:/opt/ghost-protocol/adapters/buzz/test/check-tools.mjs" >/dev/null; docker exec "$w" sh -c 'cd /opt/ghost-protocol/adapters/buzz/test && chown root:root check-tools.mjs && chmod 0644 check-tools.mjs' # (the key process refuses code that is not root's)
out="$(docker exec -u node "$w" node /opt/ghost-protocol/adapters/buzz/test/check-tools.mjs 2>&1)" || true
check "key: the Buzz tools send a file of the workspace and fetch one the agent can read" grep -qx '{"sent":true,"got":true}' <<<"$out"

# --- The key process ends
signer_of() { docker exec "$1" pgrep -u gp-key -f 'serve sign' | head -n1; }
was="$(signer_of "$w")"
docker exec "$w" kill -9 "$was"
check "key: the key process is killed: the next question is answered all the same, by a new one" sh -c "docker exec -u node '$w' node -e 'import(\"/opt/ghost-protocol/adapters/buzz/src/signer.mjs\").then(async (m) => { const s = await m.agentSigner(); const e = await s.sign({ kind: 9, created_at: 1, tags: [], content: \"x\" }); process.exit(e.sig ? 0 : 1); })'"
check "key: and the agent itself was not started again" test "$(docker inspect -f '{{.RestartCount}}' "$w")" = 0 -a "$(signer_of "$w")" != "$was"
for _ in $(seq 1 40); do
    [ "$(docker inspect -f '{{.RestartCount}}' "$w")" = 0 ] || break
    docker exec "$w" pkill -9 -u gp-key -f 'serve sign' 2>/dev/null || true
    sleep 0.5
done
check "key: when it ends again and again, the container ends and Docker starts it afresh" test "$(docker inspect -f '{{.RestartCount}}' "$w")" -ge 1
until_is "$w" key '"hidden"' 60 || true
check "key: and the agent is back with its key" behind_the_wall "$w" "$wall_pub"

# --- The old place, once the wall stands
other="$(fresh_key)"
docker exec -i -u node "$w" sh -c 'cat >/data/.gp/agent.key' <<<"$other"
docker restart -t 5 "$w" >/dev/null
check "key: a key the agent puts at the old place does not take the held one's place, at a start" until_is "$w" agent_pubkey "\"$wall_pub\"" 60
docker exec "$w" rm -f /data/.gp/agent.key
# The agent can rename both folders: root's own, under the old place's name, is not emptied. (The old place's grace is over at once here.)
docker exec "$w" sh -c 'cp /data/.gp-key/agent.key /data/.gp/agent.key && chown node:node /data/.gp/agent.key && touch /run/gp-keeper/put-back'
# (The agent's programs stand still meanwhile: one that writes its state between two renames makes the old place again, and the rename fails.)
docker exec -u node "$w" sh -c 'kill -s STOP -- -1; sleep 0.5; mv /data/.gp /data/saved && mv /data/.gp-key /data/.gp'
docker exec "$w" /usr/local/lib/gp/gp-keeper no-swap 2>/dev/null || true
docker exec -u node "$w" sh -c 'mv /data/.gp /data/.gp-key && mv /data/saved /data/.gp && kill -s CONT -- -1'
check "key: the key's folder, renamed to the old place, keeps the key" docker exec "$w" test -s /data/.gp-key/agent.key
docker exec "$w" touch /run/gp-keeper/put-back
docker exec "$w" /usr/local/lib/gp/gp-keeper no-swap 2>/dev/null
check "key: a key put back for a swap that did not happen is taken away again" behind_the_wall "$w" "$wall_pub"
# A relay address nobody could start a program with: the tools do not start, and the agent goes on.
docker exec -u node "$w" sh -c 'cp /data/.gp/config.json /data/cfg && jq -c ".relay_url = \"https://x\"" /data/cfg | sed "s#https://x#https://x\\\\ud800#" >/data/.gp/config.json'
docker exec -u node -e BUZZ_KEY_SOCKET=/run/gp-key -e BUZZ_KEY_SOCKET_WAIT_MS=1000 "$w" node /opt/ghost-protocol/adapters/buzz/src/launch.mjs probe buzz-mcp >/dev/null 2>&1 || true
check "key: a relay address that is none starts no Buzz tools, and ends nothing" docker exec -u node "$w" sh -c 'grep -q ud800 /data/.gp/config.json && test -S /run/gp-key/sign.sock && cat /data/cfg >/data/.gp/config.json'
# Root's note of the versions is gone and the key comes from GP_RELAY_KEY: what the agent wrote down is still not taken.
check "key: without root's own note no version is the one before" test "$(docker run --rm -v "$v:/data" --entrypoint python3 "$IMAGE" -I -c '
import importlib.machinery, importlib.util, os
l = importlib.machinery.SourceFileLoader("k", "/usr/local/lib/gp/gp-keeper"); m = importlib.util.module_from_spec(importlib.util.spec_from_loader("k", l)); l.exec_module(m)
os.path.exists("/data/.gp-key/versions") and os.unlink("/data/.gp-key/versions")
open("/data/.gp/previous-version", "w").write("0.8.0\n")
v = m.Volume(); v.note_version("2.0", False); a = v.version_before(); os.unlink("/data/.gp-key/versions"); v.note_version("2.0", True); print(a, v.version_before())')" = "None 0.8.0"
docker rm -f "$w" >/dev/null
volume link
l="$run_id-link"
containers+=("$l")
fresh_key | docker run --rm -i -v "$v:/data" --entrypoint sh "$IMAGE" -c 'umask 077; cat >/data/roots.key; mkdir -p /data/.gp; ln -s /data/roots.key /data/.gp/agent.key; chown -h node:node /data/.gp /data/.gp/agent.key'
docker run -d --name "$l" -v "$v:/data" "$IMAGE" >/dev/null; settled "$l"
check "key: a link at the old place is not followed: root's file is not taken for the key" docker exec "$l" sh -c '! test -e /data/.gp-key/agent.key && ! test -e /run/gp-key/pubkey'
docker rm -f "$l" >/dev/null
volume mine
run_in "$v" shell -c 'mkdir /data/.gp-key && echo x >/data/.gp-key/agent.key' >/dev/null 2>&1 || true
docker run --rm -v "$v:/data" --entrypoint sh "$IMAGE" -c 'rm -rf /data/.gp-key; mkdir /data/.gp-key; chown node:node /data/.gp-key' >/dev/null
out="$(docker run --rm -v "$v:/data" "$IMAGE" gp status --json 2>&1)" && rc=0 || rc=$?
check "key: a key folder that root did not make is not used, and the container says why" test "$rc" != 0 -a "$(grep -c 'root did not make it' <<<"$out")" = 1

# --- GP_RELAY_KEY (as nsec1 too), and an image run with a user of its own
volume env
g="$run_id-env"
containers+=("$g")
given="$(fresh_key)"
given_pub="$(pubkey_of <<<"$given")"
nsec="$(docker run --rm -i --user node --entrypoint node -w /opt/ghost-protocol/adapters/buzz "$IMAGE" --input-type=module -e 'import { nsecEncode } from "/opt/ghost-protocol/adapters/buzz/node_modules/nostr-tools/lib/esm/nip19.js"; import { readFileSync } from "node:fs"; console.log(nsecEncode(Buffer.from(readFileSync(0, "utf8").trim(), "hex")));' <<<"$given")"
docker run -d --name "$g" -v "$v:/data" -e GP_RELAY_KEY="$nsec" -e BUZZ_RELAY_URL=ws://127.0.0.1:9 -e BUZZ_ALLOWED_PUBKEYS="$wall_owner" -e CLAUDE_CODE_OAUTH_TOKEN=not-a-real-token "$IMAGE" >/dev/null
settled "$g"
check "key: GP_RELAY_KEY ends behind the wall, and makes no second key" behind_the_wall "$g" "$given_pub"
# shellcheck disable=SC2016 # expands in the container
check "key: no process of the agent's has GP_RELAY_KEY in its environment" docker exec -u node -e GP_RELAY_KEY= "$g" sh -c 'for p in /proc/[0-9]*; do cat "$p/environ" 2>/dev/null | tr "\0" "\n" | grep -q "^GP_RELAY_KEY=." && exit 1; done; exit 0'
docker rm -f "$g" >/dev/null
volume nokeeper
docker run --rm --user node -v "$v:/data" "$IMAGE" init --name "No Keeper" --relay ws://127.0.0.1:9 --owner "$wall_owner" >/dev/null 2>&1
check "key: an image run with a user of its own has no key process, and says readable" grep -q '"key":"readable"' <<<"$(docker run --rm --user node -v "$v:/data" "$IMAGE" gp status --json 2>/dev/null)"

# --- From a version before the wall, and back. That version is this image without its keeper: its programs then keep the key in its file.
before='RUN rm /usr/local/lib/gp/gp-keeper\nLABEL ghost-protocol.key=""'
tag_as 0.8.0 "$(printf '%b' "$before")"
tag_as 0.9.0 "$(printf '%b' "$before")"
# The new version, whose old place is emptied after seconds instead of ten minutes, and one that fails the helper's check.
tag_as 2.0.0 'RUN sed -i "s/^GRACE_SECONDS = 600$/GRACE_SECONDS = 20/" /usr/local/lib/gp/gp-keeper'
tag_as 2.1.0 'RUN rm /opt/gp/status.mjs'
# old_agent <container>: an agent of 0.9.0 on a volume of its own, with its helper beside it; its public key in $old_pub.
old_agent() {
    volume "$1"; local n="$run_id-$1"
    containers+=("$n" "$n.updater")
    old_pub="$(docker run --rm -v "$v:/data" "$repo:0.9.0" init --name "Old Test" --relay ws://127.0.0.1:9 --owner "$wall_owner" 2>/dev/null | sed -n 's/^GP_AGENT_PUBKEY=//p')"
    docker run -d --name "$n" --restart unless-stopped -v "$v:/data" "$repo:0.9.0" >/dev/null
    docker run -d --name "$n.updater" --restart unless-stopped -v "$test_sock:/var/run/docker.sock" "$repo:0.9.0" updater --target "$n" --poll 2 >/dev/null
    helper_sees "$n"
}
helper_sees() { local _; for _ in $(seq 1 60); do docker exec "$1" find /data/.gp/updater-seen -newermt '-5 seconds' 2>/dev/null | grep -q . && return 0; sleep 1; done; return 1; }
update_to() { docker exec "$1" gp update offer "$2" >/dev/null 2>&1; docker exec "$1" gp update request >/dev/null 2>&1; }
refused_back() { local _; for _ in $(seq 1 60); do docker exec "$1" jq -e '.result == "failed"' /data/.gp/handoff.json >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }

# (This one waits for the helper's two minutes: it runs beside the rest.)
old_agent bad; bad="$run_id-bad" bad_pub="$old_pub"
update_to "$bad" 2.1.0

old_agent up; u="$run_id-up" up_pub="$old_pub"
check "key: (the version before keeps the key where the agent reads it)" test "$(json_of "$u" key)" = '"readable"'
update_to "$u" 2.0.0
until_is "$u" version '"2.0.0"' 120 || true
check "key: after the update the agent has the same public key, and the old file is still there for the old version" test "$(json_of "$u" version) $(json_of "$u" agent_pubkey) $(json_of "$u" key)" = "\"2.0.0\" \"$up_pub\" \"readable\""
check "key: it is taken away later, by root's own clock" until_is "$u" key '"hidden"' 60
check "key: and the agent is behind the wall with the same key" behind_the_wall "$u" "$up_pub"

for _ in $(seq 1 60); do [ "$(docker inspect --format '{{.Config.Image}}' "$u.updater" 2>/dev/null)" = "$repo:2.0.0" ] && break; sleep 1; done
helper_sees "$u"
docker exec "$u" rm -f /data/.gp/handoff.json
docker exec -u node "$u" gp update rollback >/dev/null 2>&1 || true
check "key: the agent's own way back is refused, and says so" refused_back "$u"
check "key: and the key is still behind the wall" test "$(json_of "$u" version) $(behind_the_wall "$u" "$up_pub" && echo yes)" = '"2.0.0" yes'
helper_sees "$u"
docker exec "$u" rm -f /data/.gp/handoff.json
docker exec -u node "$u" sh -c 'cp /data/.gp/previous-version /tmp/was; echo 0.8.0 >/data/.gp/previous-version'
docker exec "$u" gp update rollback >/dev/null 2>&1 || true
check "key: the owner's way back to a version the agent wrote down is refused" refused_back "$u"
check "key: and the key is still behind the wall then" test "$(json_of "$u" version) $(behind_the_wall "$u" "$up_pub" && echo yes)" = '"2.0.0" yes'
check "key: the owner's word was used up" docker exec "$u" test ! -e /run/gp-keeper/rollback-asked
docker exec -u node "$u" sh -c 'cat /tmp/was >/data/.gp/previous-version'
helper_sees "$u"
docker exec "$u" gp update rollback >/dev/null 2>&1 || true
check "key: the owner's way back works" until_is "$u" version '"0.9.0"' 120
check "key: with the same public key" test "$(json_of "$u" agent_pubkey)" = "\"$up_pub\""
# (The helper moves itself to the version it just started, so its container may be on its way out already. What is left goes at the end of docker/test.)
docker rm -fv "$u" "$u.updater" >/dev/null 2>&1 || true

# By hand, with no helper (docs/quick-start.md): root puts the key back, then the older image is started on the volume.
volume hand
h2="$run_id-hand"
containers+=("$h2")
out="$(run_in "$v" init --name "Hand Test" --relay ws://127.0.0.1:9 --owner "$wall_owner" 2>/dev/null)" || true
docker run -d --name "$h2" -v "$v:/data" "$IMAGE" >/dev/null; settled "$h2"
check "key: gp key put-back, the owner's, puts it back" grep -qx 'GP_KEY=put-back' <<<"$(docker exec "$h2" gp key put-back 2>/dev/null)"
docker rm -f "$h2" >/dev/null
docker run -d --name "$h2" -v "$v:/data" "$repo:0.9.0" >/dev/null; settled "$h2"
check "key: and the older version runs with the same key" test "\"$(sed -n 's/^GP_AGENT_PUBKEY=//p' <<<"$out")\"" = "$(json_of "$h2" agent_pubkey)"
docker rm -f "$h2" >/dev/null

for _ in $(seq 1 100); do docker exec "$bad" jq -e '.result == "failed"' /data/.gp/handoff.json >/dev/null 2>&1 && break; sleep 2; done
check "key: when the new version fails its check, the old one runs again with the same key" test "$(json_of "$bad" version) $(json_of "$bad" agent_pubkey)" = "\"0.9.0\" \"$bad_pub\""
docker rm -fv "$bad" "$bad.updater" >/dev/null 2>&1 || true
