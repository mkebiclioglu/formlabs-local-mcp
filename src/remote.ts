/**
 * Remote PreFormServer over ssh.
 *
 * One ssh session does two jobs: it forwards a loopback port to PreFormServer
 * on the remote machine, and (by default) it runs PreFormServer as the remote
 * command, so the server dies with the session. Files are copied with scp into
 * a per-session staging directory under the remote user's home.
 *
 * Security notes:
 * - BatchMode: keys only, never an interactive password prompt.
 * - The host string is validated so it can never be read as an ssh option, and
 *   it is always placed after `--`.
 * - The forward binds 127.0.0.1 only; nothing else on this machine's network
 *   can reach the tunnel.
 * - Staged file names are sanitized to [A-Za-z0-9._-].
 */

import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { type Backend, isRunning, namesInServerDir, waitUntilReachable } from "./backend.js";
import { DEFAULT_PORT, TOOL_CWD, validateRemoteHost, type Config, type RemoteConfig } from "./config.js";
import { READY_TOKEN } from "./preform.js";

const run = promisify(execFile);

const REMOTE_CANDIDATES = [
  '"$HOME/Library/Application Support/formlabs-local-mcp/PreFormServer.app/Contents/MacOS/PreFormServer"',
  "/Applications/PreFormServer.app/Contents/MacOS/PreFormServer",
  "/Applications/PreFormServer/PreFormServer.app/Contents/MacOS/PreFormServer",
  '"$HOME/Applications/PreFormServer.app/Contents/MacOS/PreFormServer"',
];

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface TunnelSpec {
  localPort: number;
  remotePort: number;
  /** Remote command: argv (quoted for you) or a raw shell snippet. Omit for tunnel-only (-N). */
  command?: string[] | string;
}

export function sshArgs(remote: Pick<RemoteConfig, "host" | "port">, spec: TunnelSpec): string[] {
  const host = validateRemoteHost(remote.host);
  const args = [
    `-p${remote.port}`,
    "-oBatchMode=yes",
    "-oExitOnForwardFailure=yes",
    "-oServerAliveInterval=15",
    "-oServerAliveCountMax=3",
    "-L",
    `127.0.0.1:${spec.localPort}:127.0.0.1:${spec.remotePort}`,
  ];
  if (!spec.command) args.push("-N");
  args.push("--", host);
  if (spec.command) args.push(Array.isArray(spec.command) ? spec.command.map(shellQuote).join(" ") : spec.command);
  return args;
}

/** Shell snippet that starts PreFormServer from the first well-known path that exists. */
export function remoteStartSnippet(remotePort: number, serverPath?: string, telemetry = false): string {
  const env = telemetry ? "" : "DISABLE_PREFORMSERVER_TELEMETRY=1 ";
  const candidates = serverPath ? [shellQuote(serverPath)] : REMOTE_CANDIDATES;
  const tries = candidates.map((c) => `if [ -x ${c} ]; then ${env}exec ${c} --port ${remotePort}; fi`).join("; ");
  return `${tries}; echo NO_PREFORMSERVER; exit 3`;
}

export interface RemoteOptions {
  localPort: number;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export class RemoteBackend implements Backend {
  readonly mode = "remote" as const;
  private readonly remote: RemoteConfig;
  /** Checked once here, so every ssh and scp call below can place it after `--` as it is. */
  private readonly host: string;
  private session: ChildProcess | undefined;
  private starting: Promise<void> | undefined;
  private stagingDir: string | undefined;
  /** Remote path -> the local input uploaded there. Staged names are base names, so files from two folders can share one. */
  private readonly staged = new Map<string, { local: string; mtimeMs: number }>();
  private readonly log: (line: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private exports = 0;
  private readonly sessionId = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;

  constructor(private readonly cfg: Config, private readonly opts: RemoteOptions) {
    if (!cfg.remote) throw new Error("RemoteBackend requires cfg.remote");
    this.remote = cfg.remote;
    this.host = validateRemoteHost(cfg.remote.host);
    this.log = opts.log ?? ((l) => console.error(l));
    this.env = opts.env ?? process.env;
  }

  /** One start at a time, so a second caller arriving mid-start waits for it. */
  ensureRunning(): Promise<void> {
    return (this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    }));
  }

  private async start(): Promise<void> {
    if (isRunning(this.session)) return;
    const host = this.remote.host;
    const remotePort = this.remote.remotePort ?? DEFAULT_PORT;
    const spec: TunnelSpec = { localPort: this.opts.localPort, remotePort };
    if (this.remote.spawn) spec.command = remoteStartSnippet(remotePort, this.remote.serverPath, this.cfg.telemetry);
    const args = sshArgs(this.remote, spec);
    this.log(`[remote] ssh ${args.join(" ")}`);
    const proc = spawn("ssh", args, { env: this.env, stdio: ["ignore", "pipe", "pipe"], ...TOOL_CWD });
    this.session = proc;

    // Watched in both modes: an ssh that cannot start or exits early must fail this call, not crash the process or look like a slow server.
    let ready = () => {};
    let missing = () => {};
    const becameReady = new Promise<void>((resolve) => (ready = resolve));
    const failed = new Promise<never>((_, reject) => {
      proc.once("error", (e) => reject(new Error(`Could not run ssh: ${e.message}`)));
      proc.once("exit", (code) => reject(new Error(`ssh to ${host} exited with code ${code} (check keys, host key, and that PreFormServer's port is free)`)));
      missing = () => reject(new Error(`No PreFormServer found on ${host}. Install it there (npx -y formlabs-local-mcp install-preform) or set PREFORM_REMOTE_SERVER_PATH.`));
    });
    failed.catch(() => {}); // the session also ends at shutdown, when nobody is waiting on this
    const onLine = (line: string) => {
      this.log(`[remote] ${line}`);
      if (line.includes(READY_TOKEN)) ready();
      if (line.includes("NO_PREFORMSERVER")) missing();
    };
    createInterface({ input: proc.stdout! }).on("line", onLine);
    createInterface({ input: proc.stderr! }).on("line", onLine);

    let timer: NodeJS.Timeout | undefined;
    try {
      if (this.remote.spawn) {
        const timedOut = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Remote PreFormServer on ${host} did not become ready within ${this.cfg.startupTimeoutMs / 1000}s`)), this.cfg.startupTimeoutMs);
        });
        await Promise.race([becameReady, failed, timedOut]);
      }
      await Promise.race([waitUntilReachable(this.cfg.baseUrl, 30_000), failed]);
    } catch (err) {
      await this.shutdown();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async ssh(command: string): Promise<string> {
    const { stdout } = await run("ssh", [`-p${this.remote.port}`, "-oBatchMode=yes", "-oServerAliveInterval=15", "--", this.host, command], { env: this.env, ...TOOL_CWD });
    return stdout;
  }

  private async scp(from: string, to: string): Promise<void> {
    await run("scp", [`-P${this.remote.port}`, "-oBatchMode=yes", "-q", "--", from, to], { env: this.env, ...TOOL_CWD });
  }

  async ensureStaging(): Promise<string> {
    if (this.stagingDir) return this.stagingDir;
    const dir = `$HOME/.formlabs-local-mcp/staging/${this.sessionId}`;
    const out = await this.ssh(`mkdir -p "${dir}" && cd "${dir}" && pwd`);
    const abs = out.trim().split("\n").pop() ?? "";
    if (!abs.startsWith("/")) throw new Error(`Could not create a staging directory on ${this.remote.host}`);
    this.stagingDir = abs;
    return abs;
  }

  safeName(localPath: string): string {
    return path.basename(localPath).replace(/[^A-Za-z0-9._-]/g, "_");
  }

  private remoteFor(localPath: string): string {
    if (!this.stagingDir) throw new Error("staging directory not ready");
    return `${this.stagingDir}/${this.safeName(localPath)}`;
  }

  async stageInput(localPath: string): Promise<string> {
    const mtimeMs = statSync(localPath).mtimeMs;
    await this.ensureStaging();
    const remote = this.remoteFor(localPath);
    const held = this.staged.get(remote);
    if (held?.local === localPath && held.mtimeMs === mtimeMs) return remote;
    await this.scp(localPath, `${this.host}:${remote}`);
    this.staged.set(remote, { local: localPath, mtimeMs });
    return remote;
  }

  remoteOutputPath(localPath: string): string {
    return this.remoteFor(localPath);
  }

  async outputPath(localPath: string): Promise<string> {
    await this.ensureStaging();
    const remote = this.remoteOutputPath(localPath);
    this.staged.delete(remote); // PreFormServer is about to overwrite any input uploaded under this name
    return remote;
  }

  async collectOutput(localPath: string): Promise<void> {
    await this.scp(`${this.host}:${this.remoteFor(localPath)}`, localPath);
  }

  async outputDir(): Promise<string> {
    const staging = await this.ensureStaging();
    const dir = `${staging}/export-${++this.exports}`;
    await this.ssh(`mkdir -p "${dir}"`);
    return dir;
  }

  async collectOutputDir(localDir: string, serverDir: string, serverFiles: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const name of namesInServerDir(serverDir, serverFiles)) {
      const local = path.join(localDir, name);
      await this.scp(`${this.host}:${serverDir}/${name}`, local);
      out.push(local);
    }
    return out;
  }

  async shutdown(): Promise<void> {
    this.staged.clear();
    if (this.stagingDir) {
      const dir = this.stagingDir;
      this.stagingDir = undefined;
      await this.ssh(`rm -rf "${dir}"`).catch(() => {});
    }
    const proc = this.session;
    this.session = undefined;
    if (isRunning(proc)) {
      proc.kill("SIGTERM");
      await Promise.race([new Promise((r) => proc.once("exit", r)), new Promise((r) => setTimeout(r, 5000))]);
      if (isRunning(proc)) proc.kill("SIGKILL");
    }
  }
}
