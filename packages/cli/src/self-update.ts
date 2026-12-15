/**
 * Keeping the CLI current: it updates itself, and `soreqen update` does it now.
 *
 * ## Never in the way
 *
 * What a start says comes from the *last* check's result, saved in
 * `~/.soreqen/update-check.json`, so starting SoreQen never waits on the
 * network. A fresh check runs in the background at most every few hours and
 * informs the next start. `SOREQEN_NO_UPDATE_CHECK=1` turns checking off, as
 * does running from a source checkout, which is updated with git, not npm.
 *
 * ## Updating itself (16 Dec 2026)
 *
 * Until 0.1.2 the CLI only said "Run `soreqen update`", and most people never
 * did. Now, when a newer version is known, it is installed **when the session
 * ends**: a small process waits for this one to exit, then installs that exact
 * version with the same tool that installed this one (npm, pnpm, bun, yarn).
 * After the session, because Windows will not replace files a running session
 * is using. The next start says it was updated, or why it could not be and
 * what to run instead. A version that failed is not tried again for a day.
 *
 * `soreqen update --auto off` (or `SOREQEN_NO_AUTO_UPDATE=1`) keeps the notice
 * and leaves installing to the person.
 *
 * ## Which version
 *
 * Whatever the npm registry says `latest` is for this package's own name, read
 * from its package.json — so the check follows the package wherever it is
 * published, and a release is launched by `npm publish`, nothing else.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { soreqenHome } from "./extensions.js";

const HOUR_MS = 3_600_000;
/** How old the saved answer may be before a start asks the registry again. */
const RECHECK_MS = 4 * HOUR_MS;
/** A version whose install failed is left alone this long. */
const RETRY_MS = 24 * HOUR_MS;

export interface PackageInfo {
  name: string;
  version: string;
  /** Not published: a workspace build. */
  private: boolean;
  /** Where the package is installed. */
  dir: string;
}

export function packageInfo(): PackageInfo {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string; private?: boolean };
    return { name: pkg.name ?? "", version: pkg.version ?? "0.0.0", private: pkg.private === true, dir };
  } catch {
    return { name: "", version: "0.0.0", private: true, dir };
  }
}

/** `1.2.10` > `1.2.9`; a pre-release is older than its release. */
export function isNewer(candidate: string, current: string): boolean {
  const parse = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split("-", 2);
    return { nums: core.split(".").map((n) => Number(n) || 0), pre: pre ?? null };
  };
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < 3; i++) {
    if ((a.nums[i] ?? 0) !== (b.nums[i] ?? 0)) return (a.nums[i] ?? 0) > (b.nums[i] ?? 0);
  }
  if (a.pre === b.pre) return false;
  if (a.pre === null) return true; // 1.0.0 is newer than 1.0.0-beta
  if (b.pre === null) return false;
  return a.pre > b.pre;
}

interface Applied {
  from: string;
  to: string;
  ok: boolean;
  at: number;
  /** The command, for running it by hand when it failed. */
  command: string;
  error?: string;
}

interface Cache {
  checkedAt: number;
  latest: string | null;
  /** False: tell, do not install. Absent means on. */
  auto?: boolean;
  /** The last version whose install failed, and when: left alone for a day. */
  failed?: { version: string; at: number };
  /** What the last install did, said once at the next start. */
  applied?: Applied;
}

function cachePath(): string {
  return join(soreqenHome(), "update-check.json");
}

function readCache(): Cache | null {
  try {
    return JSON.parse(readFileSync(cachePath(), "utf8")) as Cache;
  } catch {
    return null;
  }
}

function writeCache(next: Cache): void {
  try {
    mkdirSync(dirname(cachePath()), { recursive: true });
    writeFileSync(cachePath(), JSON.stringify(next));
  } catch {
    // A read-only home: no cache, and a check on every start instead.
  }
}

function checksDisabled(info: PackageInfo): boolean {
  return info.private || !info.name || process.env["SOREQEN_NO_UPDATE_CHECK"] === "1" || process.env["CI"] === "true";
}

/** Whether a newer version is installed by itself. On unless switched off. */
export function autoUpdates(cache: Cache | null = readCache()): boolean {
  if (process.env["SOREQEN_NO_AUTO_UPDATE"] === "1" || process.env["SOREQEN_AUTO_UPDATE"] === "0") return false;
  return cache?.auto !== false;
}

/** `soreqen update --auto on|off`. */
export function setAutoUpdates(on: boolean): void {
  writeCache({ ...(readCache() ?? { checkedAt: 0, latest: null }), auto: on });
}

/**
 * The newest published version, from the registry: a version, "unpublished"
 * when the registry has never heard of the name, or null when it could not be
 * asked.
 */
export async function latestVersion(name: string, fetchImpl: typeof fetch = fetch): Promise<string | "unpublished" | null> {
  const registry = (process.env["SOREQEN_UPDATE_REGISTRY"] ?? "https://registry.npmjs.org").replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${registry}/${name.replace("/", "%2f")}/latest`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4_000),
    });
    if (res.status === 404) return "unpublished";
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === "string" ? body.version : null;
  } catch {
    return null;
  }
}

async function refresh(info: PackageInfo): Promise<string | "unpublished" | null> {
  const found = await latestVersion(info.name);
  const latest = found === "unpublished" ? null : found;
  // Read again: another session may have written since this one started.
  const now = readCache();
  writeCache({ ...(now ?? {}), checkedAt: Date.now(), latest: found === null ? (now?.latest ?? null) : latest });
  return found;
}

/** How this copy was installed, so it is updated the same way. */
export function installer(info: PackageInfo, version = "latest"): { command: string; args: string[] } | { source: true } {
  // Both separators, whatever this system uses, so a path reads the same everywhere.
  const path = info.dir.replace(/\\/g, "/").toLowerCase();
  // Run from the monorepo: updated with git.
  if (!path.includes("/node_modules/") && existsSync(join(info.dir, "src"))) return { source: true };
  const spec = `${info.name}@${version}`;
  if (path.includes("/pnpm/") || path.includes("/.pnpm/")) return { command: "pnpm", args: ["add", "-g", spec] };
  if (path.includes("/.bun/")) return { command: "bun", args: ["add", "-g", spec] };
  if (path.includes("/yarn/")) return { command: "yarn", args: ["global", "add", spec] };
  return { command: "npm", args: ["install", "-g", spec] };
}

/**
 * Runs in a process of its own, with nothing of the CLI loaded, so that no
 * file it would replace is held open: waits for the session to end, installs,
 * and leaves word for the next start. Arguments: the session's pid, the cache
 * file, a JSON job.
 */
const APPLY_SCRIPT = String.raw`
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [pid, cacheFile, jobText] = process.argv.slice(1);
const job = JSON.parse(jobText);
const read = () => { try { return JSON.parse(fs.readFileSync(cacheFile, "utf8")); } catch { return {}; } };
const lock = cacheFile + ".lock";
const alive = (p) => { try { process.kill(Number(p), 0); return true; } catch (e) { return e && e.code === "EPERM"; } };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const started = Date.now();
while (alive(pid) && Date.now() - started < 6 * 3600e3) sleep(700);
// Another session's update is already running: one is enough.
try { const held = fs.statSync(lock); if (Date.now() - held.mtimeMs < 15 * 60e3) process.exit(0); } catch {}
try { fs.writeFileSync(lock, String(process.pid)); } catch {}
let installed = "";
try { installed = JSON.parse(fs.readFileSync(job.pkg, "utf8")).version || ""; } catch {}
let ok = installed === job.to, error;
if (!ok) {
  const r = spawnSync(job.command, { shell: true, windowsHide: true, encoding: "utf8", timeout: 10 * 60e3 });
  ok = r.status === 0;
  if (!ok) error = String((r.stderr || r.stdout || (r.error && r.error.message) || "exit " + r.status)).trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 400);
}
const now = read();
fs.writeFileSync(cacheFile, JSON.stringify({ ...now, applied: { from: job.from, to: job.to, ok, at: Date.now(), command: job.command, ...(error ? { error } : {}) } }));
try { fs.unlinkSync(lock); } catch {}
`;

let armed = false;

/** What an update to install at the end of the session is. */
export interface UpdateJob {
  from: string;
  to: string;
  command: string;
  /** This package's package.json: the version it says once installed. */
  pkg: string;
}

/** Install it once this session has ended. Does nothing twice. */
function installWhenDone(job: UpdateJob): void {
  if (armed) return;
  armed = true;
  process.once("exit", () => {
    try {
      // Its own process group, no console window, nothing inherited: it outlives this one.
      const child = spawn(process.execPath, ["-e", APPLY_SCRIPT, String(process.pid), cachePath(), JSON.stringify(job)], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, NODE_OPTIONS: "" },
      });
      child.unref();
    } catch {
      // Nothing to be done at exit; the next start tries again.
    }
  });
}

/**
 * The notice for this start, from what the last check found — and a new
 * check in the background when that one is a few hours old. When a newer
 * version is known and updating itself is on, it is installed when this
 * session ends. Returns null when there is nothing to say.
 */
export function updateNotice(info: PackageInfo = packageInfo(), o: { install?: (job: UpdateJob) => void } = {}): string | null {
  if (checksDisabled(info)) return null;
  let cache = readCache();
  if (!cache || Date.now() - cache.checkedAt > RECHECK_MS) {
    // Not awaited: its answer is for the next start.
    void refresh(info);
  }

  // What the last session's update did, said once.
  const applied = cache?.applied;
  let said: string | null = null;
  if (cache && applied) {
    cache = { ...cache, applied: undefined, ...(applied.ok ? { failed: undefined } : { failed: { version: applied.to, at: applied.at } }) };
    writeCache(cache);
    if (applied.ok && !isNewer(applied.to, info.version)) said = `Updated to SoreQen Code ${applied.to}.`;
    else if (!applied.ok) said = `SoreQen Code ${applied.to} could not be installed${applied.error ? ` (${applied.error})` : ""}. Close every SoreQen Code session, then run: ${applied.command}`;
  }

  const latest = cache?.latest;
  if (!latest || !isNewer(latest, info.version)) return said;

  const how = installer(info, latest);
  const failedLately = cache?.failed?.version === latest && Date.now() - cache.failed.at < RETRY_MS;
  if (!("source" in how) && autoUpdates(cache) && !failedLately) {
    (o.install ?? installWhenDone)({ from: info.version, to: latest, command: `${how.command} ${how.args.join(" ")}`, pkg: join(info.dir, "package.json") });
    return [said, `SoreQen Code ${latest} is available (you have ${info.version}). It installs by itself when this session ends.`].filter(Boolean).join(" ");
  }
  return [said, `SoreQen Code ${latest} is available (you have ${info.version}). Run \`soreqen update\`.`].filter(Boolean).join(" ");
}

/** `soreqen update`. Returns the process exit code. */
export async function runUpdate(log: (line: string) => void = console.log, o: { auto?: "on" | "off" } = {}): Promise<number> {
  if (o.auto) {
    setAutoUpdates(o.auto === "on");
    log(o.auto === "on" ? "SoreQen Code now installs new versions by itself, when a session ends." : "SoreQen Code will tell you about new versions and leave installing them to you.");
    return 0;
  }
  const info = packageInfo();
  const how = installer(info);
  if ("source" in how) {
    log(`This is SoreQen Code from source (${info.dir}). Update it with \`git pull\` and \`pnpm build\`.`);
    return 0;
  }
  if (info.private || !info.name) {
    log("This build of SoreQen Code is not a published package, so there is nothing to update from.");
    return 0;
  }
  log(`Checking for a newer SoreQen Code than ${info.version}…`);
  const latest = await refresh(info);
  if (latest === "unpublished") {
    log(`${info.name} is not on the package registry yet, so there is nothing newer to install.`);
    return 0;
  }
  if (!latest) {
    log("Could not reach the package registry. Try again, or check your connection.");
    return 1;
  }
  if (!isNewer(latest, info.version)) {
    log(`You have the latest version (${info.version}).`);
    return 0;
  }
  const exact = installer(info, latest) as { command: string; args: string[] };
  log(`Installing ${latest} with: ${exact.command} ${exact.args.join(" ")}`);
  // Windows will not replace files an open session is using (node-pty's
  // terminal module), and the install then fails partway.
  if (process.platform === "win32") log("Close any other SoreQen Code sessions first; Windows cannot replace files they are using.");
  // Windows runs npm, pnpm and yarn through .cmd shims, which only a shell starts.
  const result = spawnSync(`${exact.command} ${exact.args.join(" ")}`, [], { stdio: "inherit", shell: true });
  if (result.status !== 0) {
    log(`The install did not finish (exit ${result.status ?? "unknown"}). Close every SoreQen Code session, then run it yourself: ${exact.command} ${exact.args.join(" ")}`);
    return result.status ?? 1;
  }
  // Only new sessions load the new files; an open one is not restarted under
  // the person (that would end its turn), so say what it takes.
  log(`Updated to SoreQen Code ${latest}. Sessions already open keep running ${info.version} until you restart them.`);
  return 0;
}
