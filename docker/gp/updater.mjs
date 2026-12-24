// gp updater: the update helper. It runs in a container of its own, from the
// same image and exact tag as the agent, beside it, and it alone holds the
// Docker socket:
//
//   docker run -d --name gp-<slug>.updater --restart unless-stopped \
//     -v /var/run/docker.sock:/var/run/docker.sock <image> updater --target gp-<slug>
//
//   --target <container>  the agent's container (required)
//   --poll <seconds>      how often it asks the agent (default 10)
//
// Every poll it runs `gp update poll` in the agent's container (docker exec),
// which also tells the agent that a helper is there. When an update or a way
// back is asked for (gp update request or rollback), it:
//   1. pulls <repository>:<version> while the agent still works (a pull that
//      fails with the image already here goes on with that copy);
//   2. runs `gp update begin`, which waits for start's idle test: busy, it
//      tries again at the next poll. For a version from before the agent's key
//      was hidden from it (docker/keeper/gp-keeper) it first asks the keeper, as
//      root, to put the key back where that version reads it. The keeper does
//      that only for the owner's own way back to the version that ran before;
//      refused, nothing is swapped (gp update failed);
//   3. reads what is mounted at /data and the agent's public key. If it cannot
//      tell either, it swaps nothing (gp update failed says why);
//   4. swaps: stops and removes the agent's container and runs the same one
//      again (same name, restart policy and settings, and the very volumes it
//      has, a nameless one too) on the new tag;
//   5. checks it: within 2 minutes, `gp status --json` in the new container
//      answers with the new version, the same public key and no error. If not,
//      it is the way back: the container again on the tag it had, with the same
//      volumes and the same check, then `gp update failed`;
//   6. after a good swap it moves itself onto the new tag too (a short-lived
//      container from the new image replaces this one under the same name),
//      so the helper always runs the agent's tag.
// A missing or stopped agent container is waited for; the helper stays up.
// It logs to stderr (docker logs), never a key or a token.
import { hostname } from "node:os";
import { posix } from "node:path";
import { GpError } from "./out.mjs";
import { docker as makeDocker } from "./dockerapi.mjs";

export const CHECK_MS = 120 * 1000;
/** The image label of a version that keeps the key from the agent (docker/Dockerfile). */
export const KEY_LABEL = "ghost-protocol.key";
// What docker exec would bring into a process of the agent's user from the container's environment, and must not.
const NO_KEY = { user: "node", env: ["GP_RELAY_KEY="] };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * repository and tag of an image reference with an exact tag, also one pinned
 * by digest (<repo>:<tag>@sha256:<64 hex>, as the release's get.sh runs it and
 * as Docker keeps it in Config.Image); null for an id or a digest alone.
 */
export function parseRef(ref) {
  if (typeof ref === "string") ref = ref.replace(/(:[^/@:]+)@sha256:[0-9a-f]{64}$/, "$1");
  if (typeof ref !== "string" || ref.includes("@") || /^(sha256:)?[0-9a-f]{12,64}$/.test(ref)) return null;
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  if (colon <= slash) return null;
  return { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) };
}

/** The GP_<KEY>=<value> lines of a gp command's output, as an object. */
export function gpLines(text) {
  const o = {};
  for (const line of String(text).split("\n")) {
    const m = line.match(/^GP_([A-Z0-9_]+)=(.*)$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

const minus = (list = [], base = []) => (list || []).filter((x) => !(base || []).includes(x));

/** The create request that runs container c again on image ref, keeping what was given at its docker run. */
export function recreateConfig(c, ref, oldImage) {
  const imgCfg = oldImage?.Config ?? {};
  const labels = { ...(c.Config.Labels || {}) };
  for (const k of Object.keys(imgCfg.Labels || {})) if (labels[k] === imgCfg.Labels[k]) delete labels[k];
  const h = c.HostConfig || {};
  const cfg = {
    Image: ref,
    Env: minus(c.Config.Env, imgCfg.Env),
    Labels: labels,
    HostConfig: {
      Binds: h.Binds || [],
      ...(h.Mounts?.length ? { Mounts: h.Mounts } : {}),
      RestartPolicy: h.RestartPolicy || { Name: "no" },
      NetworkMode: h.NetworkMode || "default",
      ...(h.PortBindings && Object.keys(h.PortBindings).length ? { PortBindings: h.PortBindings } : {}),
    },
  };
  // The command and entrypoint only when the docker run gave its own.
  if (JSON.stringify(c.Config.Cmd) !== JSON.stringify(imgCfg.Cmd)) cfg.Cmd = c.Config.Cmd;
  if (JSON.stringify(c.Config.Entrypoint) !== JSON.stringify(imgCfg.Entrypoint)) cfg.Entrypoint = c.Config.Entrypoint;
  if (c.Config.User && c.Config.User !== imgCfg.User) cfg.User = c.Config.User;
  return cfg;
}

const at = (path) => posix.normalize(String(path)).replace(/(.)\/$/, "$1");
/** Where a -v line (<source>:<target>[:<options>]) mounts; the source may hold a colon (C:/x). */
const bindTarget = (bind) => at(bind.match(/^.+:(\/[^:]*)(?::[^:/]*)?$/)?.[1] ?? "");

/** Whether the container's own mounts say what is at /data, in a form that can be attached again: one volume with its name, or one folder. */
export function dataKnown(c) {
  const there = (c.Mounts || []).filter((m) => at(m.Destination) === "/data");
  return there.length === 1 && Boolean((there[0].Type === "volume" && there[0].Name) || (there[0].Type === "bind" && there[0].Source));
}

/**
 * The HostConfig fields that attach to a new container what the agent's container c has. What was given with -v, --mount or
 * --tmpfs stays as it was given. The rest is read from the container's mounts and attached by name: a nameless volume, which
 * Docker made for the image's VOLUME, for -v /path or for a --mount with no source, and what --volumes-from brought. Without
 * that, Docker makes a new, empty one.
 */
export function sameMounts(c) {
  const h = c.HostConfig || {};
  const real = c.Mounts || [];
  const given = (h.Mounts || []).map((m) => {
    if (m.Type !== "volume" || m.Source) return m;
    const name = real.find((x) => x.Type === "volume" && at(x.Destination) === at(m.Target))?.Name;
    return name ? { ...m, Source: name } : m;
  });
  const have = new Set([...(h.Binds || []).map(bindTarget), ...given.map((m) => at(m.Target)), ...Object.keys(h.Tmpfs || {}).map(at)]);
  const rest = real
    .filter((m) => !have.has(at(m.Destination)) && ((m.Type === "volume" && m.Name) || (m.Type === "bind" && m.Source)))
    .map((m) => ({ Type: m.Type, Source: m.Type === "volume" ? m.Name : m.Source, Target: m.Destination, ReadOnly: m.RW === false }));
  const mounts = [...given, ...rest];
  return {
    Binds: h.Binds || [],
    ...(mounts.length ? { Mounts: mounts } : {}),
    ...(h.Tmpfs && Object.keys(h.Tmpfs).length ? { Tmpfs: h.Tmpfs } : {}),
  };
}

export class Helper {
  constructor({ target, d = makeDocker(), log = (l) => process.stderr.write(`${new Date().toISOString()} updater: ${l}\n`), sleep = sleepMs, checkMs = CHECK_MS, self = hostname() }) {
    Object.assign(this, { target, d, log, sleep, checkMs, self });
  }

  async gp(args) {
    const r = await this.d.exec(this.target, ["gp", ...args], NO_KEY);
    return { code: r.code, ...gpLines(r.stdout) };
  }

  /** Nothing was swapped: the owner's word for a way back ends here, and a key that was put back for it leaves its old place. */
  async noSwap() {
    await this.d.exec(this.target, ["/usr/local/lib/gp/gp-keeper", "no-swap"], { user: "root" }).catch(() => {}); // an agent with no keeper has neither
  }

  /** Why the agent may not run `version` (the image ref), or null: a version that reads the key at its old place needs it back there first. */
  async keyFor(ref, version) {
    const image = await this.d.imageInspect(ref).catch(() => null);
    if (image?.Config?.Labels?.[KEY_LABEL] === "hidden") return null;
    let r;
    try {
      r = gpLines((await this.d.exec(this.target, ["/usr/local/lib/gp/gp-keeper", "put-back", "--asked-for", version], { user: "root" })).stdout);
    } catch {
      return null; // an agent with no keeper: its key is where every version reads it
    }
    if (r.KEY === "put-back") this.log(`the key is at its old place again, for ${version}`);
    return r.KEY === "refused" ? r.KEY_WHY : null;
  }

  /** One poll. Returns what happened: idle, waiting, busy, updated, reverted, failed. */
  async step() {
    const c = await this.d.inspect(this.target);
    if (!c || !c.State?.Running) return "waiting";
    let p;
    try {
      p = await this.gp(["update", "poll"]);
    } catch (e) {
      this.log(`could not ask ${this.target}: ${e.message}`);
      return "waiting";
    }
    if (p.code !== 0 || !p.UPDATE_REQUEST || p.UPDATE_REQUEST === "none") return "idle";
    const to = p.UPDATE_VERSION;
    const from = p.VERSION;
    const ref = parseRef(c.Config.Image);
    if (!ref) {
      this.log(`${this.target} runs ${c.Config.Image}, not <repository>:<tag>; it cannot be updated here`);
      await this.gp(["update", "failed", "--reason", "the agent's image has no repository and tag"]);
      await this.noSwap();
      return "failed";
    }
    const newRef = `${ref.repo}:${to}`;
    const oldRef = c.Config.Image;
    if (!this.pulled || this.pulled !== newRef) {
      try {
        this.log(`pulling ${newRef}`);
        await this.d.pull(ref.repo, to);
      } catch (e) {
        if (!(await this.d.imageInspect(newRef))) {
          this.log(`could not pull ${newRef}: ${e.message}`);
          await this.gp(["update", "failed", "--reason", `could not pull ${to}`]);
          await this.noSwap();
          return "failed";
        }
        this.log(`could not pull ${newRef} (${e.message}); using the copy already here`);
      }
      this.pulled = newRef;
    }
    const b = await this.gp(["update", "begin"]);
    if (b.UPDATE !== "begun") return "busy";
    this.pulled = null;
    const key = dataKnown(c) ? await this.agentKey() : null;
    if (!key) {
      const reason = dataKnown(c) ? "the agent's public key could not be read, so the new version could not be checked for the same agent" : "it cannot be told which volume or folder holds the agent's data (/data)";
      this.log(`not going to ${to}: ${reason}`);
      await this.gp(["update", "failed", "--reason", reason]);
      await this.noSwap();
      return "failed";
    }
    const why = await this.keyFor(newRef, to);
    if (why) {
      this.log(`not going to ${to}: ${why}`);
      await this.gp(["update", "failed", "--reason", why]);
      return "failed";
    }
    this.log(`${p.UPDATE_REQUEST === "rollback" ? "going back" : "updating"}: ${this.target} from ${from} to ${to}`);
    const oldImage = await this.d.imageInspect(c.Image).catch(() => null);
    const there = await this.swap(c, oldImage, newRef, to, key).catch(async (e) => {
      await this.noSwap();
      throw e;
    });
    if (there) {
      this.log(`${this.target} runs ${to}`);
      await this.moveSelf(newRef).catch((e) => this.log(`the helper stays on its tag: ${e.message}`));
      return "updated";
    }
    this.log(`${to} did not pass its check; back to ${oldRef}`);
    if (await this.swap(c, oldImage, oldRef, from, key)) {
      await this.gp(["update", "failed", "--reason", `${to} did not start`]).catch(() => {});
      return "reverted";
    }
    this.log(`${this.target} did not come back on ${oldRef} either; see its docker logs`);
    return "failed";
  }

  /** gp status --json in the agent's container, or null while it does not answer. */
  async status() {
    try {
      return JSON.parse((await this.d.exec(this.target, ["gp", "status", "--json"], NO_KEY)).stdout);
    } catch {
      return null;
    }
  }

  /** The public key of the agent that runs now, or null. A few tries: its key process may be starting again. */
  async agentKey() {
    for (let i = 0; i < 5; i++) {
      if (i) await this.sleep(2000);
      const key = (await this.status())?.agent_pubkey;
      if (key) return key;
    }
    return null;
  }

  /** Runs the container again on ref, with the mounts it has; true when gp status in it answers in time with version, the agent's public key and no error. */
  async swap(c, oldImage, ref, version, key) {
    const name = c.Name.replace(/^\//, "");
    const cfg = recreateConfig(c, ref, oldImage);
    Object.assign(cfg.HostConfig, sameMounts(c));
    await this.d.stop(name, 30);
    await this.d.remove(name); // never its volumes: a nameless /data may hold this agent's key
    try {
      await this.d.create(name, cfg);
      await this.d.start(name);
    } catch (e) {
      this.log(`${ref} did not start: ${e.message}`);
      return false; // the old container is gone: only the way back brings the agent back
    }
    const until = Date.now() + this.checkMs;
    while (Date.now() < until) {
      const s = await this.status(); // null: not up yet
      if (s?.agent_pubkey && s.agent_pubkey !== key) {
        this.log(`${ref} came up with another agent's key`);
        return false;
      }
      if (s?.version === version && s.state !== "error" && s.agent_pubkey === key) return true;
      await this.sleep(2000);
    }
    return false;
  }

  /** Puts this helper on ref: a short-lived container from ref replaces it under its name. */
  async moveSelf(ref) {
    const me = await this.d.inspect(this.self);
    if (!me) throw new Error("this helper's own container was not found");
    if (me.Config.Image === ref) return;
    const id = await this.d.create("", {
      Image: ref,
      Cmd: ["updater", "--replace", me.Id],
      HostConfig: { Binds: me.HostConfig?.Binds || [], ...(me.HostConfig?.Mounts?.length ? { Mounts: me.HostConfig.Mounts } : {}), AutoRemove: true, NetworkMode: me.HostConfig?.NetworkMode || "default" },
    });
    await this.d.start(id);
    this.log(`the helper moves onto ${ref}`);
  }
}

/** The short-lived side of moveSelf: replaces helper old with the same container on this image. */
export async function replaceHelper(oldId, { d = makeDocker(), self = hostname(), log = (l) => process.stderr.write(`updater: ${l}\n`) } = {}) {
  const old = await d.inspect(oldId);
  const me = await d.inspect(self);
  if (!old || !me) throw new GpError("updater-failed", "could not find the helper to replace");
  const oldImage = await d.imageInspect(old.Image).catch(() => null);
  const cfg = recreateConfig(old, me.Config.Image, oldImage);
  cfg.Cmd = old.Config.Cmd;
  const name = old.Name.replace(/^\//, "");
  await d.remove(old.Id, { volumes: true }); // with the nameless /data Docker made for the helper
  await d.create(name, cfg);
  await d.start(name);
  log(`${name} runs ${me.Config.Image}`);
  return 0;
}

export async function updater(argv, out, { d, sleep = sleepMs, forever = true } = {}) {
  const o = { poll: "10" };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    if (!["--target", "--poll", "--replace"].includes(k) || i + 1 >= argv.length) throw new GpError("usage", "usage: updater --target <container> [--poll <seconds>]", 2);
    o[k.slice(2)] = argv[i + 1];
  }
  if (o.replace) return replaceHelper(o.replace, d ? { d } : {});
  if (!o.target || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(o.target)) throw new GpError("usage", "usage: updater --target <container> [--poll <seconds>]", 2);
  const poll = Math.max(1, Number.parseInt(o.poll, 10) || 10) * 1000;
  out.header();
  const h = new Helper({ target: o.target, ...(d ? { d } : {}), sleep });
  h.log(`watching ${o.target}`);
  do {
    try {
      await h.step();
    } catch (e) {
      h.log(`${e.message}`);
    }
    if (forever) await sleep(poll);
  } while (forever);
  return 0;
}
