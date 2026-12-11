import { describe, expect, it } from "vitest";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FORM, IMAGE, MODEL, inputPath, isWindowsNetworkPath, outputDir, outputPath } from "../src/paths.js";
import { makeConfig, tmp } from "./helpers.js";

function sandbox() {
  const root = tmp();
  mkdirSync(join(root, "parts"));
  writeFileSync(join(root, "parts", "bracket.stl"), "solid x\nendsolid x\n");
  mkdirSync(join(root, ".ssh"));
  writeFileSync(join(root, ".ssh", "keys.stl"), "");
  return { root, cfg: makeConfig({ allowedPaths: [root] }) };
}

describe("inputPath", () => {
  it("accepts a model inside the allowlist and returns the resolved path", () => {
    const { root, cfg } = sandbox();
    expect(inputPath(join(root, "parts", "bracket.stl"), cfg)).toBe(join(root, "parts", "bracket.stl"));
  });
  it("expands ~ against the configured home", () => {
    const { root, cfg } = sandbox();
    expect(inputPath("~/parts/bracket.stl", { ...cfg, home: root })).toBe(join(root, "parts", "bracket.stl"));
  });
  it("rejects relative paths", () => {
    const { cfg } = sandbox();
    expect(() => inputPath("parts/bracket.stl", cfg)).toThrow(/absolute/);
  });
  it("rejects wrong extensions", () => {
    const { root, cfg } = sandbox();
    writeFileSync(join(root, "parts", "notes.txt"), "");
    expect(() => inputPath(join(root, "parts", "notes.txt"), cfg)).toThrow(/must end in/);
  });
  it("rejects missing files", () => {
    const { root, cfg } = sandbox();
    expect(() => inputPath(join(root, "parts", "nope.stl"), cfg)).toThrow(/does not exist/);
  });
  it("rejects paths outside the allowlist", () => {
    const { root, cfg } = sandbox();
    const outside = join(root, "..", `${root.split("/").pop()}-outside`, "x.stl");
    expect(() => inputPath(outside, cfg)).toThrow(/outside the allowed/);
  });
  it("rejects hidden directories unless opted in", () => {
    const { root, cfg } = sandbox();
    expect(() => inputPath(join(root, ".ssh", "keys.stl"), cfg)).toThrow(/hidden/);
    expect(inputPath(join(root, ".ssh", "keys.stl"), { ...cfg, allowHiddenPaths: true })).toContain(".ssh");
  });
  it("rejects symlink escapes", () => {
    const { root, cfg } = sandbox();
    const outside = tmp();
    writeFileSync(join(outside, "secret.stl"), "");
    symlinkSync(outside, join(root, "parts", "link"));
    expect(() => inputPath(join(root, "parts", "link", "secret.stl"), cfg)).toThrow(/outside the allowed/);
  });
  // Only where a backslash is part of a file name; on Windows it is the separator and every path has them.
  it.skipIf(process.platform === "win32")("refuses backslashes, which a PreFormServer under Wine reads as separators", () => {
    const { root, cfg } = sandbox();
    writeFileSync(join(root, "parts", "x\\..\\..\\.ssh\\keys.stl"), "");
    expect(() => inputPath(join(root, "parts", "x\\..\\..\\.ssh\\keys.stl"), cfg)).toThrow(/backslash/);
    expect(() => outputPath(join(root, "parts", "x\\..\\evil.form"), cfg, FORM)).toThrow(/backslash/);
  });
  it("allows what is inside an allowed directory even when that directory is hidden", () => {
    const { root, cfg } = sandbox();
    mkdirSync(join(root, ".cache", "models", ".git"), { recursive: true });
    writeFileSync(join(root, ".cache", "models", "a.stl"), "");
    writeFileSync(join(root, ".cache", "models", ".git", "b.stl"), "");
    for (const allowedPaths of [[root, join(root, ".cache", "models")], [join(root, ".cache", "models"), root]]) {
      expect(inputPath(join(root, ".cache", "models", "a.stl"), { ...cfg, allowedPaths })).toContain("a.stl");
      expect(() => inputPath(join(root, ".cache", "models", ".git", "b.stl"), { ...cfg, allowedPaths })).toThrow(/hidden/);
      expect(() => inputPath(join(root, ".ssh", "keys.stl"), { ...cfg, allowedPaths })).toThrow(/hidden/);
    }
  });
  it("covers the common model formats", () => {
    expect(MODEL).toEqual(expect.arrayContaining([".stl", ".obj", ".3mf", ".step", ".stp"]));
  });
});

describe("outputPath", () => {
  it("accepts a new file in an existing directory", () => {
    const { root, cfg } = sandbox();
    expect(outputPath(join(root, "parts", "job.form"), cfg, FORM)).toBe(join(root, "parts", "job.form"));
  });
  it("requires the parent directory to exist", () => {
    const { root, cfg } = sandbox();
    expect(() => outputPath(join(root, "missing", "job.form"), cfg, FORM)).toThrow(/directory/);
  });
  it("refuses a symlink whose target does not exist yet, wherever it points", () => {
    const { root, cfg } = sandbox();
    const outside = tmp();
    symlinkSync(join(outside, "planted.form"), join(root, "parts", "job.form"));
    expect(() => outputPath(join(root, "parts", "job.form"), cfg, FORM)).toThrow(/symbolic link/);
    symlinkSync(join(outside, "newdir"), join(root, "parts", "sub"));
    expect(() => outputPath(join(root, "parts", "sub", "job.form"), cfg, FORM)).toThrow(/symbolic link/);
  });
  it("enforces the extension", () => {
    const { root, cfg } = sandbox();
    expect(() => outputPath(join(root, "parts", "job.sh"), cfg, FORM)).toThrow(/must end in/);
    expect(outputPath(join(root, "parts", "shot.webp"), cfg, IMAGE)).toMatch(/shot\.webp$/);
  });
});

describe("outputDir", () => {
  it("accepts an existing directory in the allowlist", () => {
    const { root, cfg } = sandbox();
    expect(outputDir(join(root, "parts"), cfg)).toBe(join(root, "parts"));
  });
  it("refuses files, missing directories, hidden directories and anything outside the allowlist", () => {
    const { root, cfg } = sandbox();
    expect(() => outputDir(join(root, "parts", "bracket.stl"), cfg)).toThrow(/not a directory/);
    expect(() => outputDir(join(root, "missing"), cfg)).toThrow(/not a directory/);
    expect(() => outputDir(join(root, ".ssh"), cfg)).toThrow(/hidden/);
    expect(() => outputDir(tmp(), cfg)).toThrow(/outside the allowed/);
    expect(() => outputDir("parts", cfg)).toThrow(/absolute/);
  });
});

describe("Windows network paths", () => {
  it("recognises UNC and device paths", () => {
    expect(isWindowsNetworkPath("\\\\evil\\share\\x.stl")).toBe(true);
    expect(isWindowsNetworkPath("//evil/share/x.stl")).toBe(true);
    expect(isWindowsNetworkPath("\\\\?\\C:\\Users\\me\\x.stl")).toBe(true);
    expect(isWindowsNetworkPath("C:\\Users\\me\\x.stl")).toBe(false);
    expect(isWindowsNetworkPath("/home/me/x.stl")).toBe(false);
  });
  it.runIf(process.platform === "win32")("refuses a UNC path outside the allowlist without touching it", () => {
    const { cfg } = sandbox();
    const win = { ...cfg, platform: "win32" as const };
    expect(() => inputPath("\\\\192.0.2.1\\share\\x.stl", win)).toThrow(/network path/);
    expect(() => outputPath("//192.0.2.1/share/x.form", win, FORM)).toThrow(/network path/);
  });
});
