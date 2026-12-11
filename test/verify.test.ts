import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkPinnedRoot, isFormlabsSubject, MS_ROOT_PEM, verifyLinux } from "../src/installer.js";
import { makeConfig, tmp } from "./helpers.js";

const GOOD = `Signer's certificate:
\tSigner #0:
\t\tSubject: CN=Formlabs Inc.,O=Formlabs Inc.,L=Somerville,ST=Massachusetts,C=US
Timestamp Server Signature verification: ok
Signature verification time: Aug 19 12:11:03 2026 GMT
Signature verification: ok

Number of verified signatures: 1
Succeeded
`;

describe("pinned Microsoft root", () => {
  it("ships the pinned certificate and detects a swapped file", () => {
    expect(checkPinnedRoot()).toBe(MS_ROOT_PEM);
    expect(readFileSync(MS_ROOT_PEM, "utf8")).toContain("BEGIN CERTIFICATE");
    const other = `${tmp()}/other.pem`;
    // any other valid cert would do; a garbage file must also fail
    writeFileSync(other, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n");
    expect(() => checkPinnedRoot(other)).toThrow();
  });
  it("matches Formlabs' signing subject in both PowerShell and legacy OpenSSL formats, and nothing looser", () => {
    expect(isFormlabsSubject("CN=Formlabs Inc.,O=Formlabs Inc.,L=Somerville,ST=Massachusetts,C=US")).toBe(true);
    expect(isFormlabsSubject("CN=Formlabs Inc., O=Formlabs Inc., L=Somerville, S=Massachusetts, C=US")).toBe(true);
    expect(isFormlabsSubject("/C=US/ST=Massachusetts/L=Somerville/O=Formlabs Inc./CN=Formlabs Inc.")).toBe(true);
    expect(isFormlabsSubject("CN=Formlabs Fan Club,O=Formlabs Inc.")).toBe(false);
    expect(isFormlabsSubject("CN=Formlabs Inc.,O=Evil Corp")).toBe(false);
    expect(isFormlabsSubject("CN=Formlabs Inc.X,O=Formlabs Inc.")).toBe(false);
    expect(isFormlabsSubject("OU=CN=Formlabs Inc.,O=Formlabs Inc.")).toBe(false);
  });
  it("does not take text inside another field's value for a field", () => {
    for (const subject of [
      "CN=Evil LLC,OU=x/CN=Formlabs Inc./O=Formlabs Inc./y,O=Evil LLC", // the other form's separator
      "CN=Evil LLC,OU=a\\,CN=Formlabs Inc.,L=b\\,O=Formlabs Inc.,O=Evil LLC", // escaped commas
      'CN=Evil LLC, OU="a, CN=Formlabs Inc., O=Formlabs Inc., b", O=Evil LLC', // a quoted value (PowerShell)
      "/C=US/OU=a,CN=Formlabs Inc.,O=Formlabs Inc./O=Evil/CN=Evil",
    ]) {
      expect(isFormlabsSubject(subject), subject).toBe(false);
    }
    expect(isFormlabsSubject('CN=Formlabs Inc., O=Formlabs Inc., OU="R, D"')).toBe(true);
  });
});

describe("verifyLinux", () => {
  it("passes osslsigncode both chains anchored on the pinned root and accepts a good result", async () => {
    let seen: string[] = [];
    await verifyLinux("/x", makeConfig(), async (args) => { seen = args; return { stdout: GOOD, stderr: "" }; });
    expect(seen).toEqual(["verify", "-in", path.join("/x", "PreFormServer.exe"), "-CAfile", MS_ROOT_PEM, "-TSA-CAfile", MS_ROOT_PEM]);
  });
  it("accepts older osslsigncode output: no trailing Succeeded line, slash-separated subject", async () => {
    const legacy = GOOD.replace("Succeeded\n", "").replace("CN=Formlabs Inc.,O=Formlabs Inc.,L=Somerville,ST=Massachusetts,C=US", "/C=US/ST=Massachusetts/L=Somerville/O=Formlabs Inc./CN=Formlabs Inc.");
    await expect(verifyLinux("/x", makeConfig(), async () => ({ stdout: legacy, stderr: "" }))).resolves.toBeUndefined();
  });
  it("rejects a failed verification, a wrong subject, and a missing tool", async () => {
    await expect(verifyLinux("/x", makeConfig(), async () => ({ stdout: GOOD.replace("Signature verification: ok", "Signature verification: failed").replace("Succeeded", "Failed"), stderr: "" }))).rejects.toThrow(/failed the Authenticode check/);
    await expect(verifyLinux("/x", makeConfig(), async () => ({ stdout: GOOD.replace(/Formlabs Inc\./g, "Someone Else"), stderr: "" }))).rejects.toThrow(/not signed by Formlabs/);
    await expect(verifyLinux("/x", makeConfig(), async () => { throw new Error("osslsigncode is not installed"); })).rejects.toThrow(/not installed/);
  });
  it("ignores Formlabs subjects that are not the signer's (embedded certificate list, chain)", async () => {
    // osslsigncode <= 2.7 prints every certificate embedded in the signature, signed over or not.
    const decoy = GOOD.replace("CN=Formlabs Inc.,O=Formlabs Inc.,L=Somerville,ST=Massachusetts,C=US", "CN=Evil Corp,O=Evil Corp,C=US").replace(
      "Timestamp Server",
      "\nNumber of certificates: 2\n\tSigner #0:\n\t\tSubject: CN=Evil Corp,O=Evil Corp,C=US\n\tSigner #1:\n\t\tSubject: CN=Formlabs Inc.,O=Formlabs Inc.,C=US\n\nTimestamp Server",
    );
    await expect(verifyLinux("/x", makeConfig(), async () => ({ stdout: decoy, stderr: "" }))).rejects.toThrow(/Refusing to install/);
    // Two signatures: both signers must be Formlabs.
    const second = GOOD + GOOD.replace("CN=Formlabs Inc.,O=Formlabs Inc.,L=Somerville,ST=Massachusetts,C=US", "CN=Evil Corp,O=Evil Corp,C=US");
    await expect(verifyLinux("/x", makeConfig(), async () => ({ stdout: second, stderr: "" }))).rejects.toThrow(/Refusing to install/);
  });
  it("reads the signer from current osslsigncode output (separator line, chain listed afterwards)", async () => {
    const current = GOOD.replace("Signer's certificate:\n", "Signer's certificate:\n\t------------------\n").replace(
      "Timestamp Server",
      "Signing certificate chain verified using:\n\t------------------\n\tSigner #1:\n\t\tSubject: CN=Microsoft Identity Verification Root Certificate Authority 2020,O=Microsoft Corporation\n\nTimestamp Server",
    );
    await expect(verifyLinux("/x", makeConfig(), async () => ({ stdout: current, stderr: "" }))).resolves.toBeUndefined();
  });
  it("honours the unverified opt-in when the check cannot be made, never when it was made and failed", async () => {
    const optIn = makeConfig({ installUnverified: true });
    await expect(verifyLinux("/x", optIn, async () => { throw new Error("osslsigncode is not installed"); })).resolves.toBeUndefined();
    await expect(verifyLinux("/x", optIn, async () => ({ stdout: GOOD.replace("Signature verification: ok", "Signature verification: failed"), stderr: "" }))).rejects.toThrow(/Refusing to install/);
    await expect(verifyLinux("/x", optIn, async () => ({ stdout: GOOD.replace(/Formlabs Inc\./g, "Someone Else"), stderr: "" }))).rejects.toThrow(/Refusing to install/);
  });
});
