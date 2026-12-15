import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { stripVTControlCharacters } from "util";

import { configProfiles, resolveProfileDir } from "./claude-profiles";
import { pruneMcps } from "./prune";
import { readStateFrom, statePathFor, writeStateTo } from "./state";

describe("resolveProfileDir", () => {
  test("expands ~ and ~/… against home, resolves the rest against cwd", () => {
    expect(resolveProfileDir("~", "/home/u", "/work")).toBe("/home/u");
    expect(resolveProfileDir("~/.claude-a/", "/home/u", "/work")).toBe("/home/u/.claude-a");
    expect(resolveProfileDir("../p", "/home/u", "/work/repo")).toBe("/work/p");
    expect(resolveProfileDir("/abs/p", "/home/u", "/work")).toBe("/abs/p");
  });

  test("keeps ~ with extra slashes inside home", () => {
    expect(resolveProfileDir("~//tmp", "/home/u", "/work")).toBe("/home/u/tmp");
    expect(resolveProfileDir("~///", "/home/u", "/work")).toBe("/home/u");
  });
});

describe("configProfiles", () => {
  let home: string;
  let statePath: string;
  let logged: string[];
  let spy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ai-kit-profiles-"));
    statePath = join(home, "state.json");
    logged = [];
    spy = spyOn(console, "log").mockImplementation((msg: string) => {
      logged.push(stripVTControlCharacters(msg));
    });
  });

  afterEach(() => {
    spy.mockRestore();
    rmSync(home, { recursive: true, force: true });
  });

  test("stores absolute, de-duplicated paths in order, replacing the previous list", () => {
    mkdirSync(join(home, ".claude-a"));
    mkdirSync(join(home, "b"));
    configProfiles(["~/old"], { statePath, home, cwd: home });

    configProfiles(["~/.claude-a", "b", `${home}/.claude-a`], { statePath, home, cwd: home });

    expect(readStateFrom(statePath).claudeProfiles).toEqual([join(home, ".claude-a"), join(home, "b")]);
  });

  test("keeps the rest of state", () => {
    writeStateTo(statePath, { installations: [], machine: "dev" });
    configProfiles(["/x"], { statePath, home, cwd: home });
    expect(readStateFrom(statePath).machine).toBe("dev");
  });

  test("with no dirs, prints the list one path per line", () => {
    configProfiles(["/p/one", "/p/two"], { statePath, home, cwd: home });
    logged = [];

    configProfiles([], { statePath, home, cwd: home });

    expect(logged).toEqual(["/p/one", "/p/two"]);
  });

  test("with no dirs and none set, says so", () => {
    configProfiles([], { statePath, home, cwd: home });
    expect(logged).toEqual(["ℹ No Claude profiles set — a global install writes to ~/.claude.json and ~/.claude only"]);
  });

  test("a dir that doesn't exist is stored with a warning and not created", () => {
    configProfiles(["~/.claude-later"], { statePath, home, cwd: home });

    expect(readStateFrom(statePath).claudeProfiles).toEqual([join(home, ".claude-later")]);
    expect(logged).toContain(`⚠ ${join(home, ".claude-later")} does not exist — install skips it until it does`);
    expect(existsSync(join(home, ".claude-later"))).toBe(false);
  });

  test("--clear removes the key", () => {
    configProfiles(["/p/one"], { statePath, home, cwd: home });
    configProfiles([], { statePath, home, cwd: home, clear: true });
    expect("claudeProfiles" in readStateFrom(statePath)).toBe(false);
  });

  test("--clear with dirs is an error", () => {
    expect(() => configProfiles(["/p"], { statePath, home, cwd: home, clear: true })).toThrow("--clear");
  });
});

describe("pruneMcps across Claude profiles", () => {
  let home: string;
  let profile: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ai-kit-prune-home-"));
    profile = mkdtempSync(join(tmpdir(), "ai-kit-prune-profile-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  });

  const servers = { dropped: { command: "a" }, kept: { command: "b" }, hand: { command: "c" } };

  test("a global claude prune strips dropped servers from every listed profile, keeping the rest", () => {
    writeStateTo(statePathFor(home), { installations: [], claudeProfiles: [profile, join(home, ".claude-gone")] });
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: servers }));
    writeFileSync(join(profile, ".claude.json"), JSON.stringify({ theme: "dark", mcpServers: servers }));

    pruneMcps("claude", true, home, home, ["dropped"]);

    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf-8")).mcpServers).toEqual({
      kept: { command: "b" },
      hand: { command: "c" },
    });
    expect(JSON.parse(readFileSync(join(profile, ".claude.json"), "utf-8"))).toEqual({
      theme: "dark",
      mcpServers: { kept: { command: "b" }, hand: { command: "c" } },
    });
    expect(existsSync(join(home, ".claude-gone"))).toBe(false);
  });
});

describe("ai-kit config profiles (cli)", () => {
  const cli = join(import.meta.dir, "cli.ts");
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ai-kit-profiles-cli-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: home, encoding: "utf8", env: { ...process.env, HOME: home } });

  test("sets, prints, and clears the list", () => {
    mkdirSync(join(home, ".claude-a"));
    mkdirSync(join(home, "rel"));

    expect(run("config", "profiles", "~/.claude-a", "rel").status).toBe(0);
    expect(run("config", "profiles").stdout).toBe(`${join(home, ".claude-a")}\n${join(home, "rel")}\n`);

    const cleared = run("config", "profiles", "--clear");
    expect(cleared.status).toBe(0);
    expect(cleared.stdout).not.toContain("Unknown flag");
    expect(readStateFrom(statePathFor(home)).claudeProfiles).toBeUndefined();
  });

  test("an unknown config verb lists profiles among the available ones", () => {
    const res = run("config", "nope");
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Available: install, capture, machine, profiles");
  });
});
