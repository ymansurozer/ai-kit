import { existsSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { join, resolve, sep } from "path";

import { log } from "./log";
import { readClaudeProfilesFrom, readStateFrom, saveClaudeProfilesTo, STATE_PATH, statePathFor } from "./state";

/** Resolve a profile dir argument to an absolute path: `~` and `~/…` against `home`, anything else against `cwd`. */
export function resolveProfileDir(raw: string, home: string, cwd: string): string {
  if (raw === "~") {
    return resolve(home);
  }
  if (raw.startsWith("~/")) {
    // Every leading slash goes, or `~//tmp` would resolve to `/tmp`.
    return resolve(home, raw.slice(1).replace(/^\/+/, ""));
  }
  return resolve(cwd, raw);
}

function isDir(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

/** `path` with a leading `home` shown as `~`, for log lines. */
export function tildePath(path: string, home: string): string {
  if (path === home) {
    return "~";
  }
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

/**
 * The extra Claude profile dirs a global install manages beside the defaults —
 * MCPs in `<dir>/.claude.json`, config files under `<dir>/`: the listed dirs from `home`'s state, minus `home`
 * itself (already the default destination). Skip missing dirs and collapse aliases,
 * preferring a listed path with recorded config hashes, then the first listed path.
 */
export function claudeProfileDirs(
  home: string,
  warnSkipped: boolean,
  recordedHashes?: Record<string, string>,
): string[] {
  const state = readStateFrom(statePathFor(home));
  const byRealPath = new Map<string, string[]>();
  for (const dir of new Set(state.claudeProfiles ?? [])) {
    if (resolve(dir) === resolve(home)) {
      continue;
    }
    if (!isDir(dir)) {
      if (warnSkipped) {
        log.warn(`Claude profile ${tildePath(dir, home)} does not exist — skipped`);
      }
      continue;
    }
    const realPath = realpathSync(dir);
    const paths = byRealPath.get(realPath);
    if (paths) {
      paths.push(dir);
    } else {
      byRealPath.set(realPath, [dir]);
    }
  }

  const hashes =
    recordedHashes ??
    state.installations.find((i) => i.target === "claude" && i.global && i.path === undefined)?.configFiles;
  const managedPaths = Object.keys(hashes ?? {});
  return [...byRealPath.values()].map((paths) => {
    const [first] = paths;
    if (paths.length === 1) {
      return first;
    }
    const keep =
      paths.find((dir) => {
        const prefix = join(dir, sep);
        return managedPaths.some((path) => path.startsWith(prefix));
      }) ?? first;
    if (warnSkipped) {
      for (const dir of paths) {
        if (dir !== keep) {
          log.warn(
            `Claude profile ${tildePath(dir, home)} resolves to the same directory as ${tildePath(keep, home)} — skipped`,
          );
        }
      }
    }
    return keep;
  });
}

export interface ConfigProfilesOptions {
  clear?: boolean;
  statePath?: string;
  home?: string;
  cwd?: string;
}

/**
 * `ai-kit config profiles [dir…] [--clear]`. With dirs, replace the stored list
 * (absolute, de-duplicated, order kept); with `--clear`, empty it; with neither,
 * print it one path per line.
 */
export function configProfiles(dirs: string[], options: ConfigProfilesOptions = {}): void {
  const statePath = options.statePath ?? STATE_PATH;
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();

  if (options.clear) {
    if (dirs.length > 0) {
      throw new Error("ai-kit config profiles --clear takes no directories");
    }
    saveClaudeProfilesTo(statePath, []);
    log.success("Claude profiles cleared");
    return;
  }

  if (dirs.length === 0) {
    const stored = readClaudeProfilesFrom(statePath);
    if (stored.length === 0) {
      log.info("No Claude profiles set — a global install writes to ~/.claude.json and ~/.claude only");
      return;
    }
    for (const dir of stored) {
      console.log(dir);
    }
    return;
  }

  const resolved = [...new Set(dirs.map((d) => resolveProfileDir(d, home, cwd)))];
  saveClaudeProfilesTo(statePath, resolved);
  for (const dir of resolved) {
    if (!isDir(dir)) {
      log.warn(`${dir} does not exist — install skips it until it does`);
    }
  }
  log.success(`Claude profiles set: ${resolved.join(", ")}`);
}
