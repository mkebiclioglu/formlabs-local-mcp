/**
 * Guard rails for every tool that hands a file path to PreFormServer.
 *
 * PreFormServer reads and writes whatever absolute path it is given, as the
 * user running it. A prompt-injected model could otherwise be talked into
 * writing `~/.ssh/authorized_keys` or reading `/etc/passwd`. Four checks keep
 * that surface small:
 *
 * 1. The path must be absolute (PreFormServer rejects anything else anyway).
 * 2. It must resolve (symlinks included) to somewhere under an allowed root.
 *    Default root: the user's home directory.
 * 3. No path component under the root may be hidden (start with ".") unless
 *    explicitly allowed, which keeps ~/.ssh, ~/.aws and friends off limits.
 * 4. The extension must match what the tool is for (models in, .form out).
 */

import { existsSync, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { expandHome, type Config } from "./config.js";
import { isUnder, realpathOrSelf } from "./pathmap.js";

export const MODEL = [".stl", ".obj", ".3mf", ".step", ".stp", ".form"];
export const FORM = [".form"];
export const FPS = [".fps"];
export const STL = [".stl"];
export const IMAGE = [".png", ".webp"];

export class PathNotAllowed extends Error {}

/**
 * Resolve as much of `p` as exists, so a not-yet-created output file still gets symlink-checked.
 * A link whose target is missing counts as not existing, yet a write to it lands on the target,
 * wherever that is: such links are refused.
 */
function resolveDeep(p: string): string {
  const parent = path.dirname(p);
  if (existsSync(p)) return realpathOrSelf(p);
  if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new PathNotAllowed(`${JSON.stringify(p)} is a symbolic link to something that does not exist.`);
  }
  if (parent === p) return p;
  return path.join(resolveDeep(parent), path.basename(p));
}

/**
 * UNC and device paths (two leading slashes of either kind): merely checking whether such a path exists makes
 * Windows authenticate to the named host, which hands it the user's NTLM hash.
 */
export function isWindowsNetworkPath(p: string): boolean {
  return /^[\\/]{2}/.test(p);
}

function check(raw: string, cfg: Config, extensions: string[] | "directory", mustExist: boolean): string {
  if (!raw || !raw.trim()) throw new PathNotAllowed("A file path is required.");
  const expanded = expandHome(raw, cfg.home);
  if (!path.isAbsolute(expanded)) {
    throw new PathNotAllowed(
      `Path must be absolute (got ${JSON.stringify(raw)}). Resolve it against the working directory first; PreFormServer does not accept relative paths.`,
    );
  }
  if (cfg.platform !== "win32" && raw.includes("\\")) {
    // Part of a file name here, but a separator to a PreFormServer under Wine: "x\\..\\.ssh\\k.form" would be checked as one name and written somewhere else.
    throw new PathNotAllowed(`${JSON.stringify(raw)} contains a backslash, which is not allowed in file paths.`);
  }
  const normalized = path.normalize(expanded);
  if (cfg.platform === "win32" && isWindowsNetworkPath(normalized) && !cfg.allowedPaths.some((r) => isUnder(normalized, r))) {
    // Refused before the filesystem is touched.
    throw new PathNotAllowed(`${JSON.stringify(raw)} is a network path outside the allowed directories (${cfg.allowedPaths.join(", ")}).`);
  }
  const resolved = resolveDeep(normalized);
  const ext = path.extname(resolved).toLowerCase();
  if (extensions !== "directory" && !extensions.includes(ext)) {
    throw new PathNotAllowed(`${JSON.stringify(raw)} must end in one of: ${extensions.join(", ")}.`);
  }
  const roots = cfg.allowedPaths.map(realpathOrSelf).filter((r) => isUnder(resolved, r));
  if (roots.length === 0) {
    throw new PathNotAllowed(
      `${JSON.stringify(raw)} is outside the allowed directories (${cfg.allowedPaths.join(", ")}). Set FORMLABS_ALLOWED_PATHS to add more.`,
    );
  }
  if (!cfg.allowHiddenPaths) {
    // Hidden parts count below an allowed directory, not inside its own name: allowing ~/.cache/models allows what is in it.
    const hiddenBelow = (root: string) => path.relative(root, resolved).split(path.sep).find((part) => part.startsWith("."));
    const hidden = roots.every(hiddenBelow) ? hiddenBelow(roots[0]!) : undefined;
    if (hidden) {
      throw new PathNotAllowed(
        `${JSON.stringify(raw)} passes through a hidden directory or file (${hidden}). Set FORMLABS_ALLOW_HIDDEN_PATHS=1 if that is intentional.`,
      );
    }
  }
  if (extensions === "directory") {
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new PathNotAllowed(`${JSON.stringify(raw)} does not exist or is not a directory.`);
    }
  } else if (mustExist) {
    if (!existsSync(resolved) || !statSync(resolved).isFile()) {
      throw new PathNotAllowed(`${JSON.stringify(raw)} does not exist or is not a file.`);
    }
  } else if (!existsSync(path.dirname(resolved)) || !statSync(path.dirname(resolved)).isDirectory()) {
    throw new PathNotAllowed(`The directory for ${JSON.stringify(raw)} does not exist.`);
  }
  return resolved;
}

/** Validate a path PreFormServer will read. Returns the resolved absolute path. */
export function inputPath(raw: string, cfg: Config, extensions: string[] = MODEL): string {
  return check(raw, cfg, extensions, true);
}

/** Validate a path PreFormServer will write. Returns the resolved absolute path. */
export function outputPath(raw: string, cfg: Config, extensions: string[]): string {
  return check(raw, cfg, extensions, false);
}

/** Validate an existing directory PreFormServer will write files into. Returns the resolved absolute path. */
export function outputDir(raw: string, cfg: Config): string {
  return check(raw, cfg, "directory", true);
}
