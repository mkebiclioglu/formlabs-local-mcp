/**
 * End-to-end smoke test against a real PreFormServer.
 *
 *   npm run smoke [-- /abs/path/to/part.stl]
 *
 * Uses the same discovery as the MCP server, calls the tools directly, and
 * prints PASS/FAIL per step. Exit code is non-zero on failure.
 */

import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { callTool } from "../src/tools.js";

function cubeStl(size = 10): string {
  const s = size;
  const v = [[0, 0, 0], [s, 0, 0], [s, s, 0], [0, s, 0], [0, 0, s], [s, 0, s], [s, s, s], [0, s, s]];
  const tris = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  const faces = tris.map((t) => `facet normal 0 0 0\n outer loop\n${t.map((i) => `  vertex ${v[i]!.join(" ")}`).join("\n")}\n endloop\nendfacet`);
  return `solid cube\n${faces.join("\n")}\nendsolid cube\n`;
}

async function main(stlArg?: string): Promise<number> {
  const cfg = loadConfig();
  console.log(`[smoke] ${JSON.stringify(cfg.summary())}`);
  const app = createApp(cfg, (l) => { if (!/New incoming|Received|disconnected|HTTP Request/.test(l)) console.error(l); });
  const ctx = { progress: async () => {}, signal: new AbortController().signal };
  const call = <T = unknown>(name: string, args: object = {}) => callTool(app, name, args, ctx) as Promise<T>;
  let failures = 0;
  const check = (name: string, ok: boolean, detail = "") => {
    console.log(`[${ok ? "PASS" : "FAIL"}] ${name} ${detail}`.trimEnd());
    if (!ok) failures++;
  };
  const workdir = mkdtempSync(path.join(homedir(), "formlabs-smoke-"));
  try {
    const health = await call<{ version?: string }>("health_check");
    check("health_check", !!health.version, JSON.stringify(health));
    const printers = await call<unknown[]>("list_printer_types");
    check("list_printer_types", printers.length > 0, `${printers.length} printer families`);

    const scene = await call<{ id?: string }>("create_scene", { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.1 });
    const sceneId = scene.id ?? "default";
    check("create_scene", !!scene.id, `id=${sceneId}`);

    // Tools called without a scene id must act on the scene just created, not PreFormServer's built-in default one.
    const implied = await call<{ id?: string }>("get_scene");
    check("scene_id left out means the created scene", implied.id === scene.id, `id=${implied.id}`);

    const stl = stlArg ?? path.join(workdir, "cube.stl");
    if (!stlArg) writeFileSync(stl, cubeStl());
    const model = await call<{ id?: string }>("import_model", { file: stl, scene_id: sceneId });
    check("import_model", !!model.id, `model_id=${model.id}`);

    for (const step of ["auto_orient", "auto_support", "auto_layout"]) {
      await call(step, { scene_id: sceneId });
      check(step, true);
    }
    const validation = await call<Record<string, unknown>>("get_print_validation", { scene_id: sceneId });
    check("get_print_validation", "per_model_results" in validation, JSON.stringify(validation));
    const drains = await call<Record<string, unknown>>("auto_add_drain_holes", { scene_id: sceneId });
    check("auto_add_drain_holes", "results" in drains, JSON.stringify(drains));
    const est = await call<Record<string, unknown>>("estimate_print_time", { scene_id: sceneId });
    check("estimate_print_time", "total_print_time_s" in est, JSON.stringify(est));

    const form = path.join(workdir, "cube.form");
    await call("save_form", { file: form, scene_id: sceneId });
    check("save_form", statSync(form).size > 0, form);
    const png = path.join(workdir, "cube.png");
    try {
      await call("save_screenshot", { file: png, scene_id: sceneId });
      check("save_screenshot", statSync(png).size > 0, png);
    } catch (err) {
      // Headless CI runners without a GPU can crash PreFormServer's renderer; that is an
      // environment limit, not a tool bug, so allow it to be downgraded to a warning there.
      if (process.env["SMOKE_ALLOW_SCREENSHOT_FAIL"]) console.log(`[WARN] save_screenshot ${(err as Error).message}`);
      else check("save_screenshot", false, (err as Error).message);
    }
    const loaded = await call<{ id?: string; models?: { id?: string }[] }>("load_form", { file: form });
    check("load_form", (loaded.models?.length ?? 0) === 1, `id=${loaded.id}`);

    // PreFormServer ships one built-in virtual printer per model ("Form 4", "Fuse 1+", ...;
    // connection_type VIRTUAL). Printing to one exercises the whole job upload path without
    // hardware, so this is the closest thing to a print test a CI runner can do.
    const devices = await call<{ devices?: { id?: string; connection_type?: string }[] }>("list_devices");
    const virtual = (devices.devices ?? []).filter((d) => d.connection_type === "VIRTUAL").map((d) => d.id);
    check("list_devices", virtual.includes("Form 4"), `${virtual.length} virtual printers`);
    // The scene from load_form: the original may be gone if the screenshot crashed PreFormServer.
    const job = await call<{ job_id?: string }>("print_to_printer", { printer: "Form 4", job_name: "smoke", scene_id: loaded.id ?? sceneId });
    check("print_to_printer (virtual Form 4)", !!job.job_id, `job_id=${job.job_id}`);

    // v1 routes (PreFormServer 3.65.0+): get the mesh back out of the .form, then move it to another build.
    const exported = await call<{ files?: string[] }>("export_models", { folder: workdir, scene_id: loaded.id, filename_postfix: "_exported" });
    const stlOut = exported.files?.[0];
    check("export_models", exported.files?.length === 1 && !!stlOut && statSync(stlOut).size > 0, JSON.stringify(exported));
    const spare = await call<{ id?: string }>("create_scene", { machine_type: "FORM-4-0", material_code: "FLGPGR05", layer_thickness_mm: 0.1 });
    const moved = await call<{ modified_model_ids?: string[]; warnings?: unknown[] }>("send_models_to_scene", { model_ids: [loaded.models?.[0]?.id], scene_id: loaded.id, target_scene_id: spare.id });
    const spareScene = await call<{ models?: unknown[] }>("get_scene", { scene_id: spare.id });
    check("send_models_to_scene", moved.modified_model_ids?.length === 1 && spareScene.models?.length === 1, JSON.stringify(moved));

    // Form 4 / Black V5 has no print setting named DEFAULT at 0.05 mm, so the server has to be left to pick one.
    type Settings = { id?: string; scene_settings?: { layer_thickness_mm?: number | string; print_setting?: string } };
    const fine = await call<Settings>("create_scene", { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.05 });
    check("create_scene (0.05 mm, server's print setting)", !!fine.id, JSON.stringify(fine.scene_settings));
    const coarse = await call<Settings>("update_scene", { scene_id: fine.id, layer_thickness_mm: 0.1 });
    check("update_scene (layer thickness only)", Number(coarse.scene_settings?.layer_thickness_mm) === 0.1, JSON.stringify(coarse.scene_settings));

    // Fuse X1: PreFormServer 3.63 accepts FUSX-1-0 with its one shipped setting even though
    // /list-materials/ omits the family (src/printers.ts fills the gap). It refuses auto_pack
    // and auto_layout for this machine type, so the model stays where import put it.
    const fx = await call<{ id?: string; build_volume?: { dimensions_mm?: { x?: number } } }>("create_scene", { machine_type: "FUSX-1-0", material_code: "FLP12G01", layer_thickness_mm: 0.11 });
    check("create_scene (Fuse X1)", fx.build_volume?.dimensions_mm?.x === 330, `id=${fx.id} x=${fx.build_volume?.dimensions_mm?.x}`);
    if (fx.id) {
      await call("import_model", { file: stl, scene_id: fx.id });
      const fxEst = await call<Record<string, unknown>>("estimate_print_time", { scene_id: fx.id });
      check("import_model + estimate_print_time (Fuse X1)", "total_print_time_s" in fxEst, JSON.stringify(fxEst));
      const fxForm = path.join(workdir, "fusex1.form");
      await call("save_form", { file: fxForm, scene_id: fx.id });
      check("save_form (Fuse X1)", statSync(fxForm).size > 0, fxForm);
    }

    const guard = await call("import_model", { file: "/etc/hosts.stl", scene_id: sceneId }).then(() => "accepted", (e: Error) => e.message);
    check("path guard", /outside|does not exist/.test(guard), guard.slice(0, 80));
  } finally {
    await app.close();
    if (process.env["SMOKE_KEEP"]) console.log(`[smoke] kept ${workdir}`);
    else rmSync(workdir, { recursive: true, force: true });
  }
  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  return failures === 0 ? 0 : 1;
}

main(process.argv[2]).then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
