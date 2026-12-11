/**
 * Download, verify and install PreFormServer from Formlabs.
 *
 * Trust boundary: the download page is fetched over HTTPS from formlabs.com,
 * and only links on downloads.formlabs.com with Formlabs' release layout are
 * accepted. The archive is scanned for path traversal before extraction, and
 * the extracted app is verified against Formlabs' code-signing identity before
 * anything is moved into place. A failed check leaves the previous install
 * untouched.
 */

import { execFile } from "node:child_process";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";
import { promisify } from "node:util";
import { DOWNLOAD_PAGE, TOOL_CWD, managedExecutable, managedInstallDir, type Config, type Platform } from "./config.js";
import { checkZipEntries, extractZipNode, listZipEntries } from "./zip.js";

const exec = promisify(execFile);
const run = (file: string, args: string[]) => exec(file, args, TOOL_CWD);
/** A path as a PowerShell single-quoted literal. */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export const FORMLABS_TEAM_ID = "KVPE3R79SR"; // Developer ID Application: Formlabs Inc.
export const FORMLABS_BUNDLE_ID = "com.formlabs.PreFormServer";
/**
 * Leaf subject on Formlabs' Windows Authenticode signature (Microsoft Trusted
 * Signing). PowerShell and newer osslsigncode print "CN=..., O=..."; older
 * osslsigncode prints OpenSSL's legacy "/C=US/.../O=.../CN=..." form. Both the
 * CN and the O must name Formlabs Inc., each as a whole field of the subject.
 */
export function isFormlabsSubject(subject: string): boolean {
  const fields = subjectFields(subject);
  return fields.includes("CN=Formlabs Inc.") && fields.includes("O=Formlabs Inc.");
}

/**
 * The "KEY=value" fields of a printed subject. The form decides the separator, and commas inside a
 * value (escaped with a backslash, or inside double quotes) do not split it, so text within another
 * field's value, as in "OU=x/CN=Formlabs Inc./y" or "OU=a\,CN=Formlabs Inc.", is not a field of its own.
 */
function subjectFields(subject: string): string[] {
  const s = subject.trim();
  if (s.startsWith("/")) return s.slice(1).split("/"); // the legacy form escapes nothing
  const fields: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") current += c + (s[++i] ?? "");
    else if (c === "," && !quoted) {
      fields.push(current);
      current = "";
    } else {
      if (c === '"') quoted = !quoted;
      current += c;
    }
  }
  return [...fields, current].map((f) => f.trim());
}

/**
 * True when every signature osslsigncode reports was made by Formlabs Inc.
 *
 * Only the certificate printed right under "Signer's certificate:" is the one
 * that signed. osslsigncode up to 2.7 also lists every certificate embedded in
 * the signature ("Number of certificates:"), and that list is not covered by
 * the signature, so a "Subject:" line found anywhere else proves nothing.
 */
export function outputHasFormlabsSubject(output: string): boolean {
  const lines = output.split("\n");
  const signers: string[] = [];
  lines.forEach((line, i) => {
    if (!/^Signer's certificate:\s*$/.test(line)) return;
    const subject = lines.slice(i + 1, i + 4).find((l) => /^\s*Subject\s*:/.test(l));
    signers.push(subject?.replace(/^\s*Subject\s*:\s*/, "") ?? "");
  });
  return signers.length > 0 && signers.every(isFormlabsSubject);
}
/** Microsoft Identity Verification Root CA 2020: the only root accepted for the Linux check. */
export const MS_ROOT_PEM = fileURLToPath(new URL("../certs/microsoft-identity-verification-root-2020.pem", import.meta.url));
export const MS_ROOT_FINGERPRINT = "53:67:F2:0C:7A:DE:0E:2B:CA:79:09:15:05:6D:08:6B:72:0C:33:C1:FA:2A:26:61:AC:F7:87:E3:29:2E:12:70";
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;

/** Build flavours Formlabs publishes. `mac-arm64` appeared with PreFormServer 3.63.0; older releases only have the Intel `mac` build. */
export type ReleaseKind = "mac" | "mac-arm64" | "win";

export interface Release {
  version: string;
  apiVersion?: string;
  date?: string;
  urls: Partial<Record<ReleaseKind, string>>;
}

export interface InstallResult {
  status: "installed" | "up_to_date";
  version: string;
  apiVersion?: string | undefined;
  executable: string;
  installDir: string;
  sourceUrl?: string | undefined;
}

export interface InstallOptions {
  downloadsPageUrl?: string;
  force?: boolean;
  /** Test hook: where to actually fetch from, after the real URL has been validated. */
  rewriteUrl?: (url: string) => string;
  /** Signature verification; defaults to the platform verifier. */
  verify?: (bundlePath: string, cfg: Config) => Promise<void>;
  extract?: "system" | "node";
  log?: (line: string) => void;
  progress?: (fraction: number, message: string) => Promise<void>;
  /** CPU architecture used to pick the macOS build; defaults to the running process's. */
  arch?: string;
  /** Runs after the download is verified, right before an existing install is replaced: stop a PreFormServer running from it here. */
  beforeReplace?: () => Promise<void>;
}

const RELEASE_PATH = /^\/PreFormServer\/Release\/(\d+\.\d+\.\d+)\/PreForm_Server_(mac-arm64|mac|win)_[A-Za-z0-9._-]+\.zip$/;

export function validateDownloadUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error(`Refusing non-HTTPS download URL ${raw}`);
  if (url.hostname !== "downloads.formlabs.com") throw new Error(`Refusing download from ${url.hostname}; only downloads.formlabs.com is trusted`);
  if (url.pathname.split("/").includes("..") || !RELEASE_PATH.test(url.pathname)) {
    throw new Error(`Download URL does not match Formlabs' PreFormServer release layout: ${raw}`);
  }
  return url;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Parse the Formlabs downloads page. Rows carry the API version, date and both platform links. */
export function parseDownloadsPage(html: string): Release[] {
  const byVersion = new Map<string, Release>();
  const rows = html.match(/<tr>[\s\S]*?<\/tr>/g) ?? [];
  for (const row of rows) {
    const links = [...row.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? "");
    let release: Release | undefined;
    for (const link of links) {
      let url: URL;
      try {
        url = validateDownloadUrl(link);
      } catch {
        continue;
      }
      const m = RELEASE_PATH.exec(url.pathname)!;
      const version = m[1]!;
      const kind = m[2] as ReleaseKind;
      release = byVersion.get(version) ?? { version, urls: {} };
      release.urls[kind] = url.toString();
      byVersion.set(version, release);
    }
    if (!release) continue;
    // 0.9.x rows link a versioned doc page; from 1.0.0 the version is the link text, with a pre-release tag since 3.66.0 ("1.0.0-alpha.2 documentation").
    const api = /formlabs-local-api-v(\d+\.\d+\.\d+)\.html/.exec(row) ?? />\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?) [Dd]ocumentation\s*</.exec(row);
    if (api?.[1] && !release.apiVersion) release.apiVersion = api[1];
    const date = />\s*([A-Z][a-z]+ \d{1,2}, \d{4})\s*</.exec(row);
    if (date?.[1] && !release.date) release.date = date[1];
  }
  return [...byVersion.values()].sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Pick the newest release that has a build for this machine. On macOS the Apple Silicon build is
 * preferred on arm64 and the Intel build otherwise; each falls back to the other (Rosetta runs the
 * Intel build, and releases before 3.63.0 only shipped Intel). Linux runs the Windows build under Wine.
 */
export function chooseRelease(releases: Release[], platform: Platform, arch: string = process.arch): { release: Release; url: string; kind: ReleaseKind } {
  const kinds: ReleaseKind[] = platform === "darwin" ? (arch === "arm64" ? ["mac-arm64", "mac"] : ["mac", "mac-arm64"]) : ["win"];
  for (const release of releases) {
    for (const kind of kinds) {
      const url = release.urls[kind];
      if (url) return { release, url, kind };
    }
  }
  throw new Error(`No PreFormServer release found for ${platform} on the Formlabs downloads page`);
}

export async function fetchReleases(pageUrl: string = DOWNLOAD_PAGE): Promise<Release[]> {
  const resp = await fetch(pageUrl, { headers: { "user-agent": "formlabs-local-mcp" }, signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`Could not read ${pageUrl}: HTTP ${resp.status}`);
  const releases = parseDownloadsPage(await resp.text());
  if (releases.length === 0) throw new Error(`No PreFormServer downloads found on ${pageUrl}; the page layout may have changed`);
  return releases;
}

export interface InstallMeta {
  version: string;
  apiVersion?: string;
  sourceUrl?: string;
  installedAt?: string;
  platform?: string;
}

export function readInstallMeta(installDir: string): InstallMeta | undefined {
  try {
    return JSON.parse(readFileSync(path.join(installDir, "install.json"), "utf8")) as InstallMeta;
  } catch {
    return undefined;
  }
}

export async function download(url: string, dest: string, log: (l: string) => void, progress?: InstallOptions["progress"]): Promise<void> {
  const resp = await fetch(url, { redirect: "follow", headers: { "user-agent": "formlabs-local-mcp" }, signal: AbortSignal.timeout(30 * 60_000) });
  if (!resp.ok || !resp.body) throw new Error(`Download failed: HTTP ${resp.status} for ${url}`);
  const asked = new URL(url);
  const got = new URL(resp.url || url);
  if (got.hostname !== asked.hostname || got.protocol !== asked.protocol) throw new Error(`Download redirected off ${asked.protocol}//${asked.hostname}; refusing`);
  const declared = Number(resp.headers.get("content-length") ?? 0);
  if (declared > MAX_DOWNLOAD_BYTES) throw new Error(`Download too large (${declared} bytes)`);
  const out = createWriteStream(dest);
  // Settles when the file is on disk, or as soon as the stream fails (disk full, folder gone).
  const written = finished(out);
  written.catch(() => {}); // awaited below; a failure before then must not count as unhandled
  let received = 0;
  let lastPct = -1;
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_DOWNLOAD_BYTES) throw new Error(`Download too large (> ${MAX_DOWNLOAD_BYTES} bytes)`);
      if (!out.write(value)) await Promise.race([once(out, "drain"), written]);
      if (declared > 0) {
        const pct = Math.floor((received / declared) * 10) * 10;
        if (pct !== lastPct) {
          lastPct = pct;
          log(`downloading PreFormServer: ${pct}%`);
          await progress?.(0.1 + (received / declared) * 0.6, `downloading ${pct}%`);
        }
      }
    }
  } catch (err) {
    out.destroy();
    void reader.cancel().catch(() => {});
    throw err;
  }
  out.end();
  await written;
  if (declared > 0 && received !== declared) throw new Error(`Download truncated: got ${received} of ${declared} bytes`);
}

/** Extract with the platform's own tool. False when none of them worked, so the caller can fall back to extractZipNode. */
async function extractSystem(zipPath: string, dest: string, platform: Platform): Promise<boolean> {
  const attempts: [string, string[]][] =
    platform === "darwin"
      ? [["ditto", ["-x", "-k", zipPath, dest]]] // Apple's own tool: keeps symlinks, xattrs, signatures intact
      : platform === "win32"
        ? [["tar", ["-xf", zipPath, "-C", dest]]] // bsdtar ships with Windows 10+
        : [
            ["bsdtar", ["-xf", zipPath, "-C", dest]],
            ["unzip", ["-q", zipPath, "-d", dest]],
          ];
  for (const [tool, args] of attempts) {
    try {
      await run(tool, args);
      return true;
    } catch {
      /* try the next one */
    }
  }
  return false;
}

function findBundle(root: string, platform: Platform, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  for (const name of readdirSync(root)) {
    const full = path.join(root, name);
    const st = statSync(full);
    if (platform === "darwin" && name === "PreFormServer.app" && st.isDirectory()) return full;
    if (platform !== "darwin" && name.toLowerCase() === "preformserver.exe" && st.isFile()) return path.dirname(full);
    if (st.isDirectory()) {
      const inner = findBundle(full, platform, depth + 1);
      if (inner) return inner;
    }
  }
  return undefined;
}

export async function verifyMac(appPath: string): Promise<void> {
  await run("codesign", ["--verify", "--deep", "--strict", appPath]).catch((e: Error) => {
    throw new Error(`Code signature check failed for ${appPath}: ${e.message}`);
  });
  const { stderr, stdout } = await run("codesign", ["-dv", "--verbose=2", appPath]);
  const info = `${stdout}\n${stderr}`;
  const team = /TeamIdentifier=(\S+)/.exec(info)?.[1];
  const ident = /^Identifier=(\S+)/m.exec(info)?.[1];
  if (team !== FORMLABS_TEAM_ID) throw new Error(`Refusing to install: signed by team ${team ?? "unknown"}, expected Formlabs (${FORMLABS_TEAM_ID})`);
  if (ident !== FORMLABS_BUNDLE_ID) throw new Error(`Refusing to install: bundle identifier ${ident ?? "unknown"}, expected ${FORMLABS_BUNDLE_ID}`);
  await run("spctl", ["--assess", "--type", "exec", appPath]).catch((e: Error) => {
    throw new Error(`Gatekeeper rejected ${appPath} (not notarized?): ${e.message}`);
  });
}

export async function verifyWindows(exeDir: string): Promise<void> {
  const exe = path.join(exeDir, "PreFormServer.exe");
  const script =
    "Import-Module Microsoft.PowerShell.Security -ErrorAction Stop; " +
    `$s = Get-AuthenticodeSignature -LiteralPath ${psQuote(exe)}; ` +
    "if (-not $s) { throw 'Get-AuthenticodeSignature returned nothing' }; " +
    "[pscustomobject]@{ Status = [string]$s.Status; Subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress";
  let stdout = "";
  const errors: string[] = [];
  // PowerShell 7 (pwsh) first; Windows PowerShell 5.1 second. Both ship the Security module.
  for (const shell of ["pwsh", "powershell"]) {
    try {
      ({ stdout } = await run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]));
      break;
    } catch (err) {
      errors.push(`${shell}: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  if (!stdout) throw new Error(`Could not run the Authenticode check (${errors.join("; ")})`);
  const sig = JSON.parse(stdout.trim()) as { Status: string; Subject: string | null };
  if (sig.Status !== "Valid") throw new Error(`Authenticode signature on PreFormServer.exe is ${sig.Status}, expected Valid`);
  if (!isFormlabsSubject(sig.Subject ?? "")) throw new Error(`Refusing to install: PreFormServer.exe signed by ${sig.Subject ?? "unknown"}, expected Formlabs Inc.`);
}

/** Make sure the bundled root is the one we pinned, so a swapped PEM cannot widen trust. */
export function checkPinnedRoot(pemPath: string = MS_ROOT_PEM): string {
  const cert = new X509Certificate(readFileSync(pemPath));
  if (cert.fingerprint256 !== MS_ROOT_FINGERPRINT) throw new Error(`Bundled trust anchor ${pemPath} does not match the pinned fingerprint`);
  return pemPath;
}

export interface OsslsigncodeRunner {
  (args: string[]): Promise<{ stdout: string; stderr: string }>;
}

const defaultOsslsigncode: OsslsigncodeRunner = async (args) => {
  try {
    return await run("osslsigncode", args);
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string; code?: string };
    if (e.code === "ENOENT") throw new Error("osslsigncode is not installed");
    return { stdout: e.stdout ?? "", stderr: `${e.stderr ?? ""}\n${e.message}` };
  }
};

/**
 * Linux: Authenticode via osslsigncode. Formlabs signs with Microsoft Trusted
 * Signing, whose leaf certificates live three days, so the check must honour
 * the countersignature timestamp; both chains are anchored on the pinned
 * Microsoft root, not the system CA bundle.
 */
export async function verifyLinux(exeDir: string, cfg: Config, osslsigncode: OsslsigncodeRunner = defaultOsslsigncode): Promise<void> {
  const exe = path.join(exeDir, "PreFormServer.exe");
  const root = checkPinnedRoot();
  let output: string;
  try {
    const r = await osslsigncode(["verify", "-in", exe, "-CAfile", root, "-TSA-CAfile", root]);
    output = `${r.stdout}\n${r.stderr}`;
  } catch (err) {
    // The check could not be made at all. That, and nothing else, is what PREFORM_INSTALL_UNVERIFIED accepts.
    if (cfg.installUnverified) return;
    throw new Error(
      `Cannot verify PreFormServer.exe on Linux (${(err as Error).message}). Install osslsigncode (apt/dnf/brew), or set PREFORM_INSTALL_UNVERIFIED=1 to accept the download on the strength of HTTPS to downloads.formlabs.com alone.`,
    );
  }
  // Older osslsigncode releases (Ubuntu ships 2.7) do not print the trailing "Succeeded" line.
  const ok =
    /^Signature verification: ok$/m.test(output) &&
    !/^Signature verification: failed$/m.test(output) &&
    !/^Timestamp Server Signature verification: failed$/m.test(output) &&
    outputHasFormlabsSubject(output);
  if (ok) return;
  const detail = output.trim().split("\n").filter((l) => /verification|Error|error|Failed|fingerprint/.test(l)).slice(-4).join(" | ");
  throw new Error(`Refusing to install: PreFormServer.exe failed the Authenticode check, or is not signed by Formlabs Inc. (osslsigncode: ${detail || "no output"}).`);
}

function defaultVerify(bundle: string, cfg: Config): Promise<void> {
  if (cfg.platform === "darwin") return verifyMac(bundle);
  if (cfg.platform === "win32") return verifyWindows(bundle);
  return verifyLinux(bundle, cfg);
}

export async function installPreformServer(cfg: Config, opts: InstallOptions = {}): Promise<InstallResult> {
  const log = opts.log ?? ((l) => console.error(`[install] ${l}`));
  const progress = opts.progress ?? (async () => {});
  const installDir = managedInstallDir(cfg);
  const executable = managedExecutable(cfg);

  await progress(0.02, "checking Formlabs downloads");
  const releases = await fetchReleases(opts.downloadsPageUrl);
  const { release, url } = chooseRelease(releases, cfg.platform, opts.arch);
  const current = readInstallMeta(installDir);
  if (!opts.force && current?.version === release.version && existsSync(executable)) {
    log(`PreFormServer ${release.version} is already installed`);
    return { status: "up_to_date", version: release.version, apiVersion: release.apiVersion, executable, installDir, sourceUrl: current.sourceUrl };
  }

  validateDownloadUrl(url);
  const fetchUrl = opts.rewriteUrl ? opts.rewriteUrl(url) : url;
  const staging = path.join(installDir, `.staging-${process.pid}-${Date.now()}`);
  mkdirSync(staging, { recursive: true }); // creates installDir too
  try {
    const zipPath = path.join(staging, "PreFormServer.zip");
    log(`downloading PreFormServer ${release.version} from ${url}`);
    await download(fetchUrl, zipPath, log, progress);

    await progress(0.75, "checking archive");
    const entries = await listZipEntries(zipPath);
    checkZipEntries(entries);

    await progress(0.8, "extracting");
    const extractDir = path.join(staging, "extract");
    mkdirSync(extractDir);
    if (opts.extract === "node" || !(await extractSystem(zipPath, extractDir, cfg.platform))) extractZipNode(zipPath, extractDir, entries);

    const bundle = findBundle(extractDir, cfg.platform);
    if (!bundle) throw new Error("Archive did not contain PreFormServer");

    await progress(0.9, "verifying signature");
    await (opts.verify ?? defaultVerify)(bundle, cfg);

    const finalBundle = cfg.platform === "darwin" ? path.join(installDir, "PreFormServer.app") : path.join(installDir, "PreFormServer");
    await opts.beforeReplace?.();
    // The old install is moved aside, not deleted first: if a file in it is still in use (Windows), the move fails and nothing is lost.
    const previous = `${finalBundle}.previous`;
    rmSync(previous, { recursive: true, force: true });
    const hadPrevious = existsSync(finalBundle);
    if (hadPrevious) renameSync(finalBundle, previous);
    try {
      renameSync(bundle, finalBundle);
    } catch (err) {
      if (hadPrevious) renameSync(previous, finalBundle);
      throw err;
    }
    rmSync(previous, { recursive: true, force: true });
    const meta: InstallMeta = { version: release.version, sourceUrl: url, installedAt: new Date().toISOString(), platform: cfg.platform };
    if (release.apiVersion) meta.apiVersion = release.apiVersion;
    writeFileSync(path.join(installDir, "install.json"), JSON.stringify(meta, null, 2));
    log(`installed PreFormServer ${release.version} to ${finalBundle}`);
    await progress(1, "installed");
    return { status: "installed", version: release.version, apiVersion: release.apiVersion, executable, installDir, sourceUrl: url };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Best-effort version of an installed PreFormServer (managed metadata, then the app bundle). */
export async function installedVersion(executable: string | undefined, cfg: Config): Promise<string | undefined> {
  if (!executable || !existsSync(executable)) return undefined;
  if (executable === managedExecutable(cfg)) {
    const meta = readInstallMeta(managedInstallDir(cfg));
    if (meta?.version) return meta.version;
  }
  if (cfg.platform !== "darwin" && cfg.platform !== "win32") return undefined;
  try {
    const { stdout } =
      cfg.platform === "darwin"
        ? await run("plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", path.join(path.dirname(path.dirname(executable)), "Info.plist")])
        : await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item -LiteralPath ${psQuote(executable)}).VersionInfo.ProductVersion`]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}
