// The code is read here, not run: the signer (src/signer.mjs) is the only place of our own programs that reads the agent's key, in its
// file or in the environment, and the only one that signs or encrypts with it. So the key can move to another place, or another user,
// by a change of the signer alone. Every other file that names the key is listed below with what it may name and why; a file that names
// more, and an exception nobody needs any more, both fail.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const FOLDERS = ["adapters/buzz/src", "adapters/buzz/scripts", "adapters/buzz/hooks", "docker/gp"];
const SIGNER = "adapters/buzz/src/signer.mjs";

/** What reaches the key, or makes something of one. */
const REACHES = {
  "the key in the environment": /BUZZ_PRIVATE_KEY|GP_RELAY_KEY/,
  "the key file": /agent\.key\b|\bL\s*\??\.\s*key\b|\bL\s*\[|\{[^{}]*\bkey\b[^{}]*\}\s*=\s*L\b|\bkeyFileOf\b/,
  "the key itself": /\bkeyForBuzzTools\b/,
  "a key's text": /\bparseSecretKey\b|\bgenerateSecretKey\b/,
  "signing with a key": /\bfinalizeEvent\b|\bschnorr\b/,
  "encrypting with a key": /nostr-tools\/nip(?:04|44)|\bgetConversationKey\b/,
};

const EXCEPTIONS = {
  "adapters/buzz/src/launch.mjs": {
    names: ["the key in the environment", "a key's text"],
    why: "the launcher: it runs the owner's key command and hands the key to the programs it starts, Block's Buzz tools (which take only the key) among them, and in a key service takes it from systemd",
  },
  "adapters/buzz/src/keyfile.mjs": { names: ["a key's text"], why: "the key service's own key file, written by its installer as root; no agent reads it" },
  "adapters/buzz/src/config.mjs": { names: ["a key's text"], why: "what a key's text is; the signer, the launcher and the key service read one with it" },
  "adapters/buzz/src/review-broker.mjs": { names: ["the key file"], why: "it names the key file (the signer's own path) to choose which signer signs, and reads nothing of it" },
  "adapters/buzz/scripts/list-buzz-mcp-tools.mjs": { names: ["the key in the environment"], why: "a made-up key, for listing the tools of Block's server" },
  "docker/gp/gp": { names: ["the key in the environment"], why: "it takes the key out of the environment before the agent's user runs the command" },
  "docker/gp/updater.mjs": { names: ["the key in the environment"], why: "it empties the key in the environment of each command it runs as the agent's user" },
  "docker/gp/layout.mjs": { names: ["the key file"], why: "the list of what the data volume holds" },
  "docker/gp/setup.mjs": { names: ["the key file"], why: "it writes the launcher's key command (`cat <the key file>`) into the plugin's options" },
  "docker/gp/managed.mjs": { names: ["the key file"], why: "it checks that same key command" },
  "docker/gp/signin.mjs": { names: ["the key in the environment", "the key itself"], why: "it starts Block's Buzz tools, which take only the key" },
  "docker/gp/brand.mjs": { names: ["the key in the environment", "the key itself"], why: "it starts Block's Buzz tools, which take only the key" },
  "docker/gp/signer.mjs": { names: ["the key itself"], why: "the image's door to the signer: it passes its functions on" },
  "docker/gp/attest.mjs": { names: ["a key's text"], why: "the owner's key, given by the owner to sign the agent's attestation; never the agent's" },
  "docker/gp/nipoa.mjs": { names: ["signing with a key"], why: "the same: the owner's signature under an attestation" },
  "adapters/buzz/src/attestation.mjs": { names: ["signing with a key"], why: "it only checks a signature: the owner's, under an attestation" },
};

/** The code of a file: its comments are left out (a line's from `//` on, unless it is an address's). */
const codeOf = (text) => text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1").replace(/^\s*#.*$/gm, "");

function filesOf(folder) {
  return readdirSync(join(REPO, folder), { withFileTypes: true })
    .filter((e) => !["test", "node_modules", "__pycache__"].includes(e.name))
    .flatMap((e) => (e.isDirectory() ? filesOf(join(folder, e.name)) : e.isFile() ? [join(folder, e.name)] : []));
}

const reaches = (code) => Object.entries(REACHES).filter(([, re]) => re.test(code)).map(([what]) => what);

test("nothing but the signer reads the agent's key or signs with it, except what is named here with its reason", () => {
  const files = FOLDERS.flatMap(filesOf);
  assert.ok(files.length > 80 && files.includes(SIGNER), `the code was found (${files.length} files)`);
  const found = {};
  for (const file of files) {
    const what = reaches(codeOf(readFileSync(join(REPO, file), "utf8")));
    if (what.length && file !== SIGNER) found[file] = what;
  }
  for (const [file, what] of Object.entries(found)) {
    const allowed = EXCEPTIONS[file]?.names ?? [];
    assert.deepEqual(what.filter((w) => !allowed.includes(w)), [], `${file} reaches the key by itself: ask the signer (${relative("adapters/buzz", SIGNER)})`);
  }
  for (const [file, { names, why }] of Object.entries(EXCEPTIONS)) {
    assert.ok(why.length > 20, `${file}: an exception says why`);
    assert.deepEqual(names.filter((n) => !found[file]?.includes(n)), [], `${file} needs this exception no more: take it out`);
  }
});

test("the reading sees each way to the key, and not a comment about it", () => {
  for (const [code, what] of [
    ['readFileSync(L.key, "utf8")', "the key file"],
    ["existsSync(L['key'])", "the key file"],
    ["const { hosted, key } = L;", "the key file"],
    ['join(GPDIR, "agent.key")', "the key file"],
    ["const k = process.env.BUZZ_PRIVATE_KEY;", "the key in the environment"],
    ['const { BUZZ_PRIVATE_KEY: k } = process.env; // "x"', "the key in the environment"],
    ["finalizeEvent(template, k)", "signing with a key"],
    ['import { encrypt } from "nostr-tools/nip44";', "encrypting with a key"],
    ["await keyForBuzzTools()", "the key itself"],
  ]) {
    assert.deepEqual(reaches(codeOf(code)), [what], code);
  }
  for (const code of ["// BUZZ_PRIVATE_KEY is read by the signer", "/* L.key */", "  # agent.key", "L.keys", "cfg.key"]) assert.deepEqual(reaches(codeOf(code)), [], code);
});

test("the key is only ever asked for by the two that start Block's Buzz tools, as those tools' environment", () => {
  for (const file of ["docker/gp/signin.mjs", "docker/gp/brand.mjs"]) {
    const code = codeOf(readFileSync(join(REPO, file), "utf8"));
    const uses = code.split("\n").filter((l) => /keyForBuzzTools|BUZZ_PRIVATE_KEY/.test(l) && !/^import /.test(l));
    assert.equal(uses.length, 1, file);
    assert.match(uses[0], /^\s*BUZZ_PRIVATE_KEY: .*await keyForBuzzTools\(\),$/, file);
  }
});

test("encrypt takes no nonce: nothing passes one to the library", () => {
  const code = codeOf(readFileSync(join(REPO, SIGNER), "utf8"));
  assert.match(code, /async encrypt\(to, text\) \{/, "its two arguments");
  const calls = code.match(/nip44\.encrypt\(.*/g);
  assert.deepEqual(calls, ["nip44.encrypt(text, nip44.getConversationKey(key, to));"], "the text and the shared key, and no third argument");
});
