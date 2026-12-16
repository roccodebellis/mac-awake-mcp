import { basename } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the OS layer so the keep-awake state machine can be tested deterministically
// on any platform (no real caffeinate / ps / pmset).
const spawn = vi.fn();
const execFileSync = vi.fn();
vi.mock("node:child_process", () => ({ spawn, execFileSync }));

// A tiny in-memory stand-in for the state directory, keyed by file name.
const files = new Map<string, string>();
const existsSync = vi.fn((path: string) => files.has(basename(path)));
const readFileSync = vi.fn((path: string) => {
  const data = files.get(basename(path));
  if (data === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return data;
});
const writeFileSync = vi.fn((path: string, data: string) => {
  files.set(basename(path), data);
});
const mkdirSync = vi.fn();
const readdirSync = vi.fn(() => [...files.keys()]);
const rmSync = vi.fn((path: string) => {
  files.delete(basename(path));
});
vi.mock("node:fs", () => ({
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  rmSync,
}));

const run = vi.fn(async () => ({ stdout: "", stderr: "" }));
vi.mock("../src/proc.js", () => ({ run }));

const awake = await import("../src/awake.js");

/** Serialize a state object the way writeState would, to seed the fake file. */
function seed(state: Record<string, unknown>): void {
  files.set("caffeinate.json", JSON.stringify(state, null, 2));
}

const ALIVE_PRESENTATION = {
  active: true,
  pid: 4242,
  mode: "presentation",
  since: new Date().toISOString(),
  ttlSeconds: 900,
};

beforeEach(() => {
  vi.clearAllMocks();
  files.clear();
  spawn.mockReturnValue({ pid: 4242, unref: vi.fn() });
  execFileSync.mockReturnValue("caffeinate\n");
  vi.spyOn(process, "kill").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("caffeinateFlags", () => {
  it("presentation keeps the display awake (blocks screensaver + lock)", () => {
    expect(awake.caffeinateFlags("presentation")).toEqual(["-d", "-i"]);
  });

  it("compute keeps the system awake but lets the display sleep", () => {
    const flags = awake.caffeinateFlags("compute");
    expect(flags).toEqual(["-i", "-s", "-m"]);
    expect(flags).not.toContain("-d");
  });
});

describe("liveState", () => {
  it("returns inactive when there is no state file", () => {
    expect(awake.liveState()).toMatchObject({ active: false, pid: null });
  });

  it("reports active when the tracked PID is a live caffeinate", () => {
    seed(ALIVE_PRESENTATION);
    expect(awake.liveState()).toMatchObject({ active: true, pid: 4242, mode: "presentation" });
  });

  it("clears stale state when the PID is dead", () => {
    seed(ALIVE_PRESENTATION);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    expect(awake.liveState().active).toBe(false);
    expect(rmSync).toHaveBeenCalled();
  });

  it("treats EPERM from kill(0) as alive (process exists, not ours to signal)", () => {
    seed(ALIVE_PRESENTATION);
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    expect(awake.liveState().active).toBe(true);
  });

  it("ignores a live PID that is not a caffeinate (PID reuse)", () => {
    seed(ALIVE_PRESENTATION);
    execFileSync.mockReturnValue("node\n");
    expect(awake.liveState().active).toBe(false);
  });

  it("treats a failing ps lookup as not-ours", () => {
    seed(ALIVE_PRESENTATION);
    execFileSync.mockImplementation(() => {
      throw new Error("ps failed");
    });
    expect(awake.liveState().active).toBe(false);
  });

  it("returns inactive when the state file is corrupt", () => {
    files.set("caffeinate.json", "}{ not json");
    expect(awake.liveState().active).toBe(false);
  });
});

describe("startAwake", () => {
  it("spawns presentation caffeinate with watch PID and TTL", () => {
    const state = awake.startAwake({ mode: "presentation", watchPid: 99, ttlSeconds: 120 });
    expect(spawn).toHaveBeenCalledWith(
      "caffeinate",
      ["-d", "-i", "-w", "99", "-t", "120"],
      expect.objectContaining({ detached: true, stdio: "ignore" }),
    );
    expect(state).toMatchObject({ active: true, pid: 4242, mode: "presentation", ttlSeconds: 120 });
    expect(writeFileSync).toHaveBeenCalled();
  });

  it("spawns compute caffeinate without watch/TTL when omitted", () => {
    awake.startAwake({ mode: "compute" });
    expect(spawn).toHaveBeenCalledWith("caffeinate", ["-i", "-s", "-m"], expect.anything());
  });

  it("defaults to presentation mode", () => {
    expect(awake.startAwake().mode).toBe("presentation");
  });

  it("throws when caffeinate yields no PID", () => {
    spawn.mockReturnValue({ pid: undefined, unref: vi.fn() });
    expect(() => awake.startAwake()).toThrow(/Failed to launch caffeinate/);
  });
});

describe("keepAwakeRefresh", () => {
  it("does not respawn within the debounce window for the same mode", () => {
    seed(ALIVE_PRESENTATION);
    const state = awake.keepAwakeRefresh("presentation", 900);
    expect(spawn).not.toHaveBeenCalled();
    expect(state.pid).toBe(4242);
  });

  it("respawns when the existing assertion is stale", () => {
    seed({ ...ALIVE_PRESENTATION, since: "2000-01-01T00:00:00.000Z" });
    awake.keepAwakeRefresh("presentation", 900);
    expect(spawn).toHaveBeenCalled();
  });

  it("respawns when the requested mode differs", () => {
    seed(ALIVE_PRESENTATION);
    awake.keepAwakeRefresh("compute", 900);
    expect(spawn).toHaveBeenCalled();
  });
});

describe("stopAwake", () => {
  it("SIGTERMs a live caffeinate and clears state", () => {
    seed(ALIVE_PRESENTATION);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const result = awake.stopAwake();
    expect(kill).toHaveBeenCalledWith(4242, "SIGTERM");
    expect(result).toEqual({ stopped: true, pid: 4242 });
    expect(rmSync).toHaveBeenCalled();
  });

  it("is a no-op when nothing is tracked", () => {
    expect(awake.stopAwake()).toEqual({ stopped: false, pid: null });
  });
});

describe("several sessions", () => {
  let nextPid = 100;
  let running: Set<number>;

  beforeEach(() => {
    nextPid = 100;
    running = new Set();
    spawn.mockImplementation(() => {
      const pid = nextPid++;
      running.add(pid);
      return { pid, unref: vi.fn() };
    });
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (!running.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (signal === "SIGTERM") running.delete(pid);
      return true;
    });
  });

  it("one session finishing leaves the other awake", () => {
    awake.keepAwakeRefresh("presentation", 900, "A");
    const b = awake.keepAwakeRefresh("presentation", 900, "B");
    awake.stopAwake("A");
    expect(awake.liveState("A").active).toBe(false);
    expect(awake.liveState("B")).toMatchObject({ active: true, pid: b.pid });
    expect(running.size).toBe(1);
  });

  it("a session keeps a single process when it changes mode", () => {
    awake.keepAwakeRefresh("presentation", 900, "A");
    awake.keepAwakeRefresh("compute", 900, "A");
    expect(running.size).toBe(1);
  });

  it("stopAllAwake releases every session and the shared state", () => {
    awake.startAwake();
    awake.startAwake({ owner: "A" });
    awake.startAwake({ owner: "B" });
    expect(awake.stopAllAwake()).toHaveLength(3);
    expect(running.size).toBe(0);
    expect(files.size).toBe(0);
  });

  it("never uses the owner as a path", () => {
    awake.startAwake({ owner: "../../etc/passwd" });
    expect(writeFileSync.mock.calls[0]?.[0]).toMatch(
      /mac-awake-mcp[/\\]caffeinate-[0-9a-f]{16}\.json$/,
    );
  });

  it("status counts the holders and ignores other files", async () => {
    files.set("flash.json", "{}");
    awake.startAwake({ owner: "A" });
    awake.startAwake({ owner: "B" });
    expect(await awake.status()).toMatchObject({ state: { active: true }, holders: 2 });
  });

  it("treats a missing state directory as nothing to release", () => {
    readdirSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    expect(awake.stopAllAwake()).toEqual([]);
  });
});

describe("status", () => {
  it("returns only the caffeinate pmset assertion lines", async () => {
    run.mockResolvedValue({
      stdout: "  pid 1: PreventUserIdleDisplaySleep via caffeinate\nother junk\n",
      stderr: "",
    });
    const { assertions } = await awake.status();
    expect(assertions).toContain("caffeinate");
    expect(assertions).not.toContain("other junk");
  });

  it("reports when no caffeinate assertion is present", async () => {
    run.mockResolvedValue({ stdout: "nothing relevant here\n", stderr: "" });
    expect((await awake.status()).assertions).toMatch(/no caffeinate assertion/);
  });

  it("falls back to a friendly message when pmset cannot be read", async () => {
    run.mockRejectedValue(new Error("pmset missing"));
    expect((await awake.status()).assertions).toMatch(/could not read/);
  });
});
