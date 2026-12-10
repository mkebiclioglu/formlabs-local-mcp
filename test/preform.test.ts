import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { LocalBackend } from "../src/preform.js";
import { tmp } from "./helpers.js";

describe("LocalBackend without a PreFormServer", () => {
  // Port 1: nothing answers there, so the backend has to explain why it will not start one.
  const backend = (env: Record<string, string>) =>
    new LocalBackend(loadConfig({ env: { PREFORM_SERVER_PORT: "1", ...env }, home: tmp(), platform: "darwin", findServer: () => undefined }), () => {});

  it("says it is not installed", async () => {
    await expect(backend({}).ensureRunning()).rejects.toThrow(/not installed/);
  });
  it("says spawning is disabled for any off spelling of PREFORM_SPAWN", async () => {
    await expect(backend({ PREFORM_SPAWN: "false" }).ensureRunning()).rejects.toThrow(/Spawning is disabled/);
  }, 15_000);
});
