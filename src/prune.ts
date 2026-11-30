import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

import { claudeProfileDirs } from "./claude-profiles";
import { log } from "./log";
import { stripClaudeMcpEntries } from "./targets/claude";
import { stripCodexMcpSections } from "./targets/codex";
import { configRootFor, type TargetName } from "./targets/descriptors";
import { stripOpencodeMcpEntries } from "./targets/opencode";

/**
 * The skills directory a target installs into, per scope — the exact expression
 * each target installer uses (see the installers in `src/targets/`). Orphan pruning
 * deletes `join(dir, name)` for every skill name dropped since the last run.
 */
export function skillsDirFor(target: TargetName, global: boolean, cwd: string, home: string): string {
  switch (target) {
    case "claude":
      return global ? join(configRootFor("claude", home), "skills") : join(cwd, ".agents", "skills");
    case "codex":
    case "pi":
      return global ? join(home, ".agents", "skills") : join(cwd, ".agents", "skills");
    case "opencode":
      return global ? join(configRootFor("opencode", home), "skills") : join(cwd, ".opencode", "skills");
  }
}

/**
 * Delete the skill directories for `names` from the target's skills directory.
 * Only names the caller pulled from the recorded snapshot ever reach here, so a
 * hand-placed skill dir sitting alongside is never touched. Idempotent via
 * `force: true`: a name whose dir is already gone is a no-op.
 */
export function pruneSkills(target: TargetName, global: boolean, cwd: string, home: string, names: string[]): void {
  if (names.length === 0) {
    return;
  }
  const dir = skillsDirFor(target, global, cwd, home);
  for (const name of names) {
    rmSync(join(dir, name), { recursive: true, force: true });
    log.info(`Removed skill ${name} from ${dir}`);
  }
}

/** The MCP destination files and matching section-stripper for a target that
 * supports MCP config; `undefined` for Pi, which installs no MCPs. Claude's global
 * destinations include each extra profile's `.claude.json` (see `claudeProfileDirs`). */
function mcpDestFor(
  target: TargetName,
  global: boolean,
  cwd: string,
  home: string,
): { paths: string[]; strip: (content: string, names: string[], sourcePath?: string) => string } | undefined {
  switch (target) {
    case "claude":
      return {
        paths: global
          ? [join(home, ".claude.json"), ...claudeProfileDirs(home, false).map((dir) => join(dir, ".claude.json"))]
          : [join(cwd, ".mcp.json")],
        strip: stripClaudeMcpEntries,
      };
    case "codex":
      return {
        paths: [global ? join(configRootFor("codex", home), "config.toml") : join(cwd, ".codex", "config.toml")],
        strip: stripCodexMcpSections,
      };
    case "opencode":
      return {
        paths: [global ? join(configRootFor("opencode", home), "opencode.json") : join(cwd, "opencode.json")],
        strip: stripOpencodeMcpEntries,
      };
    case "pi":
      return undefined;
  }
}

/**
 * Remove the named MCP entries from the target's MCP destination files, leaving
 * every other entry and all non-MCP content intact (the strippers only touch the
 * ai-kit-rendered sections). A missing destination file has nothing to strip. Pi
 * has no MCP support, so its prune list is always empty.
 */
export function pruneMcps(target: TargetName, global: boolean, cwd: string, home: string, names: string[]): void {
  if (names.length === 0) {
    return;
  }
  const dest = mcpDestFor(target, global, cwd, home);
  if (!dest) {
    return;
  }
  for (const path of dest.paths) {
    if (!existsSync(path)) {
      continue;
    }
    const content = readFileSync(path, "utf-8");
    const stripped = dest.strip(content, names, path);
    if (stripped !== content) {
      writeFileSync(path, stripped);
      log.info(`Removed MCP(s) ${names.join(", ")} from ${path}`);
    }
  }
}
