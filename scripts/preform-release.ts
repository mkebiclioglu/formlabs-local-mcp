/**
 * Used by .github/workflows/preform-update.yml. Reads Formlabs' downloads page and writes to <outdir>:
 *   release.json        newest release, the tracked one, whether it is newer, and the Local API wheel URLs to diff
 *   release-notes.txt   the page's text for every release newer than the tracked one
 *   downloads.html      the page as fetched
 *
 *   node --import tsx scripts/preform-release.ts <tracked version> <outdir>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DOWNLOAD_PAGE } from "../src/config.js";
import { parseDownloadsPage } from "../src/installer.js";

const [tracked, outdir] = process.argv.slice(2);
if (!tracked || !/^\d+\.\d+\.\d+$/.test(tracked) || !outdir) {
  console.error("usage: preform-release.ts <tracked version> <outdir>");
  process.exit(2);
}

const cmp = (a: string, b: string): number => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

const resp = await fetch(DOWNLOAD_PAGE, { headers: { "user-agent": "formlabs-local-mcp-update-check" }, signal: AbortSignal.timeout(30_000) });
if (!resp.ok) throw new Error(`Could not read ${DOWNLOAD_PAGE}: HTTP ${resp.status}`);
const html = await resp.text();
const releases = parseDownloadsPage(html);
const latest = releases[0];
if (!latest) throw new Error(`No PreFormServer releases found on ${DOWNLOAD_PAGE}; the page layout may have changed`);

// Local API Python client wheels, keyed by the PreFormServer release they ship with. The wheel holds openapi-v1.yml.
const wheels = new Map<string, string>();
for (const m of html.matchAll(/href="(https:\/\/downloads\.formlabs\.com\/PreFormServer\/Release\/(\d+\.\d+\.\d+)\/[A-Za-z0-9._-]+\.whl)"/g)) {
  if (!wheels.has(m[2]!)) wheels.set(m[2]!, m[1]!);
}
const newestWheelAtOrBelow = (v: string): { version: string; url: string } | undefined =>
  [...wheels.entries()].filter(([w]) => cmp(w, v) <= 0).sort(([a], [b]) => cmp(b, a)).map(([version, url]) => ({ version, url }))[0];

const newer = cmp(latest.version, tracked) > 0;
const oldWheel = newestWheelAtOrBelow(tracked);
const newWheel = newestWheelAtOrBelow(latest.version);

const notes: string[] = [];
for (const row of html.match(/<tr>[\s\S]*?<\/tr>/g) ?? []) {
  const versions = [...row.matchAll(/\/PreFormServer\/Release\/(\d+\.\d+\.\d+)\//g)].map((m) => m[1]!);
  if (!versions.some((v) => cmp(v, tracked) > 0)) continue;
  // Plain text for Claude to read; it is never rendered as HTML.
  let text = row.replace(/<li[^>]*>/g, "\n- ").replace(/<(br|p|tr|td)[^>]*>/g, "\n");
  while (/<[^>]*>/.test(text)) text = text.replace(/<[^>]*>/g, "");
  text = text
    .replace(/[<>]/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&") // last, so "&amp;nbsp;" stays "&nbsp;"
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  notes.push(text);
}

mkdirSync(outdir, { recursive: true });
writeFileSync(path.join(outdir, "downloads.html"), html);
writeFileSync(path.join(outdir, "release-notes.txt"), notes.join("\n\n----\n\n") + "\n");
const summary = {
  tracked,
  latest: { version: latest.version, apiVersion: latest.apiVersion ?? null, date: latest.date ?? null },
  trackedApiVersion: releases.find((r) => r.version === tracked)?.apiVersion ?? null,
  newer,
  oldWheel: oldWheel ?? null,
  newWheel: newWheel && newWheel.version !== oldWheel?.version ? newWheel : null,
};
writeFileSync(path.join(outdir, "release.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify(summary));
