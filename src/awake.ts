import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "./proc.js";

/**
 * presentation — keep the *display* awake (also blocks the screensaver and the
 *   idle screen lock); this is the "Keynote presentation / fullscreen video"
 *   behaviour. compute — let the display sleep but keep the *system* running so
 *   long background work isn't suspended.
 */
export type AwakeMode = "presentation" | "compute";

export interface AwakeState {
  readonly active: boolean;
  readonly pid: number | null;
  readonly mode: AwakeMode | null;
  /** ISO timestamp of when the current assertion was (re)started. */
  readonly since: string | null;
  readonly ttlSeconds: number | null;
}

const INACTIVE: AwakeState = {
  active: false,
  pid: null,
  mode: null,
  since: null,
  ttlSeconds: null,
};

const STATE_DIR = join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".cache"), "mac-awake-mcp");
const STATE_FILE_PATTERN = /^caffeinate(-[0-9a-f]{16})?\.json$/;

/**
 * Each owner (a Claude Code session, an MCP server process) has its own state
 * file, so releasing one never puts the Mac to sleep under another. The owner
 * comes from a hook payload: it is hashed, never used as a path. Without an
 * owner (manual CLI use) the shared file applies.
 */
function stateFile(owner?: string): string {
  if (!owner) return join(STATE_DIR, "caffeinate.json");
  const id = createHash("sha256").update(owner).digest("hex").slice(0, 16);
  return join(STATE_DIR, `caffeinate-${id}.json`);
}

function allStateFiles(): string[] {
  try {
    return readdirSync(STATE_DIR)
      .filter((name) => STATE_FILE_PATTERN.test(name))
      .map((name) => join(STATE_DIR, name));
  } catch {
    return [];
  }
}

/** Skip respawning if a matching assertion was refreshed more recently than this. */
const REFRESH_DEBOUNCE_MS = 60_000;

/**
 * Returns the `caffeinate` flags for a mode.
 * -d prevent display sleep, -i prevent idle system sleep,
 * -s prevent system sleep (on AC), -m prevent disk idle sleep.
 */
export function caffeinateFlags(mode: AwakeMode): string[] {
  return mode === "presentation" ? ["-d", "-i"] : ["-i", "-s", "-m"];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Guards against PID reuse: only act on a PID that is actually a caffeinate. */
function isOurCaffeinate(pid: number): boolean {
  try {
    const comm = execFileSync("ps", ["-p", String(pid), "-o", "comm="], {
      encoding: "utf8",
    }).trim();
    return comm.endsWith("caffeinate");
  } catch {
    return false;
  }
}

function readState(file: string): AwakeState | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as AwakeState;
  } catch {
    return null;
  }
}

function writeState(file: string, state: AwakeState): void {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2));
}

function clearState(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    /* nothing to clear */
  }
}

/** Reconciles the stored state with the OS: a dead/recycled PID reads as inactive. */
function liveStateIn(file: string): AwakeState {
  const st = readState(file);
  if (st && st.pid != null && isAlive(st.pid) && isOurCaffeinate(st.pid)) {
    return { ...st, active: true };
  }
  if (st) clearState(file);
  return INACTIVE;
}

/** This owner's assertion, or the inactive state. */
export function liveState(owner?: string): AwakeState {
  return liveStateIn(stateFile(owner));
}

/** Every live assertion, most recent first. */
export function liveStates(): AwakeState[] {
  return allStateFiles()
    .map(liveStateIn)
    .filter((state) => state.active)
    .sort((a, b) => (b.since ?? "").localeCompare(a.since ?? ""));
}

export interface StartOptions {
  /** Who holds the assertion; see `stateFile`. */
  readonly owner?: string;
  readonly mode?: AwakeMode;
  /** Auto-release after N seconds (caffeinate -t). Null/0 = no cap. */
  readonly ttlSeconds?: number | null;
  /** Release automatically when this PID exits (caffeinate -w). */
  readonly watchPid?: number | null;
}

/** Starts a fresh keep-awake assertion, replacing the one this owner already holds. */
export function startAwake(opts: StartOptions = {}): AwakeState {
  const mode = opts.mode ?? "presentation";
  stopAwake(opts.owner); // one caffeinate process per owner

  const args = caffeinateFlags(mode);
  if (opts.watchPid != null) args.push("-w", String(opts.watchPid));
  if (opts.ttlSeconds != null && opts.ttlSeconds > 0) {
    args.push("-t", String(Math.floor(opts.ttlSeconds)));
  }

  const child = spawn("caffeinate", args, { detached: true, stdio: "ignore" });
  child.unref();
  if (child.pid == null) throw new Error("Failed to launch caffeinate (no PID returned).");

  const state: AwakeState = {
    active: true,
    pid: child.pid,
    mode,
    since: new Date().toISOString(),
    ttlSeconds: opts.ttlSeconds ?? null,
  };
  writeState(stateFile(opts.owner), state);
  return state;
}

/**
 * Refreshes keep-awake for event-driven callers (hooks). Debounced so a burst
 * of events doesn't churn caffeinate processes.
 */
export function keepAwakeRefresh(mode: AwakeMode, ttlSeconds: number, owner?: string): AwakeState {
  const st = liveState(owner);
  if (st.active && st.mode === mode && st.since != null) {
    const ageMs = Date.now() - Date.parse(st.since);
    if (Number.isFinite(ageMs) && ageMs < REFRESH_DEBOUNCE_MS) return st;
  }
  return startAwake({ mode, ttlSeconds, owner });
}

export interface StopResult {
  readonly stopped: boolean;
  readonly pid: number | null;
}

function stopIn(file: string): StopResult {
  const st = readState(file);
  const pid = st?.pid ?? null;
  if (pid != null && isAlive(pid) && isOurCaffeinate(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already exited */
    }
    clearState(file);
    return { stopped: true, pid };
  }
  clearState(file);
  return { stopped: false, pid };
}

/** Stops this owner's assertion only. Safe to call when nothing is running. */
export function stopAwake(owner?: string): StopResult {
  return stopIn(stateFile(owner));
}

/** Stops every tracked assertion, whoever holds it. */
export function stopAllAwake(): StopResult[] {
  return allStateFiles().map(stopIn);
}

/** Live state plus a best-effort snapshot of our caffeinate power assertions. */
export async function status(): Promise<{
  /** The most recent live assertion, or the inactive state. */
  state: AwakeState;
  /** How many sessions are keeping the Mac awake. */
  holders: number;
  assertions: string;
}> {
  const states = liveStates();
  const state = states[0] ?? INACTIVE;
  let assertions = "(could not read `pmset -g assertions`)";
  try {
    const { stdout } = await run("pmset", ["-g", "assertions"]);
    const lines = stdout
      .split("\n")
      .filter((l) => /caffeinate/i.test(l))
      .map((l) => l.trim());
    assertions = lines.length > 0 ? lines.join("\n") : "(no caffeinate assertion active)";
  } catch {
    /* keep the fallback message */
  }
  return { state, holders: states.length, assertions };
}
