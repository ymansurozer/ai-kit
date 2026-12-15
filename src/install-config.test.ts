import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";

import { stripOwnedKeys } from "./owned-keys";
import { findInstallationFrom, saveClaudeProfilesTo, saveInstallationTo, statePathFor } from "./state";

// The config phase rides the main `install` flow only on global installs, and both
// it and the target installer's MCP merge write under the real home directory. These
// tests drive `install`/`sync` in a subprocess with a temp HOME and a temp config
// tree injected via AI_KIT_CONFIG_DIR, so nothing touches the real home directory
// or the repo's live config/ tree (which holds real config in a personal fork).

const repoRoot = join(import.meta.dir, "..");
const installUrl = pathToFileURL(join(repoRoot, "src", "install.ts")).href;
const syncUrl = pathToFileURL(join(repoRoot, "src", "sync.ts")).href;

function run(script: string, homeDir: string, configDir: string): { status: number; stderr: string; stdout: string } {
  const r = spawnSync(process.execPath, ["-e", script], {
    cwd: repoRoot,
    env: { ...process.env, HOME: homeDir, AI_KIT_CONFIG_DIR: configDir },
    encoding: "utf8",
  });
  return { status: r.status ?? 1, stderr: r.stderr ?? "", stdout: r.stdout ?? "" };
}

function runInstallFrom(target: string, options: Record<string, unknown>, homeDir: string, configDir: string) {
  return run(
    `import { install } from ${JSON.stringify(installUrl)};\n` +
      `install(${JSON.stringify(target)}, ${JSON.stringify(options)});`,
    homeDir,
    configDir,
  );
}

function runSyncFrom(homeDir: string, configDir: string) {
  return run(`import { sync } from ${JSON.stringify(syncUrl)};\nsync();`, homeDir, configDir);
}

function readClaudeMcpServers(dir: string) {
  return JSON.parse(readFileSync(join(dir, ".claude.json"), "utf-8")).mcpServers;
}

describe("global install config phase", () => {
  let homeDir: string;
  let projectDir: string;
  let configDir: string;
  let mcpName: string;
  let mcpPath: string;

  beforeEach(() => {
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    homeDir = mkdtempSync(join(tmpdir(), "ai-kit-cfg-home-"));
    projectDir = mkdtempSync(join(tmpdir(), "ai-kit-cfg-project-"));
    configDir = mkdtempSync(join(tmpdir(), "ai-kit-cfg-tree-"));
    mcpName = `cfg-mcp-${suffix}`;
    mcpPath = join(repoRoot, "mcps", `${mcpName}.json`);

    writeFileSync(
      mcpPath,
      JSON.stringify({ description: "test mcp", config: { command: "npx", args: ["-y", "@test/pw"] } }, null, 2) + "\n",
    );

    writeConfig("claude/settings.json", '{"model":"opus"}');
    writeConfig("codex/config.toml", 'model = "gpt-5-codex"\n');
    writeConfig("pi/settings.json", '{"theme":"dark"}');
    writeConfig("opencode/opencode.json", '{"theme":"opencode-dark"}');
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(mcpPath, { force: true });
  });

  function writeConfig(relPath: string, content: string): void {
    const full = join(configDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }

  test("install <target> --global writes config alongside MCPs; per-repo leaves config roots untouched", () => {
    const global = runInstallFrom("codex", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(global.status).toBe(0);

    const codexConfig = join(homeDir, ".codex", "config.toml");
    const content = readFileSync(codexConfig, "utf-8");
    expect(content).toContain('model = "gpt-5-codex"');
    expect(content).toContain(`[mcp_servers.${mcpName}]`);

    // A per-repo install (no --global) never touches the config root.
    const perRepoHome = mkdtempSync(join(tmpdir(), "ai-kit-cfg-home2-"));
    try {
      const perRepo = runInstallFrom(
        "codex",
        { global: false, cwd: projectDir, skills: [], mcps: [mcpName] },
        perRepoHome,
        configDir,
      );
      expect(perRepo.status).toBe(0);
      expect(existsSync(join(perRepoHome, ".codex", "config.toml"))).toBe(false);
    } finally {
      rmSync(perRepoHome, { recursive: true, force: true });
    }
  });

  test("Codex config.toml holds both repo config and MCP sections; an immediate second run reports zero drift", () => {
    const first = runInstallFrom("codex", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(first.status).toBe(0);

    const dest = join(homeDir, ".codex", "config.toml");
    const afterFirst = readFileSync(dest, "utf-8");
    expect(afterFirst).toContain('model = "gpt-5-codex"');
    expect(afterFirst).toContain(`[mcp_servers.${mcpName}]`);

    // Second run with nothing changed: the recorded hash covers the post-merge file,
    // so config.toml is not flagged as drifted and the final bytes are identical.
    const second = runInstallFrom("codex", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(second.status).toBe(0);
    expect(second.stdout + second.stderr).not.toContain("drifted");
    expect(readFileSync(dest, "utf-8")).toBe(afterFirst);
  });

  test("global pi install with config + zero skills + MCPs requested records config hashes; re-install reports zero drift", () => {
    // Pi can install no MCPs, so this run installs nothing but config files. The
    // config phase must still fall through to state so its hashes get recorded —
    // otherwise the just-written config reads back as unmanaged/drifted forever.
    const first = runInstallFrom("pi", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(first.status).toBe(0);
    expect(first.stdout + first.stderr).toContain("Pi does not support MCPs");
    expect(readFileSync(join(homeDir, ".pi", "agent", "settings.json"), "utf-8")).toBe('{"theme":"dark"}');

    const state = JSON.parse(readFileSync(join(homeDir, ".ai-kit", "state.json"), "utf-8"));
    const pi = state.installations.find((i: { target: string }) => i.target === "pi");
    expect(pi).toBeDefined();
    expect(pi.config).toBe(true);
    expect(pi.configFiles["settings.json"]).toBeDefined();

    // An immediate identical re-install sees the recorded hash and skips nothing.
    const second = runInstallFrom("pi", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(second.status).toBe(0);
    expect(second.stdout + second.stderr).not.toContain("Skipped config");
  });

  test("Pi receives config files and no MCP config (behavior 11)", () => {
    const result = runInstallFrom("pi", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(result.status).toBe(0);

    expect(readFileSync(join(homeDir, ".pi", "agent", "settings.json"), "utf-8")).toBe('{"theme":"dark"}');
    // Pi has no MCP destination anywhere.
    expect(existsSync(join(homeDir, ".codex", "config.toml"))).toBe(false);
  });

  test("a banned Claude path blocks all targets before writes, and other targets can install individually", () => {
    writeConfig("claude/.claude.json", "{}");
    const options = { global: true, skills: [], mcps: [mcpName] };
    const all = runInstallFrom("all", options, homeDir, configDir);
    expect(all.status).not.toBe(0);
    expect(all.stderr).toContain("Refusing to ship config/claude/.claude.json");
    expect(existsSync(join(homeDir, ".ai-kit"))).toBe(false);
    expect(existsSync(join(homeDir, ".claude"))).toBe(false);

    const destinations = [".codex/config.toml", ".pi/agent/settings.json", ".config/opencode/opencode.json"];
    for (const dest of destinations) {
      expect(existsSync(join(homeDir, dest))).toBe(false);
    }

    const selected = run(
      `import { install } from ${JSON.stringify(installUrl)};
      for (const target of ["codex", "pi", "opencode"]) install(target, ${JSON.stringify(options)});`,
      homeDir,
      configDir,
    );
    expect(selected.status).toBe(0);
    for (const dest of destinations) {
      expect(existsSync(join(homeDir, dest))).toBe(true);
    }
  });

  test("Claude config hashes and requested MCPs survive a profile merge failure so sync can finish", () => {
    const profile = join(homeDir, ".claude-work");
    const statePath = statePathFor(homeDir);
    const profileSettings = join(profile, "settings.json");
    const profileMcps = join(profile, ".claude.json");
    mkdirSync(profile);
    saveClaudeProfilesTo(statePath, [profile]);
    writeFileSync(profileMcps, "{ malformed");
    const options = { global: true, skills: [], mcps: [mcpName] };

    const failed = runInstallFrom("claude", options, homeDir, configDir);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain(profileMcps);
    const recorded = findInstallationFrom(statePath, "claude", true, undefined);
    const hash = createHash("sha256").update('{"model":"opus"}').digest("hex");
    expect(recorded?.configFiles).toEqual({ "settings.json": hash, [profileSettings]: hash });
    expect(recorded?.skills).toEqual([]);
    expect(recorded?.mcps).toEqual([mcpName]);
    expect(recorded?.installedSkills).toBeUndefined();
    expect(recorded?.installedMcps).toBeUndefined();

    writeConfig("claude/settings.json", '{"model":"sonnet"}');
    writeFileSync(profileMcps, "{}");
    const retry = runSyncFrom(homeDir, configDir);
    expect(retry.status).toBe(0);
    expect(retry.stdout).not.toContain("Skipped config");
    expect(readFileSync(profileSettings, "utf-8")).toBe('{"model":"sonnet"}');
    expect(readFileSync(join(homeDir, ".claude/settings.json"), "utf-8")).toBe('{"model":"sonnet"}');
    expect(JSON.parse(readFileSync(profileMcps, "utf-8")).mcpServers[mcpName]).toBeDefined();
    expect(findInstallationFrom(statePath, "claude", true, undefined)?.installedMcps).toEqual([mcpName]);
  });

  test("a global Claude install with config files and MCPs warns about a missing profile once", () => {
    const missing = join(homeDir, ".claude-missing");
    const profile = join(homeDir, ".claude-work");
    mkdirSync(profile);
    saveClaudeProfilesTo(statePathFor(homeDir), [missing, profile]);

    const result = runInstallFrom("claude", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);

    expect(result.status).toBe(0);
    expect(result.stdout.match(/Claude profile ~\/\.claude-missing does not exist/g)).toHaveLength(1);
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(join(profile, "settings.json"))).toBe(true);
    expect(existsSync(join(profile, ".claude.json"))).toBe(true);
  });

  test("a Claude profile skipped during MCP setup gets pending removals on the next sync", () => {
    const gone = join(homeDir, ".claude-gone");
    const moved = join(homeDir, "moved");
    const kept = join(homeDir, ".claude-kept");
    mkdirSync(gone);
    mkdirSync(kept);
    const statePath = statePathFor(homeDir);
    saveClaudeProfilesTo(statePath, [gone, kept]);
    saveInstallationTo(statePath, {
      target: "claude",
      global: true,
      skills: [],
      mcps: [mcpName],
      installedMcps: ["retired"],
      installedAt: new Date().toISOString(),
    });
    for (const dir of [homeDir, gone, kept]) {
      writeFileSync(join(dir, ".claude.json"), '{"mcpServers":{"retired":{"command":"old"}}}');
    }
    writeFileSync(
      mcpPath,
      JSON.stringify({
        config: { command: "true" },
        setup: { command: "mv", args: [gone, moved] },
      }),
    );

    const result = run(
      `import { sync } from ${JSON.stringify(syncUrl)};
      delete process.env.AI_KIT_SKIP_MCP_SETUP;
      process.exitCode = sync() ? 0 : 1;`,
      homeDir,
      configDir,
    );

    expect(result.status).toBe(0);
    expect(result.stdout.match(/Claude profile ~\/\.claude-gone does not exist/g)).toHaveLength(1);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(join(moved, "settings.json"))).toBe(true);
    expect(readClaudeMcpServers(moved).retired).toBeDefined();
    expect(readClaudeMcpServers(moved)[mcpName]).toBeUndefined();
    for (const dir of [homeDir, kept]) {
      expect(readClaudeMcpServers(dir)[mcpName]).toBeDefined();
      expect(readClaudeMcpServers(dir).retired).toBeUndefined();
    }
    expect(findInstallationFrom(statePath, "claude", true, undefined)?.installedMcps).toEqual([mcpName, "retired"]);

    renameSync(moved, gone);
    expect(runSyncFrom(homeDir, configDir).status).toBe(0);
    expect(readClaudeMcpServers(gone)[mcpName]).toBeDefined();
    expect(readClaudeMcpServers(gone).retired).toBeUndefined();
    expect(findInstallationFrom(statePath, "claude", true, undefined)?.installedMcps).toEqual([mcpName]);
  });

  test("a global Claude install collapses aliases and writes config and MCPs through the real path", () => {
    const profile = join(homeDir, ".claude-work");
    const alias = join(homeDir, ".claude-alias");
    const statePath = statePathFor(homeDir);
    mkdirSync(profile);
    symlinkSync(profile, alias);
    saveClaudeProfilesTo(statePath, [alias, profile]);

    const result = runInstallFrom("claude", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);

    expect(result.status).toBe(0);
    expect(result.stdout.match(/resolves to the same directory/g)).toHaveLength(1);
    expect(result.stdout).toContain("Claude profile ~/.claude-work resolves to the same directory as ~/.claude-alias");
    expect(result.stdout).toContain(`Installed MCP ${mcpName} → ~/.claude-work/.claude.json`);
    expect(result.stdout).not.toContain(`Installed MCP ${mcpName} → ~/.claude-alias/.claude.json`);
    const hashes = findInstallationFrom(statePath, "claude", true, undefined)?.configFiles;
    expect(hashes?.[join(alias, "settings.json")]).toBeUndefined();
    expect(hashes?.[join(profile, "settings.json")]).toBeDefined();
  });

  test("a new nested repo file leaves a listed nested profile managed by its own copy", () => {
    const profile = join(homeDir, ".claude-work");
    const nested = join(profile, "nested");
    const alias = join(homeDir, ".claude-alias");
    const statePath = statePathFor(homeDir);
    const options = { global: true, skills: [], mcps: [mcpName] };
    mkdirSync(nested, { recursive: true });
    saveClaudeProfilesTo(statePath, [profile, join(alias, "nested")]);
    symlinkSync(profile, alias);
    expect(runInstallFrom("claude", options, homeDir, configDir).status).toBe(0);

    saveClaudeProfilesTo(statePath, [alias, profile, join(alias, "nested")]);
    writeConfig("claude/settings.json", '{"model":"sonnet"}');
    writeConfig("claude/nested/settings.json", '{"model":"haiku"}');
    const result = runInstallFrom("claude", options, homeDir, configDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Claude profile ~/.claude-work resolves to the same directory as ~/.claude-alias");
    expect(result.stdout).not.toContain("Skipped config");
    expect(result.stdout).toContain(`Installed MCP ${mcpName} → ~/.claude-work/.claude.json`);
    expect(result.stdout).not.toContain(`Installed MCP ${mcpName} → ~/.claude-alias/.claude.json`);
    for (const dir of [profile, nested]) {
      expect(readFileSync(join(dir, "settings.json"), "utf-8")).toBe('{"model":"sonnet"}');
    }
    expect(readFileSync(join(homeDir, ".claude", "nested", "settings.json"), "utf-8")).toBe('{"model":"haiku"}');
  });

  test("sync replaces the retired MCP in a real profile after its listed alias disappears", () => {
    const profile = join(homeDir, ".claude-work");
    const alias = join(homeDir, ".claude-alias");
    const statePath = statePathFor(homeDir);
    mkdirSync(profile);
    symlinkSync(profile, alias);
    saveClaudeProfilesTo(statePath, [alias, profile]);
    saveInstallationTo(statePath, {
      target: "claude",
      global: true,
      skills: [],
      mcps: [mcpName],
      installedMcps: ["retired"],
      installedAt: new Date().toISOString(),
    });
    writeFileSync(join(profile, ".claude.json"), '{"mcpServers":{"retired":{"command":"old"}}}');
    writeFileSync(
      mcpPath,
      JSON.stringify({
        config: { command: "true" },
        setup: { command: "unlink", args: [alias] },
      }),
    );

    const result = run(
      `import { sync } from ${JSON.stringify(syncUrl)};
      delete process.env.AI_KIT_SKIP_MCP_SETUP;
      process.exitCode = sync() ? 0 : 1;`,
      homeDir,
      configDir,
    );

    expect(result.status).toBe(0);
    expect(existsSync(alias)).toBe(false);
    const servers = readClaudeMcpServers(profile);
    expect(servers[mcpName]).toBeDefined();
    expect(servers.retired).toBeUndefined();
  });

  test("install all --global fans config out to every target", () => {
    const result = runInstallFrom("all", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
    expect(result.status).toBe(0);

    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".codex", "config.toml"))).toBe(true);
    expect(existsSync(join(homeDir, ".pi", "agent", "settings.json"))).toBe(true);
    expect(existsSync(join(homeDir, ".config", "opencode", "opencode.json"))).toBe(true);

    // Every target's global entry is recorded as config-bearing.
    const state = JSON.parse(readFileSync(join(homeDir, ".ai-kit", "state.json"), "utf-8"));
    for (const inst of state.installations) {
      expect(inst.config).toBe(true);
    }
  });
});

describe("global install config phase on a file that is both mcp-managed and machine-owned", () => {
  // Codex's config.toml is the canonical case: ai-kit writes the repo config, the
  // target installer's MCP merge appends server sections on top, and Codex itself
  // writes project trust entries into `projects`. The hash recorded after that
  // merge must be the stripped one, or the next run reads ai-kit's own merge —
  // or a trust entry — as drift.
  let homeDir: string;
  let configDir: string;
  let mcpName: string;
  let mcpPath: string;

  beforeEach(() => {
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    homeDir = mkdtempSync(join(tmpdir(), "ai-kit-owned-home-"));
    configDir = mkdtempSync(join(tmpdir(), "ai-kit-owned-tree-"));
    mcpName = `owned-mcp-${suffix}`;
    mcpPath = join(repoRoot, "mcps", `${mcpName}.json`);

    writeFileSync(
      mcpPath,
      JSON.stringify({ description: "test mcp", config: { command: "npx", args: ["-y", "@test/pw"] } }, null, 2) + "\n",
    );

    writeConfig("machine-owned.json", JSON.stringify({ codex: { "config.toml": ["projects"] } }));
    writeConfig("codex/config.toml", 'model = "gpt-5-codex"\n');
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(mcpPath, { force: true });
  });

  function writeConfig(relPath: string, content: string): void {
    const full = join(configDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }

  function installCodex() {
    return runInstallFrom("codex", { global: true, skills: [], mcps: [mcpName] }, homeDir, configDir);
  }

  function destPath(): string {
    return join(homeDir, ".codex", "config.toml");
  }

  test("a second global install reports zero drift and zero skipped files", () => {
    const first = installCodex();
    expect(first.status).toBe(0);
    const afterFirst = readFileSync(destPath(), "utf-8");
    expect(afterFirst).toContain(`[mcp_servers.${mcpName}]`);

    const second = installCodex();
    expect(second.status).toBe(0);
    const output = second.stdout + second.stderr;
    expect(output).not.toContain("drifted");
    expect(output).not.toContain("Skipped config");

    const afterSecond = readFileSync(destPath(), "utf-8");
    expect(afterSecond).toContain('model = "gpt-5-codex"');
    expect(afterSecond).toContain(`[mcp_servers.${mcpName}]`);

    // Recorded stripped, not raw: a byte-identical destination would also pass the
    // legacy raw-hash fallback above, so pin what the post-merge step actually wrote.
    const state = JSON.parse(readFileSync(join(homeDir, ".ai-kit", "state.json"), "utf-8"));
    const codex = state.installations.find((i: { target: string }) => i.target === "codex");
    expect(codex.configFiles["config.toml"]).toBe(
      createHash("sha256")
        .update(stripOwnedKeys(afterSecond, ["projects"], "toml", "config.toml"))
        .digest("hex"),
    );
  });

  test("a trust entry Codex writes into the owned key survives the next install, MCP sections intact", () => {
    expect(installCodex().status).toBe(0);

    // Codex trusts a directory, appending to the key the machine owns; the repo
    // moves on independently.
    writeFileSync(
      destPath(),
      readFileSync(destPath(), "utf-8") + '\n[projects."/tmp/repo"]\ntrust_level = "trusted"\n',
    );
    writeConfig("codex/config.toml", 'model = "gpt-5.1-codex-max"\n');

    const second = installCodex();
    expect(second.status).toBe(0);
    expect(second.stdout + second.stderr).not.toContain("Skipped config");

    const written = readFileSync(destPath(), "utf-8");
    expect(written).toContain('model = "gpt-5.1-codex-max"');
    expect(written).toContain('[projects."/tmp/repo"]');
    expect(written).toContain('trust_level = "trusted"');
    expect(written).toContain(`[mcp_servers.${mcpName}]`);
  });
});

describe("sync propagates config to tracked global targets (behaviors 14, 15)", () => {
  let homeDir: string;
  let configDir: string;
  let statePath: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "ai-kit-cfg-sync-"));
    configDir = mkdtempSync(join(tmpdir(), "ai-kit-cfg-sync-tree-"));
    statePath = join(homeDir, ".ai-kit", "state.json");
    mkdirSync(join(homeDir, ".ai-kit"), { recursive: true });
    writeConfig("claude/settings.json", '{"model":"opus"}');
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  });

  function writeConfig(relPath: string, content: string): void {
    const full = join(configDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }

  function seedState(installations: unknown[]): void {
    writeFileSync(statePath, JSON.stringify({ installations }, null, 2) + "\n");
  }

  test("a config-only state entry (skills:[], mcps:[]) still gets its config phase on sync", () => {
    seedState([
      {
        target: "claude",
        global: true,
        config: true,
        skills: [],
        mcps: [],
        configFiles: {},
        installedAt: "2026-01-01",
      },
    ]);

    const result = runSyncFrom(homeDir, configDir);
    expect(result.status).toBe(0);
    expect(readFileSync(join(homeDir, ".claude", "settings.json"), "utf-8")).toBe('{"model":"opus"}');
  });

  test("a file added to the config tree lands on a tracked global target at the next sync", () => {
    seedState([
      {
        target: "claude",
        global: true,
        config: true,
        skills: [],
        mcps: [],
        configFiles: {},
        installedAt: "2026-01-01",
      },
    ]);

    // First sync installs the existing file and records its hash.
    expect(runSyncFrom(homeDir, configDir).status).toBe(0);
    expect(existsSync(join(homeDir, ".claude", "settings.json"))).toBe(true);

    // A new file appears in the tree; the next sync re-scans and installs it.
    writeConfig("claude/CLAUDE.md", "# added later");
    expect(runSyncFrom(homeDir, configDir).status).toBe(0);
    expect(readFileSync(join(homeDir, ".claude", "CLAUDE.md"), "utf-8")).toBe("# added later");
  });

  test("a sync over a drifted config file completes successfully (no failure, no backoff)", () => {
    // Install once so the destination is managed and its hash recorded.
    seedState([
      {
        target: "claude",
        global: true,
        config: true,
        skills: [],
        mcps: [],
        configFiles: {},
        installedAt: "2026-01-01",
      },
    ]);
    expect(runSyncFrom(homeDir, configDir).status).toBe(0);

    // A human (or the harness) edits the destination out from under ai-kit.
    const dest = join(homeDir, ".claude", "settings.json");
    writeFileSync(dest, '{"model":"hand-edited"}');

    // Sync must report the drift skip but exit cleanly — a drift skip is not an
    // install failure, so watch never backs off.
    const result = runSyncFrom(homeDir, configDir);
    expect(result.status).toBe(0);
    expect(readFileSync(dest, "utf-8")).toBe('{"model":"hand-edited"}');
  });

  // `watch` never checks config drift itself — its install step shells out to
  // `ai-kit sync` (see subprocessInstall in src/watch.ts), which is exactly what
  // runSyncFrom drives here. So pinning behavior 14 (owned-key churn doesn't
  // appear in watch's drift reports) at the sync() level pins it on the watch
  // path too, with no separate watch-side plumbing to test.
  test("owned-key-only churn reports no drift on the sync path watch uses (behavior 14)", () => {
    writeConfig("machine-owned.json", JSON.stringify({ claude: { "settings.json": ["model"] } }));
    writeConfig("claude/settings.json", '{"model":"opus","theme":"dark"}');
    seedState([
      {
        target: "claude",
        global: true,
        config: true,
        skills: [],
        mcps: [],
        configFiles: {},
        installedAt: "2026-01-01",
      },
    ]);
    expect(runSyncFrom(homeDir, configDir).status).toBe(0);

    // The harness switches the model out from under ai-kit — the only local change.
    const dest = join(homeDir, ".claude", "settings.json");
    writeFileSync(dest, '{"model":"sonnet","theme":"dark"}');

    const result = runSyncFrom(homeDir, configDir);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("Skipped config");
    expect(result.stdout + result.stderr).not.toContain("drifted");
    // The machine's model survives the sync; nothing else changed either.
    expect(JSON.parse(readFileSync(dest, "utf-8"))).toEqual({ model: "sonnet", theme: "dark" });
  });

  test("a non-owned-key edit still reports drift on the sync path watch uses (behavior 14)", () => {
    writeConfig("machine-owned.json", JSON.stringify({ claude: { "settings.json": ["model"] } }));
    writeConfig("claude/settings.json", '{"model":"opus","theme":"dark"}');
    seedState([
      {
        target: "claude",
        global: true,
        config: true,
        skills: [],
        mcps: [],
        configFiles: {},
        installedAt: "2026-01-01",
      },
    ]);
    expect(runSyncFrom(homeDir, configDir).status).toBe(0);

    // A hand edit to a key nobody owns — still drift, exactly as before this feature.
    const dest = join(homeDir, ".claude", "settings.json");
    const handEdited = '{"model":"opus","theme":"hand-edited"}';
    writeFileSync(dest, handEdited);
    writeConfig("claude/settings.json", '{"model":"opus","theme":"light"}');

    const result = runSyncFrom(homeDir, configDir);
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).toContain("Skipped config");
    expect(readFileSync(dest, "utf-8")).toBe(handEdited);
  });
});
