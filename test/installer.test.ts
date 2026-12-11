import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { chooseRelease, download, installPreformServer, parseDownloadsPage, validateDownloadUrl } from "../src/installer.js";
import { fakePreform, makeConfig, makeZip, tmp } from "./helpers.js";

const fixture = readFileSync(new URL("./fixtures/downloads.html", import.meta.url), "utf8");

describe("parseDownloadsPage", () => {
  it("reads the Local API 1.0 rows, whose version is the link text of the shared API reference", () => {
    const releases = parseDownloadsPage(readFileSync(new URL("./fixtures/downloads-v1.html", import.meta.url), "utf8"));
    expect(releases.map((r) => r.version)).toEqual(["3.65.1", "3.65.0", "3.64.2", "3.64.1", "3.64.0", "3.63.1"]);
    const [latest, withWheel, , unlabelled, first, last09] = releases;
    expect(latest).toMatchObject({ version: "3.65.1", apiVersion: "1.0.4", date: "November 20, 2026" });
    expect(Object.keys(latest!.urls).sort()).toEqual(["mac", "mac-arm64", "win"]);
    expect(withWheel!.apiVersion).toBe("1.0.3");
    expect(Object.keys(withWheel!.urls).sort()).toEqual(["mac", "mac-arm64", "win"]); // the Python wheel link is not a server build
    expect(unlabelled!.apiVersion).toBeUndefined(); // a row with only download links
    expect(first).toMatchObject({ apiVersion: "1.0.0", date: "October 14, 2026" });
    expect(last09).toMatchObject({ apiVersion: "0.9.31", date: "September 25, 2026" });
  });
  it("extracts releases with version, date, api version and per-platform urls", () => {
    const releases = parseDownloadsPage(fixture);
    expect(releases.length).toBeGreaterThanOrEqual(5);
    const latest = releases[0]!;
    expect(latest.version).toBe("3.63.0");
    expect(latest.apiVersion).toBe("0.9.30");
    expect(latest.date).toBe("September 16, 2026");
    expect(latest.urls.mac).toMatch(/^https:\/\/downloads\.formlabs\.com\/PreFormServer\/Release\/3\.63\.0\/PreForm_Server_mac_3\.63\.0_.*\.zip$/);
    expect(latest.urls["mac-arm64"]).toMatch(/^https:\/\/downloads\.formlabs\.com\/PreFormServer\/Release\/3\.63\.0\/PreForm_Server_mac-arm64_3\.63\.0_.*\.zip$/);
    expect(latest.urls.win).toMatch(/PreForm_Server_win_3\.63\.0/);
    // Releases before 3.63.0 only shipped an Intel macOS build.
    const previous = releases[1]!;
    expect(previous.version).toBe("3.62.1");
    expect(previous.urls.mac).toMatch(/PreForm_Server_mac_3\.62\.1/);
    expect(previous.urls["mac-arm64"]).toBeUndefined();
  });
  it("sorts by version, not page order", () => {
    const shuffled = fixture.replace(/<tbody>/, "<tbody>" + fixture.match(/<tr>(?:(?!<tr>).)*3\.41\.0(?:(?!<\/tr>).)*<\/tr>/s)![0]);
    expect(parseDownloadsPage(shuffled)[0]!.version).toBe("3.63.0");
  });
  it("ignores links that are not on downloads.formlabs.com", () => {
    const evil = fixture.replace("https://downloads.formlabs.com/PreFormServer/Release/3.63.0/PreForm_Server_mac_3.63.0_release_releaser_651_156560.zip",
      "https://evil.example.com/PreFormServer/Release/9.9.9/PreForm_Server_mac_9.9.9_x.zip");
    const r = parseDownloadsPage(evil);
    expect(r.some((x) => x.version === "9.9.9")).toBe(false);
    expect(r[0]!.urls.mac).toBeUndefined();
  });
});

describe("parseDownloadsPage, API version labels", () => {
  const row = (label: string) => `<tr><td><a href="https://developer.formlabs.com/api-reference/">${label}</a></td><td>3.66.0</td><td>December 10, 2026</td>
    <td><a href="https://downloads.formlabs.com/PreFormServer/Release/3.66.0/PreForm_Server_win_3.66.0_release_releaser_1_2.zip">Windows</a></td></tr>`;
  it("reads plain and pre-release versions from the documentation link", () => {
    expect(parseDownloadsPage(row("1.0.5 Documentation"))[0]).toMatchObject({ version: "3.66.0", apiVersion: "1.0.5", date: "December 10, 2026" });
    expect(parseDownloadsPage(row("1.0.0-alpha.2 documentation"))[0]!.apiVersion).toBe("1.0.0-alpha.2");
  });
});

describe("validateDownloadUrl", () => {
  it.each([
    "http://downloads.formlabs.com/PreFormServer/Release/3.62.1/PreForm_Server_mac_3.62.1_a.zip",
    "https://downloads.formlabs.com.evil.com/PreFormServer/Release/3.62.1/PreForm_Server_mac_3.62.1_a.zip",
    "https://downloads.formlabs.com/other/PreForm_Server_mac_3.62.1_a.zip",
    "https://downloads.formlabs.com/PreFormServer/Release/3.62.1/PreForm_Server_mac_3.62.1_a.exe",
    "https://downloads.formlabs.com/PreFormServer/Release/3.62.1/../../x.zip",
  ])("rejects %s", (u) => {
    expect(() => validateDownloadUrl(u)).toThrow();
  });
  it("accepts the real layout", () => {
    expect(validateDownloadUrl("https://downloads.formlabs.com/PreFormServer/Release/3.62.1/PreForm_Server_mac_3.62.1_release_releaser_648_152762.zip")).toBeTruthy();
  });
});

describe("chooseRelease", () => {
  it("picks the platform url and refuses unsupported platforms", () => {
    const releases = parseDownloadsPage(fixture);
    expect(chooseRelease(releases, "darwin", "arm64").url).toContain("_mac-arm64_3.63.0_");
    expect(chooseRelease(releases, "darwin", "x64").url).toContain("_mac_3.63.0_");
    expect(chooseRelease(releases, "win32").url).toContain("_win_3.63.0_");
    expect(chooseRelease(releases, "linux").url).toContain("_win_3.63.0_"); // Wine
    expect(() => chooseRelease([], "darwin")).toThrow(/no PreFormServer/i);
  });
  it("falls back to the Intel macOS build when a release has no Apple Silicon build", () => {
    const releases = parseDownloadsPage(fixture).filter((r) => r.version !== "3.63.0");
    const chosen = chooseRelease(releases, "darwin", "arm64");
    expect(chosen.release.version).toBe("3.62.1");
    expect(chosen.kind).toBe("mac");
    expect(chosen.url).toContain("_mac_3.62.1_");
  });
  it("prefers the Apple Silicon build over an older Intel-only release", () => {
    const releases = parseDownloadsPage(fixture);
    expect(chooseRelease(releases, "darwin", "arm64").kind).toBe("mac-arm64");
  });
});

describe("installPreformServer", () => {
  it("downloads, scans, extracts, verifies and installs into the managed dir", async () => {
    const zip = makeZip([
      { name: "PreFormServer/PreFormServer.app/Contents/Info.plist", data: '<plist><dict><key>CFBundleShortVersionString</key><string>3.63.0</string></dict></plist>' },
      { name: "PreFormServer/PreFormServer.app/Contents/MacOS/PreFormServer", data: "#!/bin/sh\necho READY FOR INPUT\n" },
    ]);
    const f = await fakePreform({
      "GET /page": (_r, _b, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(fixture); },
      "GET /PreFormServer/Release/3.63.0/PreForm_Server_mac_3.63.0_release_releaser_651_156560.zip": (_r, _b, res) => { res.writeHead(200, { "content-type": "application/zip", "content-length": String(zip.length) }); res.end(zip); },
    });
    try {
      const home = tmp();
      const cfg = makeConfig({ home, platform: "darwin" });
      const verified: string[] = [];
      const replaced: boolean[] = [];
      const result = await installPreformServer(cfg, {
        beforeReplace: async () => { replaced.push(existsSync(join(home, "Library", "Application Support", "formlabs-local-mcp", "PreFormServer.app"))); },
        downloadsPageUrl: `${f.url}/page`,
        arch: "x64",
        // Test hook: rewrite the validated formlabs URL to the fake server while keeping validation on the original.
        rewriteUrl: (u) => u.replace("https://downloads.formlabs.com", f.url),
        verify: async (appPath) => { verified.push(appPath); },
        extract: "node",
        log: () => {},
      });
      expect(result.version).toBe("3.63.0");
      expect(result.apiVersion).toBe("0.9.30");
      expect(existsSync(result.executable)).toBe(true);
      expect(verified).toHaveLength(1);
      expect(replaced).toEqual([false]); // called once, while the previous install was still untouched
      expect(result.executable.startsWith(home)).toBe(true);
      const meta = JSON.parse(readFileSync(join(result.installDir, "install.json"), "utf8"));
      expect(meta.version).toBe("3.63.0");
      expect(meta.sourceUrl).toContain("downloads.formlabs.com");
    } finally {
      f.server.close();
    }
  });

  it("refuses to install when verification fails and leaves nothing behind", async () => {
    const zip = makeZip([{ name: "PreFormServer/PreFormServer.app/Contents/MacOS/PreFormServer", data: "x" }]);
    const f = await fakePreform({
      "GET /page": (_r, _b, res) => { res.writeHead(200); res.end(fixture); },
      "GET /PreFormServer/Release/3.63.0/PreForm_Server_mac_3.63.0_release_releaser_651_156560.zip": (_r, _b, res) => { res.writeHead(200, { "content-length": String(zip.length) }); res.end(zip); },
    });
    try {
      const home = tmp();
      const cfg = makeConfig({ home, platform: "darwin" });
      await expect(installPreformServer(cfg, {
        downloadsPageUrl: `${f.url}/page`,
        arch: "x64",
        rewriteUrl: (u) => u.replace("https://downloads.formlabs.com", f.url),
        verify: async () => { throw new Error("signature mismatch: TeamIdentifier=EVIL"); },
        extract: "node",
        log: () => {},
      })).rejects.toThrow(/signature/);
      expect(existsSync(join(home, "Library", "Application Support", "formlabs-local-mcp", "PreFormServer.app"))).toBe(false);
    } finally {
      f.server.close();
    }
  });

  it("refuses downloads larger than the cap", async () => {
    const f = await fakePreform({
      "GET /page": (_r, _b, res) => { res.writeHead(200); res.end(fixture); },
      "GET /PreFormServer/Release/3.63.0/PreForm_Server_mac_3.63.0_release_releaser_651_156560.zip": (_r, _b, res) => { res.writeHead(200, { "content-length": "999999999999" }); res.end("x"); },
    });
    try {
      const cfg = makeConfig({ home: tmp(), platform: "darwin" });
      await expect(installPreformServer(cfg, {
        downloadsPageUrl: `${f.url}/page`,
        arch: "x64",
        rewriteUrl: (u) => u.replace("https://downloads.formlabs.com", f.url),
        verify: async () => {},
        extract: "node",
        log: () => {},
      })).rejects.toThrow(/too large/i);
    } finally {
      f.server.close();
    }
  });

  it("replaces an existing install and leaves no copy of the old one behind", async () => {
    const zip = makeZip([{ name: "PreFormServer/PreFormServer.app/Contents/MacOS/PreFormServer", data: "new" }]);
    const f = await fakePreform({
      "GET /page": (_r, _b, res) => { res.writeHead(200); res.end(fixture); },
      "GET /PreFormServer/Release/3.63.0/PreForm_Server_mac_3.63.0_release_releaser_651_156560.zip": (_r, _b, res) => { res.writeHead(200, { "content-length": String(zip.length) }); res.end(zip); },
    });
    try {
      const home = tmp();
      const dir = join(home, "Library", "Application Support", "formlabs-local-mcp");
      mkdirSync(join(dir, "PreFormServer.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(dir, "PreFormServer.app", "Contents", "MacOS", "PreFormServer"), "old");
      writeFileSync(join(dir, "PreFormServer.app", "Contents", "leftover.txt"), "old");
      writeFileSync(join(dir, "install.json"), JSON.stringify({ version: "3.62.0" }));
      const r = await installPreformServer(makeConfig({ home, platform: "darwin" }), { downloadsPageUrl: `${f.url}/page`, arch: "x64", rewriteUrl: (u) => u.replace("https://downloads.formlabs.com", f.url), verify: async () => {}, extract: "node", log: () => {} });
      expect(r.status).toBe("installed");
      expect(readFileSync(r.executable, "utf8")).toBe("new");
      expect(existsSync(join(dir, "PreFormServer.app", "Contents", "leftover.txt"))).toBe(false);
      expect(readdirSync(dir).sort()).toEqual(["PreFormServer.app", "install.json"]);
    } finally {
      f.server.close();
    }
  });

  it("skips the download when the installed version is already the latest", async () => {
    const home = tmp();
    const cfg = makeConfig({ home, platform: "darwin" });
    const dir = join(home, "Library", "Application Support", "formlabs-local-mcp");
    mkdirSync(join(dir, "PreFormServer.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(dir, "PreFormServer.app", "Contents", "MacOS", "PreFormServer"), "");
    writeFileSync(join(dir, "install.json"), JSON.stringify({ version: "3.63.0" }));
    const f = await fakePreform({ "GET /page": (_r, _b, res) => { res.writeHead(200); res.end(fixture); } });
    try {
      let stopped = false;
      const r = await installPreformServer(cfg, { downloadsPageUrl: `${f.url}/page`, verify: async () => {}, extract: "node", log: () => {}, beforeReplace: async () => { stopped = true; } });
      expect(r.status).toBe("up_to_date");
      expect(stopped).toBe(false); // nothing is replaced, so a running server is left alone
      expect(f.calls.some((c) => c.path.endsWith(".zip"))).toBe(false);
    } finally {
      f.server.close();
    }
  });
});

describe("download", () => {
  it("fails cleanly when the file cannot be written", async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 1);
    const f = await fakePreform({
      "GET /small.zip": (_r, _b, res) => { res.writeHead(200, { "content-length": "3" }); res.end("abc"); },
      "GET /big.zip": (_r, _b, res) => { res.writeHead(200, { "content-length": String(big.length) }); res.end(big); },
    });
    try {
      const missing = join(tmp(), "no-such-dir", "PreFormServer.zip");
      await expect(download(`${f.url}/small.zip`, missing, () => {})).rejects.toThrow(/ENOENT/);
      await expect(download(`${f.url}/big.zip`, missing, () => {})).rejects.toThrow(/ENOENT/);
      const ok = join(tmp(), "PreFormServer.zip");
      await download(`${f.url}/big.zip`, ok, () => {});
      expect(readFileSync(ok).equals(big)).toBe(true);
    } finally {
      f.server.close();
    }
  });
});
