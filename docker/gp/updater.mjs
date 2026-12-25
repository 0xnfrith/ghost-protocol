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
//   1. pulls the version while the agent still works, by the digest the agent's
//      release check noted when that is of the agent's own repository, else by
//      its tag (a pull that fails with the image already here goes on with that
//      copy);
//   2. runs `gp update begin`, which waits for start's idle test: busy, it
//      tries again at the next poll. For a version from before the agent's key
//      was hidden from it (docker/keeper/gp-keeper) it first asks the keeper, as
//      root, to put the key back where that version reads it. The keeper does
//      that only for the owner's own way back to the version that ran before;
//      refused, nothing is swapped (gp update failed);
//   3. reads what is mounted at /data and the agent's public key. If it cannot
//      tell either, it swaps nothing (gp update failed says why);
//   4. swaps: renames the agent's container to <name>.before-update, stops it,
//      and runs the same one again (same name, restart policy and settings, and
//      the very volumes it has, a nameless one too) on the new version. The new
//      container's label ghost-protocol.update says what step 5 looks for;
//   5. checks it: within 2 minutes, `gp status --json` in the new container
//      answers with the new version, the same public key and no error; and
//      within 5 minutes it is `running`, and stays so for 20 seconds, if it was
//      that before. Then the old
//      container is removed. If not, it is the way back: the new container is
//      stopped, the old one is started and told (gp update failed), the new one
//      is removed, and the old one gets its name again;
//   6. after a good swap it moves itself onto the new version too (a short-lived
//      container from the new image replaces this one under the same name),
//      so the helper always runs the agent's version; and after an update it
//      removes the images of GHOST Protocol older than the one before, when no
//      container uses them.
// A helper that was stopped in the middle (the computer went off) finds the
// container of step 4 when it starts again, and finishes or undoes the swap
// before anything else (settle). So one agent runs, and nothing else is left.
// A missing or stopped agent container is waited for; the helper stays up.
// It logs to stderr (docker logs), never a key or a token.
import { hostname } from "node:os";
import { posix } from "node:path";
import { GpError } from "./out.mjs";
import { docker as makeDocker } from "./dockerapi.mjs";
import { STABLE, cmp } from "./versions.mjs";

export const CHECK_MS = 120 * 1000;
/** How long a new version may take to be running again: it starts Claude and signs in to the relay first. */
export const RUNNING_MS = 300 * 1000;
/**
 * How long it has to stay running, once it says so. The first answers can be left from before: the old container's state is in the volume until the new one
 * writes its own. And running is written just before Claude is launched, so a version whose Claude ends at once says it too, for a moment.
 */
export const STEADY_MS = 20 * 1000;
/** The old container's name while the new one is checked, after the agent's own. */
export const KEPT = ".before-update";
/** The label of a container the helper made: JSON {from, to, key, running}, what its check looks for. */
export const UPDATE_LABEL = "ghost-protocol.update";
/** The image label of a version that keeps the key from the agent (docker/Dockerfile). */
export const KEY_LABEL = "ghost-protocol.key";
// What docker exec would bring into a process of the agent's user from the container's environment, and must not.
const NO_KEY = { user: "node", env: ["GP_RELAY_KEY="] };
/** How often the agent is told that its helper is there while a step takes long (a pull, a check): it takes one not heard for a minute for gone. */
const BEAT_MS = 20 * 1000;
/** <repository>:<version>@<digest> */
const PIN_RE = /^(.+):([^/:@]+)@(sha256:[0-9a-f]{64})$/;
/** The version an image says it is ("" when it says none). */
const versionIn = (image) => (image?.Config?.Env || []).find((e) => e.startsWith("GP_IMAGE_VERSION="))?.slice("GP_IMAGE_VERSION=".length) ?? "";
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
  delete labels[UPDATE_LABEL]; // of the update before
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
  constructor({ target, d = makeDocker(), log = (l) => process.stderr.write(`${new Date().toISOString()} updater: ${l}\n`), sleep = sleepMs, checkMs = CHECK_MS, runningMs = RUNNING_MS, steadyMs = STEADY_MS, self = hostname() }) {
    Object.assign(this, { target, d, log, sleep, checkMs, runningMs, steadyMs, self, fresh: true });
  }

  async gp(args, container = this.target) {
    const r = await this.d.exec(container, ["gp", ...args], NO_KEY);
    return { code: r.code, ...gpLines(r.stdout) };
  }

  /** Nothing was swapped: the owner's word for a way back ends here, and a key that was put back for it leaves its old place. */
  async noSwap(container = this.target) {
    await this.d.exec(container, ["/usr/local/lib/gp/gp-keeper", "no-swap"], { user: "root" }).catch(() => {}); // an agent with no keeper has neither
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

  /** Says to the agent that runs again that the update did not work out. An older version does not know --cut-off: it finds out by itself. */
  async sayFailed(reason, { cutOff = false, container } = {}) {
    await this.gp(["update", "failed", "--reason", reason, ...(cutOff ? ["--cut-off"] : [])], container).catch((e) => this.log(`could not tell the agent: ${e.message}`));
  }

  /**
   * Finishes or undoes a swap that an earlier run of the helper left half done. Returns null when there was none, else what step returns:
   *   - no agent container, or one that never started: the old one comes back;
   *   - one that was stopped while the old one runs: the way back was under way, and goes on;
   *   - one that this helper made and that did start: its check, as in a swap;
   *   - one that somebody else made meanwhile (an installer run again): it stays, and the old one goes.
   */
  async settle() {
    const old = await this.d.inspect(this.target + KEPT);
    if (!old) return null;
    this.log("an update was cut off; settling it");
    const c = await this.d.inspect(this.target);
    if (!c || c.State?.Status === "created") {
      await this.back(c, "the update was cut off", true);
      return "reverted";
    }
    let u;
    try {
      u = JSON.parse(c.Config.Labels[UPDATE_LABEL]);
    } catch {
      u = null;
    }
    if (u && old.State?.Running && !c.State?.Running) {
      await this.back(c, `${u.to} did not pass its check`);
      return "reverted";
    }
    await this.d.stop(old.Id, 30); // a restart policy of always starts it with Docker
    if (!u) {
      await this.d.remove(old.Id);
      return null;
    }
    return this.judge(u, c.Config.Image);
  }

  /**
   * The way back: the new container (if there is one) stops, the old one runs and knows why, the new one goes, and the old one has its name again. In this
   * order settle finds at each point what is left to do, and a version that failed is known as such.
   */
  async back(made, reason, cutOff = false) {
    const kept = this.target + KEPT;
    if (made) await this.d.stop(made.Id, 30);
    await this.d.start(kept);
    await this.sayFailed(reason, { cutOff, container: kept });
    if (made) await this.d.remove(made.Id); // never its volumes: a nameless /data may hold this agent's key
    await this.d.rename(kept, this.target);
  }

  /** The end of a swap whose new container was started: it passes its check and the old one goes, or the old one comes back. */
  async judge(u, ref) {
    if (await this.passes(u)) {
      await this.d.remove(this.target + KEPT);
      this.log(`${this.target} runs ${u.to}`);
      if (cmp(u.to, u.from) > 0) await this.prune(parseRef(ref).repo, u.from).catch((e) => this.log(`old images stay: ${e.message}`));
      // Last: the container that takes this one's place ends it.
      await this.moveSelf(ref).catch((e) => this.log(`the helper stays on its version: ${e.message}`));
      return "updated";
    }
    this.log(`${u.to} did not pass its check; back to ${u.from}`);
    await this.back(await this.d.inspect(this.target), `${u.to} did not pass its check`);
    // The old version may say the failed update as an error: it answers, which is enough.
    if (await this.passes({ to: u.from, key: u.key, running: false, errors: true })) return "reverted";
    this.log(`${this.target} did not come back on ${u.from} either; see its docker logs`);
    return "failed";
  }

  /** Removes the images of GHOST Protocol (repository repo) older than version `before`, when no container, stopped ones too, uses them. */
  async prune(repo, before) {
    const used = new Set((await this.d.containers()).map((c) => c.ImageID));
    const ours = (await this.d.images()).filter((i) => [...(i.RepoTags || []), ...(i.RepoDigests || [])].some((n) => n.startsWith(`${repo}:`) || n.startsWith(`${repo}@`)));
    for (const { Id } of ours) {
      if (used.has(Id)) continue;
      const version = versionIn(await this.d.imageInspect(Id));
      if (!STABLE.test(version) || cmp(version, before) >= 0) continue;
      await this.d.removeImage(Id).then(() => this.log(`removed the image of ${version}`), (e) => this.log(`the image of ${version} stays: ${e.message}`));
    }
  }

  /** One poll. Returns what happened: idle, waiting, busy, updated, reverted, failed. */
  async step() {
    const beat = setInterval(() => this.gp(["update", "poll"]).catch(() => {}), BEAT_MS); // no agent just now: nobody to tell
    try {
      return await this.round();
    } finally {
      clearInterval(beat);
    }
  }

  async round() {
    const settled = await this.settle();
    if (settled) return settled;
    const c = await this.d.inspect(this.target);
    if (!c || !c.State?.Running) return "waiting";
    if (this.fresh) {
      // What an earlier run of the helper left: an update that began and touched no container yet, or a helper that did not move with the agent.
      if ((await this.status())?.state === "updating") {
        await this.sayFailed("the update was cut off", { cutOff: true });
        await this.noSwap();
      }
      this.fresh = false;
      if (c.Config.Labels?.[UPDATE_LABEL]) await this.moveSelf(c.Config.Image).catch((e) => this.log(`the helper stays on its version: ${e.message}`));
    }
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
    // The digest comes from the agent's own files, so it only ever picks an image of the repository the agent runs from.
    const pin = p.UPDATE_IMAGE?.match(PIN_RE);
    const digest = pin && pin[1] === ref.repo && pin[2] === to ? pin[3] : null;
    const newRef = `${ref.repo}:${to}${digest ? `@${digest}` : ""}`;
    if (!this.pulled || this.pulled !== newRef) {
      try {
        this.log(`pulling ${newRef}`);
        await this.d.pull(ref.repo, digest ?? to);
      } catch (e) {
        if (!(await this.d.imageInspect(newRef))) {
          this.log(`could not pull ${newRef}: ${e.message}`);
          await this.gp(["update", "failed", "--reason", `could not pull ${to}`]);
          await this.noSwap();
          return "failed";
        }
        this.log(`could not pull ${newRef} (${e.message}); using the copy already here`);
      }
      // The digest was the agent's word: what it names has to be that version, before anything is swapped or any key is put back for it.
      const says = digest ? versionIn(await this.d.imageInspect(newRef)) : to;
      if (says !== to) {
        this.log(`not going to ${to}: ${newRef} is ${says || "no version of GHOST Protocol"}`);
        await this.sayFailed(`the image noted for ${to} is not that version`);
        await this.noSwap();
        return "failed";
      }
      this.pulled = newRef;
    }
    const was = await this.status();
    // By its version: another request may have taken this one's place since the poll. (An older agent's begin takes no version.)
    let b = await this.gp(["update", "begin", to]);
    if (b.code === 2) b = await this.gp(["update", "begin"]);
    if (b.UPDATE !== "begun") return "busy";
    this.pulled = null;
    const key = dataKnown(c) ? await this.agentKey() : null;
    if (!key) {
      const reason = dataKnown(c) ? "the agent's public key could not be read, so the new version could not be checked for the same agent" : "it cannot be told which volume or folder holds the agent's data (/data)";
      this.log(`not going to ${to}: ${reason}`);
      await this.sayFailed(reason, { cutOff: dataKnown(c) }); // a key that is not read just now says nothing about the version: later again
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
    const u = { from, to, key, running: was?.state === "running" };
    let made;
    try {
      made = await this.swap(c, oldImage, newRef, u);
    } catch (e) {
      await this.noSwap(c.Id);
      throw e; // the next poll settles it
    }
    if (made) return this.judge(u, newRef);
    await this.back(await this.d.inspect(this.target), `${to} did not start`);
    return "reverted";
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

  /** Puts the agent's container aside and runs it again on ref, with the mounts it has; false when Docker does not make or start the new one. */
  async swap(c, oldImage, ref, u) {
    const cfg = recreateConfig(c, ref, oldImage);
    Object.assign(cfg.HostConfig, sameMounts(c));
    cfg.Labels[UPDATE_LABEL] = JSON.stringify(u);
    await this.d.rename(c.Id, this.target + KEPT);
    await this.d.stop(c.Id, 30);
    try {
      await this.d.create(this.target, cfg);
      await this.d.start(this.target);
      return true;
    } catch (e) {
      this.log(`${ref} did not start: ${e.message}`);
      return false;
    }
  }

  /** Whether gp status in the agent's container answers in time with version `to`, the agent's public key and no error (unless `errors`), and stays running for steadyMs if it must. */
  async passes({ to, key, running, errors = false }) {
    const since = Date.now();
    let steady = null; // since when each answer said running
    let answered = false; // once it did, one answer that is missing does not end its time
    for (;;) {
      const s = await this.status(); // null: not up yet
      if (s?.agent_pubkey && s.agent_pubkey !== key) {
        this.log(`${to} came up with another agent's key`);
        return false;
      }
      const answers = s?.version === to && (errors || s.state !== "error") && s.agent_pubkey === key;
      if (answers && !running) return true;
      if (answers && s.state === "running") {
        steady ??= Date.now();
        if (Date.now() - steady >= this.steadyMs) return true;
      } else if (s) steady = null;
      answered ||= answers;
      if (Date.now() - since >= (answered ? this.runningMs : this.checkMs) + (steady === null ? 0 : this.steadyMs)) return false;
      await this.sleep(2000);
    }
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
  // The old helper goes last: cut off before that, it starts again with Docker and moves once more.
  const name = old.Name.replace(/^\//, "").replace(/\.before-update$/, "");
  if (old.Name !== `/${name}`) await d.remove(name, { volumes: true });
  else await d.rename(old.Id, name + KEPT);
  try {
    await d.create(name, cfg);
    await d.start(name);
  } catch (e) {
    await d.remove(name, { volumes: true });
    await d.rename(old.Id, name);
    throw e;
  }
  await d.remove(old.Id, { volumes: true }); // with the nameless /data Docker made for the helper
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
