import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain script, no types
import { productionShrinkwrap } from "../scripts/make-shrinkwrap.mjs";

type Lock = { lockfileVersion: number; packages: Record<string, Record<string, unknown>> };

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as Lock;
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
  dependencies: Record<string, string>;
  files: string[];
};

describe("published lockfile", () => {
  const out = productionShrinkwrap(lock) as Lock;

  it("locks every runtime dependency at the tested version and drops the dev tree", () => {
    for (const name of Object.keys(pkg.dependencies)) {
      expect(out.packages[`node_modules/${name}`]).toEqual(lock.packages[`node_modules/${name}`]);
    }
    expect(Object.values(out.packages).some((p) => p.dev)).toBe(false);
    expect(out.packages[""]).not.toHaveProperty("devDependencies");
    expect(out.packages[""]!.version).toBe(pkg.version);
    expect(Object.keys(out.packages).length).toBeLessThan(Object.keys(lock.packages).length);
  });

  it("is shipped in the tarball", () => {
    expect(pkg.files).toContain("npm-shrinkwrap.json");
  });

  it("refuses a lock whose production tree is incomplete or not from the registry", () => {
    const base = {
      lockfileVersion: 3,
      packages: {
        "": { version: "1.0.0", dependencies: { a: "^1.0.0" } },
        "node_modules/a": { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: "sha512-x", dependencies: { b: "^1.0.0" } },
        "node_modules/b": { version: "1.0.0", resolved: "https://registry.npmjs.org/b/-/b-1.0.0.tgz", integrity: "sha512-y" },
      },
    };
    expect(Object.keys(productionShrinkwrap(base).packages)).toEqual(["", "node_modules/a", "node_modules/b"]);

    const devOnly = structuredClone(base) as Lock;
    devOnly.packages["node_modules/b"]!.dev = true;
    expect(() => productionShrinkwrap(devOnly)).toThrow(/needs b/);

    const elsewhere = structuredClone(base) as Lock;
    elsewhere.packages["node_modules/b"]!.resolved = "https://example.com/b-1.0.0.tgz";
    expect(() => productionShrinkwrap(elsewhere)).toThrow(/npm registry/);

    expect(() => productionShrinkwrap({ lockfileVersion: 2, packages: {} })).toThrow(/lockfileVersion 3/);
  });
});
