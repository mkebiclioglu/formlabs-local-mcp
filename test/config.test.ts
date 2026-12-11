import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { adoptInstall, candidatePaths, isLoopback, loadConfig, managedInstallDir, validateRemoteHost } from "../src/config.js";
import { tmp } from "./helpers.js";

describe("loadConfig", () => {
  it("defaults to loopback, home allowlist, telemetry off, no spawn without a binary", () => {
    const home = tmp();
    const cfg = loadConfig({ env: {}, home, platform: "darwin", findServer: () => undefined });
    expect(cfg.baseUrl).toBe("http://127.0.0.1:44388");
    expect(cfg.preformServerPath).toBeUndefined();
    expect(cfg.spawn).toBe(false);
    expect(cfg.allowedPaths).toEqual([home]);
    expect(cfg.telemetry).toBe(false);
    expect(cfg.remote).toBeUndefined();
    expect(isLoopback(cfg.baseUrl)).toBe(true);
  });

  it("spawns when a binary is auto-detected and honours PREFORM_SERVER_PATH over detection", () => {
    const home = tmp();
    const found = join(home, "found");
    writeFileSync(found, "");
    const cfg = loadConfig({ env: {}, home, platform: "darwin", findServer: () => found });
    expect(cfg.preformServerPath).toBe(found);
    expect(cfg.spawn).toBe(true);
    const explicit = loadConfig({ env: { PREFORM_SERVER_PATH: "/x/y" }, home, platform: "darwin", findServer: () => found });
    expect(explicit.preformServerPath).toBe("/x/y");
  });

  it("disables spawn for PREFORM_SPAWN=0 and for a remote URL", () => {
    const home = tmp();
    const base = { home, platform: "darwin" as const, findServer: () => "/bin/sh" };
    expect(loadConfig({ ...base, env: { PREFORM_SPAWN: "0" } }).spawn).toBe(false);
    const remote = loadConfig({ ...base, env: { PREFORM_SERVER_URL: "http://10.0.0.5:44388/" } });
    expect(remote.spawn).toBe(false);
    expect(remote.baseUrl).toBe("http://10.0.0.5:44388");
    expect(isLoopback(remote.baseUrl)).toBe(false);
  });

  it("reads allowed paths with the platform separator and expands ~", () => {
    const home = tmp();
    mkdirSync(join(home, "a"));
    const cfg = loadConfig({ env: { FORMLABS_ALLOWED_PATHS: `~/a:/tmp` }, home, platform: "darwin", findServer: () => undefined });
    expect(cfg.allowedPaths[0]).toBe(join(home, "a"));
    expect(cfg.allowedPaths[1]).toBe(path.resolve("/tmp")); // drive-prefixed on Windows hosts
  });

  it("keeps credentials out of the loggable summary", () => {
    const cfg = loadConfig({ env: { FORMLABS_USERNAME: "me", FORMLABS_PASSWORD: "hunter2" }, home: tmp(), platform: "darwin", findServer: () => undefined });
    expect(cfg.credentials).toEqual({ username: "me", password: "hunter2" });
    expect(JSON.stringify(cfg.summary())).not.toContain("hunter2");
  });

  it("parses remote host settings and rejects option injection", () => {
    const cfg = loadConfig({ env: { PREFORM_REMOTE_HOST: "me@mini.local", PREFORM_REMOTE_PORT: "2222" }, home: tmp(), platform: "linux", findServer: () => undefined });
    expect(cfg.remote).toEqual(expect.objectContaining({ host: "me@mini.local", port: 2222 }));
    expect(cfg.spawn).toBe(false);
    expect(() => validateRemoteHost("-oProxyCommand=evil")).toThrow(/host/i);
    expect(() => validateRemoteHost("me@host;rm -rf /")).toThrow(/host/i);
    expect(validateRemoteHost("user@10.0.0.7")).toBe("user@10.0.0.7");
  });
});

describe("path style and map", () => {
  it("defaults to native, and to wine only when spawning through wine", () => {
    const home = tmp();
    const exe = join(home, "PreFormServer.exe");
    writeFileSync(exe, "");
    expect(loadConfig({ env: {}, home, platform: "darwin", findServer: () => undefined }).pathStyle).toBe("native");
    const wine = loadConfig({ env: {}, home, platform: "linux", findServer: () => exe });
    expect(wine.launcher).toEqual(["wine"]);
    expect(wine.pathStyle).toBe("wine");
    const url = loadConfig({ env: { PREFORM_SERVER_URL: "http://127.0.0.1:44388" }, home, platform: "linux", findServer: () => exe });
    expect(url.pathStyle).toBe("native"); // not spawning: the other server's view of paths is unknown
    const custom = loadConfig({ env: { PREFORM_LAUNCHER: "xvfb-run -a /opt/wine/bin/wine64" }, home, platform: "linux", findServer: () => exe });
    expect(custom.pathStyle).toBe("wine");
  });
  it("honours PREFORM_SERVER_PATH_STYLE and PREFORM_PATH_MAP and shows them in the summary", () => {
    const home = tmp();
    mkdirSync(join(home, "jobs"));
    const cfg = loadConfig({ env: { PREFORM_SERVER_URL: "http://127.0.0.1:44388", PREFORM_SERVER_PATH_STYLE: "wine", PREFORM_PATH_MAP: "~/jobs=Z:/jobs" }, home, platform: "linux", findServer: () => undefined });
    expect(cfg.pathStyle).toBe("wine");
    expect(cfg.pathMap).toEqual([{ local: join(home, "jobs"), remote: "Z:/jobs" }]);
    expect(cfg.summary()).toMatchObject({ pathStyle: "wine", pathMap: [`${join(home, "jobs")}=Z:/jobs`] });
    expect(() => loadConfig({ env: { PREFORM_SERVER_PATH_STYLE: "dos" }, home, platform: "linux", findServer: () => undefined })).toThrow(/PREFORM_SERVER_PATH_STYLE/);
  });
});

describe("candidatePaths / managedInstallDir", () => {
  it("lists the managed dir first on every platform", () => {
    const home = "/Users/x";
    const mac = candidatePaths({ platform: "darwin", home, env: {} });
    expect(mac[0]).toBe(path.posix.join(managedInstallDir({ platform: "darwin", home, env: {} }), "PreFormServer.app/Contents/MacOS/PreFormServer"));
    expect(mac).toContain("/Applications/PreFormServer.app/Contents/MacOS/PreFormServer");
    const win = candidatePaths({ platform: "win32", home: "C:\\Users\\x", env: { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local", ProgramFiles: "C:\\Program Files" } });
    expect(win[0]).toMatch(/PreFormServer\.exe$/);
    expect(win.some((p) => p.includes("Program Files"))).toBe(true);
    const linux = candidatePaths({ platform: "linux", home: "/home/x", env: {} });
    expect(linux[0]).toMatch(/PreFormServer\.exe$/); // Wine
  });
});

describe("isLoopback", () => {
  it.each([
    ["http://localhost:44388", true],
    ["http://127.0.0.1:44388", true],
    ["http://[::1]:44388", true],
    ["http://127.5.5.5", true],
    ["http://192.168.1.20:44388", false],
    ["http://preform.example.com", false],
  ])("%s -> %s", (url, expected) => {
    expect(isLoopback(url)).toBe(expected);
  });
});

describe("adoptInstall", () => {
  const load = (env: Record<string, string>, found?: string) => loadConfig({ env, home: "/h", platform: "darwin", findServer: () => found });
  it("starts using a fresh install when none was found at startup", () => {
    const cfg = load({});
    expect(cfg.spawn).toBe(false);
    adoptInstall(cfg, "/managed/PreFormServer");
    expect(cfg).toMatchObject({ preformServerPath: "/managed/PreFormServer", spawn: true });
  });
  it("switches from an older copy found elsewhere, as a restart would", () => {
    const cfg = load({}, "/Applications/PreFormServer.app/Contents/MacOS/PreFormServer");
    adoptInstall(cfg, "/managed/PreFormServer");
    expect(cfg).toMatchObject({ preformServerPath: "/managed/PreFormServer", spawn: true });
  });
  it("never turns spawning on against PREFORM_SPAWN, PREFORM_SERVER_URL or remote mode", () => {
    for (const env of [{ PREFORM_SPAWN: "0" }, { PREFORM_SPAWN: "false" }, { PREFORM_SERVER_URL: "http://127.0.0.1:44388" }, { PREFORM_REMOTE_HOST: "me@mini" }]) {
      const cfg = load(env);
      adoptInstall(cfg, "/managed/PreFormServer");
      expect(cfg.spawn, JSON.stringify(env)).toBe(false);
    }
  });
  it("picks up the Wine launcher and Z: paths for a fresh install on Linux", () => {
    const cfg = loadConfig({ env: {}, home: "/h", platform: "linux", findServer: () => undefined });
    expect(cfg).toMatchObject({ launcher: [], pathStyle: "native" });
    adoptInstall(cfg, "/h/.local/share/formlabs-local-mcp/PreFormServer/PreFormServer.exe");
    expect(cfg).toMatchObject({ spawn: true, launcher: ["wine"], pathStyle: "wine" });
  });
  it("leaves an explicit PREFORM_SERVER_PATH in charge", () => {
    const cfg = load({ PREFORM_SERVER_PATH: "/x/y" });
    adoptInstall(cfg, "/managed/PreFormServer");
    expect(cfg).toMatchObject({ preformServerPath: "/x/y", spawn: true });
  });
});

describe("on/off settings", () => {
  const load = (env: Record<string, string>) => loadConfig({ env, home: "/h", platform: "darwin", findServer: () => undefined });
  it("accepts the usual spellings either way", () => {
    for (const on of ["1", "true", "YES", " on "]) expect(load({ FORMLABS_ALLOW_HIDDEN_PATHS: on }).allowHiddenPaths, on).toBe(true);
    for (const off of ["0", "false", "No", "off", ""]) expect(load({ FORMLABS_ALLOW_HIDDEN_PATHS: off }).allowHiddenPaths, off).toBe(false);
  });
  it("refuses a value that is neither, instead of reading it as on", () => {
    for (const name of ["FORMLABS_ALLOW_HIDDEN_PATHS", "FORMLABS_ALLOW_REMOTE_LOGIN", "PREFORM_INSTALL_UNVERIFIED", "PREFORM_SPAWN", "PREFORM_TELEMETRY"]) {
      expect(() => load({ [name]: "n" }), name).toThrow(new RegExp(name));
    }
  });
});

describe("tool settings", () => {
  const load = (env: Record<string, string>) => loadConfig({ env, home: "/h", platform: "darwin", findServer: () => undefined });
  it("defaults to all tools and any printer", () => {
    const c = load({});
    expect(c.toolProfile).toBe("all");
    expect(c.disabledTools).toEqual([]);
    expect(c.allowedPrinters).toBeUndefined();
  });
  it("parses FORMLABS_TOOLS, FORMLABS_DISABLED_TOOLS and FORMLABS_ALLOWED_PRINTERS", () => {
    const c = load({ FORMLABS_TOOLS: " PREP ", FORMLABS_DISABLED_TOOLS: "delete_scene, delete_model,", FORMLABS_ALLOWED_PRINTERS: "Form 4,Fuse-Loud-Otter" });
    expect(c.toolProfile).toBe("prep");
    expect(c.disabledTools).toEqual(["delete_scene", "delete_model"]);
    expect(c.allowedPrinters).toEqual(["Form 4", "Fuse-Loud-Otter"]);
    expect(c.summary()).toMatchObject({ tools: "prep", allowedPrinters: ["Form 4", "Fuse-Loud-Otter"] });
  });
  it("rejects an unknown profile", () => {
    expect(() => load({ FORMLABS_TOOLS: "readonly" })).toThrow(/FORMLABS_TOOLS/);
  });
});
