import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp, type AppContext } from "../src/app.js";
import { PreFormError } from "../src/client.js";
import { tools, toolByName, callTool, enabledTools } from "../src/tools.js";
import { instructions } from "../src/server.js";
import { fakePreform, json, makeConfig, tmp } from "./helpers.js";

const servers: Server[] = [];
afterEach(() => { for (const s of servers) s.close(); servers.length = 0; });

async function appWith(routes: Parameters<typeof fakePreform>[0], overrides = {}) {
  const f = await fakePreform(routes);
  servers.push(f.server);
  const home = tmp();
  const app = createApp(makeConfig({ baseUrl: f.url, home, allowedPaths: [home], spawn: false, ...overrides }));
  return { app, home, calls: f.calls };
}

const noProgress = { progress: async () => {}, signal: new AbortController().signal };

describe("tool registry", () => {
  it("registers the full surface with annotations", () => {
    const names = new Set(tools.map((t) => t.name));
    for (const n of ["health_check", "create_scene", "import_model", "auto_orient", "auto_support", "auto_layout", "auto_pack", "fill_build_platform", "fill_build_chamber", "pack_and_cage", "hollow_model", "label_model", "add_drain_holes", "auto_add_drain_holes", "get_print_validation", "detect_cups", "detect_minima", "detect_supportedness", "detect_thin_walls", "get_interferences", "estimate_print_time", "save_form", "save_screenshot", "save_fps_file", "list_devices", "get_device", "discover_devices", "print_to_printer", "list_materials", "list_printer_types", "login", "logout", "install_preform_server", "preform_status", "export_models", "send_models_to_scene"]) {
      expect(names, n).toContain(n);
    }
    expect(toolByName("print_to_printer").annotations.destructiveHint).toBe(true);
    expect(toolByName("save_form").annotations.destructiveHint).toBe(true);
    expect(toolByName("health_check").annotations.readOnlyHint).toBe(true);
    expect(toolByName("install_preform_server").annotations.destructiveHint).toBe(true);
    // Credentials are never tool parameters.
    expect(Object.keys(toolByName("login").input.shape)).toEqual([]);
    for (const t of tools) expect(t.description.length, t.name).toBeGreaterThan(20);
  });
});

describe("import_model", () => {
  it("validates the path, sends REPAIR + MILLIMETERS, and returns the new model", async () => {
    let scenes = 0;
    const { app, home, calls } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { id: "default", models: scenes++ === 0 ? [] : [{ id: "m1" }] }),
      "POST /scene/default/import-model/": (_r, _b, res) => json(res, 202, { operationId: "op" }),
      "GET /operations/op/": (_r, _b, res) => json(res, 200, { status: "SUCCEEDED", progress: 1, result: { id: "m1" } }),
    });
    const stl = join(home, "part.stl");
    writeFileSync(stl, "");
    const out = await callTool(app, "import_model", { file: stl }, noProgress);
    expect(out).toEqual({ id: "m1" });
    const body = JSON.parse(calls.find((c) => c.path.endsWith("import-model/"))!.body);
    expect(body).toMatchObject({ file: stl, repair_behavior: "REPAIR", units: "MILLIMETERS" });
  });

  it("rejects paths outside the allowlist before any HTTP call", async () => {
    const { app, calls } = await appWith({});
    await expect(callTool(app, "import_model", { file: "/etc/passwd.stl" }, noProgress)).rejects.toThrow(/outside|does not exist/);
    expect(calls).toHaveLength(0);
  });

  it("fails with IMPORT_PRODUCED_EMPTY_SCENE when nothing was added", async () => {
    const { app, home } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { id: "default", models: [] }),
      "POST /scene/default/import-model/": (_r, _b, res) => json(res, 202, { operationId: "op" }),
      "GET /operations/op/": (_r, _b, res) => json(res, 200, { status: "SUCCEEDED", progress: 1, result: {} }),
    });
    const stl = join(home, "part.stl");
    writeFileSync(stl, "");
    const err = await callTool(app, "import_model", { file: stl }, noProgress).catch((e) => e);
    expect(err).toBeInstanceOf(PreFormError);
    expect(err.code).toBe("IMPORT_PRODUCED_EMPTY_SCENE");
  });
});

describe("Wine path mapping", () => {
  it.skipIf(process.platform === "win32")("sends Z: paths for inputs and outputs while validating and collecting locally", async () => {
    let scenes = 0;
    const { app, home, calls } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { id: "default", models: scenes++ === 0 ? [] : [{ id: "m1" }] }),
      "POST /scene/default/import-model/": (_r, _b, res) => json(res, 200, { id: "m1" }),
      "POST /scene/default/save-form/": (_r, _b, res) => json(res, 200, {}),
    }, { pathStyle: "wine", pathMap: [] });
    const stl = join(home, "part.stl");
    writeFileSync(stl, "");
    await callTool(app, "import_model", { file: stl }, noProgress);
    expect(JSON.parse(calls.find((c) => c.path.endsWith("import-model/"))!.body).file).toBe(`Z:${stl}`);
    await callTool(app, "save_form", { file: join(home, "out.form") }, noProgress);
    expect(JSON.parse(calls.find((c) => c.path.endsWith("save-form/"))!.body).file).toBe(`Z:${join(home, "out.form")}`);
  });
  it("rewrites a mounted directory for a containerised PreFormServer", async () => {
    let scenes = 0;
    const { app, home, calls } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { id: "default", models: scenes++ === 0 ? [] : [{ id: "m1" }] }),
      "POST /scene/default/import-model/": (_r, _b, res) => json(res, 200, { id: "m1" }),
    }, { pathStyle: "native" });
    app.config.pathMap = [{ local: home, remote: "Z:/jobs" }]; // the fake home is only known after appWith
    const stl = join(home, "sub", "part.stl");
    mkdirSync(join(home, "sub"));
    writeFileSync(stl, "");
    await callTool(app, "import_model", { file: stl }, noProgress);
    expect(JSON.parse(calls.find((c) => c.path.endsWith("import-model/"))!.body).file).toBe("Z:/jobs/sub/part.stl");
  });
});

describe("ids in request paths", () => {
  it("refuses ids that would point a tool at another endpoint, before any HTTP call", async () => {
    const { app, calls } = await appWith({});
    for (const [name, args] of [
      ["get_scene", { scene_id: "../user" }],
      ["get_scene", { scene_id: ".." }],
      ["get_model", { model_id: "m1/../../../logout" }],
      ["duplicate_model", { model_id: "x", scene_id: "default/print/?" }],
      ["delete_scene", { scene_id: "%2e%2e" }],
      ["get_device", { device_id: "a#b" }],
    ] as const) {
      await expect(callTool(app, name, args, noProgress), name).rejects.toThrow(/plain id/);
    }
    expect(calls).toHaveLength(0);
  });
  it("still accepts the ids PreFormServer hands out", async () => {
    const { app } = await appWith({
      "GET /devices/Form%204/": (_r, _b, res) => json(res, 200, { id: "Form 4" }),
      "GET /scene/3f0c1a52-9d1e-4d0a-8a57-1f6f4f1f0b11/models/%7Bab-12%7D/": (_r, _b, res) => json(res, 200, { id: "ab-12" }),
    });
    await expect(callTool(app, "get_device", { device_id: "Form 4" }, noProgress)).resolves.toEqual({ id: "Form 4" });
    await expect(callTool(app, "get_model", { model_id: "{ab-12}", scene_id: "3f0c1a52-9d1e-4d0a-8a57-1f6f4f1f0b11" }, noProgress)).resolves.toEqual({ id: "ab-12" });
  });
});

describe("ids that URL parsing would rewrite", () => {
  it("refuses control characters, which would turn an id into a parent-directory step", async () => {
    const { app, calls } = await appWith({});
    for (const model_id of [".\t.", ".\n.", "a\rb", "\u0000"]) {
      await expect(callTool(app, "delete_model", { model_id, scene_id: "s" }, noProgress), JSON.stringify(model_id)).rejects.toThrow(/plain id/);
    }
    await expect(callTool(app, "get_device", { device_id: ".\t." }, noProgress)).rejects.toThrow(/plain id/);
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });
});

describe("create_scene", () => {
  it("explains INPUT_ERROR in terms of list_materials", async () => {
    const { app } = await appWith({ "POST /scene/": (_r, _b, res) => json(res, 400, { error: { code: "INPUT_ERROR", message: "Scene type not supported" } }) });
    await expect(callTool(app, "create_scene", { machine_type: "FORM-4-0", material_code: "X", layer_thickness_mm: 0.05 }, noProgress)).rejects.toThrow(/list_materials/);
  });
  it("leaves the print setting to PreFormServer unless one is given", async () => {
    const { app, calls } = await appWith({ "POST /scene/": (_r, _b, res) => json(res, 200, { id: "s" }) });
    await callTool(app, "create_scene", { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.05 }, noProgress);
    await callTool(app, "create_scene", { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.05, print_setting: "SUPPORTSV2" }, noProgress);
    expect(calls.filter((c) => c.method === "POST").map((c) => JSON.parse(c.body))).toEqual([
      { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.05 }, // "DEFAULT" does not exist for this combination
      { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.05, print_setting: "SUPPORTSV2" },
    ]);
  });
  it("requires either fps_file or the full triple", async () => {
    const { app } = await appWith({});
    await expect(callTool(app, "create_scene", { machine_type: "FORM-4-0" }, noProgress)).rejects.toThrow(/fps_file/);
  });
});

describe("the scene a call acts on when scene_id is left out", () => {
  const routes = {
    "POST /scene/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => json(res, 200, { id: "made" }),
    "GET /scene/made/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => json(res, 200, { id: "made", models: [] }),
    "GET /scene/default/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => json(res, 200, { id: "builtin", models: [] }),
    "GET /scene/other/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => json(res, 200, { id: "other", models: [] }),
    "DELETE /scene/made/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => { res.writeHead(204); res.end(); },
  };
  const create = { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.1 };
  const sceneOf = async (app: AppContext, args: object = {}) => ((await callTool(app, "get_scene", args, noProgress)) as { id: string }).id;

  it("is the scene create_scene returned, not PreFormServer's built-in default", async () => {
    const { app } = await appWith(routes);
    expect(await sceneOf(app)).toBe("builtin"); // nothing created yet
    await callTool(app, "create_scene", create, noProgress);
    expect(await sceneOf(app)).toBe("made");
    expect(await sceneOf(app, { scene_id: "default" })).toBe("made");
    expect(await sceneOf(app, { scene_id: "other" })).toBe("other"); // an explicit id always wins
  });
  it("is forgotten when that scene is deleted", async () => {
    const { app } = await appWith(routes);
    await callTool(app, "create_scene", create, noProgress);
    await callTool(app, "delete_scene", { scene_id: "made" }, noProgress);
    expect(await sceneOf(app)).toBe("builtin");
  });
  it("says so when that scene is gone, as after a PreFormServer restart", async () => {
    const { app } = await appWith({ ...routes, "GET /scene/made/": (_r, _b, res) => json(res, 400, { error: { code: "OPERATION_FAILED", message: "No such scene" } }) });
    await callTool(app, "create_scene", create, noProgress);
    await expect(sceneOf(app)).rejects.toThrow(/SCENE_GONE.*create_scene/);
    await expect(sceneOf(app, { scene_id: "made" })).rejects.toThrow(/No such scene/); // an id the caller chose is reported as is
  });
});

describe("update_scene", () => {
  const scene = { id: "s", scene_settings: { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: "0.1", print_setting: "DEFAULT" } };
  const routes = (put: Parameters<typeof json>[2], status = 200) => ({
    "GET /scene/s/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => json(res, 200, scene),
    "PUT /scene/s/": (_r: unknown, _b: string, res: Parameters<typeof json>[0]) => json(res, status, put),
  });
  it("sends the whole combination, filling what was left out from the scene", async () => {
    const { app, calls } = await appWith(routes(scene));
    await callTool(app, "update_scene", { scene_id: "s", layer_thickness_mm: 0.05 }, noProgress);
    await callTool(app, "update_scene", { scene_id: "s", print_setting: "SUPPORTSV2" }, noProgress);
    expect(calls.filter((c) => c.method === "PUT").map((c) => JSON.parse(c.body))).toEqual([
      { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: 0.05 }, // the old print setting is not carried over
      { machine_type: "FORM-4-0", material_code: "FLGPBK05", layer_thickness_mm: "0.1", print_setting: "SUPPORTSV2" },
    ]);
  });
  it("explains a combination PreForm does not offer, and refuses an empty update", async () => {
    const { app } = await appWith(routes({ error: { code: "INPUT_ERROR", message: "Scene type not supported" } }, 400));
    await expect(callTool(app, "update_scene", { scene_id: "s", machine_type: "FS30-1-0" }, noProgress)).rejects.toThrow(/machine_type=FS30-1-0 material_code=FLGPBK05.*list_materials/);
    await expect(callTool(app, "update_scene", { scene_id: "s" }, noProgress)).rejects.toThrow(/Nothing to update/);
  });
});

describe("pack_and_cage", () => {
  it("sends packing_type as the plain value PreFormServer expects", async () => {
    const { app, calls } = await appWith({ "POST /scene/pack-and-cage/": (_r, _b, res) => json(res, 200, { id: "s" }) });
    await callTool(app, "pack_and_cage", { cage_label: "A1", packing_type: "PACK_HEIGHT", model_spacing_mm: 3 }, noProgress);
    expect(JSON.parse(calls.find((c) => c.method === "POST")!.body)).toEqual({ models: "ALL", cage_label: "A1", model_spacing_mm: 3, packing_type: "PACK_HEIGHT" });
  });
});

describe("get_user", () => {
  it("says nobody is logged in instead of passing on an empty 404", async () => {
    const { app } = await appWith({ "GET /user/": (_r, _b, res) => { res.writeHead(404); res.end(); } });
    await expect(callTool(app, "get_user", {}, noProgress)).rejects.toThrow(/NOT_LOGGED_IN/);
    await expect(app.client.get("/scene/x/models/y/")).rejects.toThrow(/NOT_FOUND|Not Found/);
  });
});

describe("auto_add_drain_holes", () => {
  it("uses cup detection, normalizes {id} keys and only drills cupped models", async () => {
    const { app, calls } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { models: [
        { id: "m1", bounding_box: { min_corner: { x: -5, y: -5, z: 0 }, max_corner: { x: 5, y: 5, z: 10 } } },
        { id: "m2", bounding_box: {} },
      ] }),
      "GET /scene/default/cup-detection/": (_r, _b, res) => json(res, 200, { per_model_results: { "{m1}": { cup_count: 2 }, "{m2}": { cup_count: 0 } } }),
      "POST /scene/default/add-drain-holes/": (_r, _b, res) => json(res, 200, { warnings: [], infos: [] }),
    });
    const out = (await callTool(app, "auto_add_drain_holes", {}, noProgress)) as { results: { status: string; holes_requested?: number }[] };
    expect(out.results[0]).toMatchObject({ status: "added", holes_requested: 2 });
    expect(out.results[1]).toMatchObject({ status: "skipped" });
    expect(calls.filter((c) => c.path.endsWith("add-drain-holes/"))).toHaveLength(1);
  });
});

describe("login", () => {
  it("refuses without env credentials", async () => {
    const { app } = await appWith({});
    await expect(callTool(app, "login", {}, noProgress)).rejects.toThrow(/No Formlabs credentials/);
  });
  it("refuses a non-loopback server", async () => {
    const { app } = await appWith({}, { baseUrl: "http://10.0.0.9:44388", credentials: { username: "u", password: "p" } });
    await expect(callTool(app, "login", {}, noProgress)).rejects.toThrow(/non-local/);
  });
  it("sends env credentials and returns no tokens", async () => {
    const { app, calls } = await appWith({
      "POST /login/": (_r, _b, res) => json(res, 200, { access_token: "SECRET", refresh_token: "S2" }),
      "GET /user/": (_r, _b, res) => json(res, 200, { username: "me", email: "me@x" }),
    }, { credentials: { username: "me@x", password: "hunter2" } });
    const out = await callTool(app, "login", {}, noProgress);
    expect(JSON.stringify(out)).not.toContain("SECRET");
    expect(out).toEqual({ status: "logged_in", username: "me", email: "me@x" });
    expect(calls.find((c) => c.path === "/login/")?.body).toContain("hunter2");
  });
});

describe("save_form / save_screenshot", () => {
  it("validates extensions and uses async operations", async () => {
    const { app, home, calls } = await appWith({
      "POST /scene/default/save-form/": (_r, _b, res) => json(res, 202, { operationId: "op" }),
      "GET /operations/op/": (_r, _b, res) => json(res, 200, { status: "SUCCEEDED", progress: 1, result: null }),
    });
    await expect(callTool(app, "save_form", { file: join(home, "job.sh") }, noProgress)).rejects.toThrow(/must end in/);
    const out = await callTool(app, "save_form", { file: join(home, "job.form") }, noProgress);
    expect(out).toMatchObject({ status: "saved" });
    expect(calls.filter((c) => c.path.endsWith("save-form/"))).toHaveLength(1);
  });
});

describe("export_models / send_models_to_scene (v1 routes)", () => {
  const SCENE = "0c6b02e4-c281-4200-b004-64758799fa9c";
  const OTHER = "4c012427-b852-4a45-b644-a6d2f78210f5";
  const MODEL_ID = "34401516-657c-466e-a275-99690c191003";

  it("resolves the default scene to its uuid, sends the folder and returns local file paths", async () => {
    let sent: Record<string, unknown> = {};
    const { app, home, calls } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { id: SCENE, models: [] }),
      [`GET /scene/${SCENE}/`]: (_r, _b, res) => json(res, 200, { id: SCENE, models: [{ id: MODEL_ID }] }),
      "POST /v1/scene/model/export/": (_r, b, res) => {
        sent = JSON.parse(b);
        json(res, 200, { exported_files: [`${String(sent["folder_path"])}/${MODEL_ID}_v2.stl`] });
      },
    });
    const dir = join(home, "exports");
    mkdirSync(dir);
    const out = await callTool(app, "export_models", { folder: dir, filename_postfix: "_v2", export_mode: "CANONICAL_MODEL" }, noProgress);
    expect(sent).toEqual({ scene_id: SCENE, folder_path: dir, filename_postfix: "_v2", export_mode: "CANONICAL_MODEL" });
    expect(out).toEqual({ status: "exported", files: [join(dir, `${MODEL_ID}_v2.stl`)] });
    expect(calls.map((c) => c.path).filter((p) => p !== "/")).toEqual(["/scene/default/", `/scene/${SCENE}/`, "/v1/scene/model/export/"]);
  });

  it("checks the folder and the postfix before any HTTP call", async () => {
    const { app, home, calls } = await appWith({});
    await expect(callTool(app, "export_models", { folder: join(home, "missing") }, noProgress)).rejects.toThrow(/not a directory/);
    await expect(callTool(app, "export_models", { folder: home, filename_postfix: "/../x" }, noProgress)).rejects.toThrow(/filename_postfix/);
    expect(calls).toHaveLength(0);
  });

  it("refuses an exported path outside the folder, or a file name it did not expect", async () => {
    let files: string[] = [];
    const { app, home } = await appWith({
      "POST /v1/scene/model/export/": (_r, _b, res) => json(res, 200, { exported_files: files }),
    });
    files = ["/etc/evil.stl"];
    await expect(callTool(app, "export_models", { folder: home, scene_id: SCENE, model_ids: [MODEL_ID] }, noProgress)).rejects.toThrow(/outside the export directory/);
    files = [join(home, "other.stl")];
    await expect(callTool(app, "export_models", { folder: home, scene_id: SCENE, model_ids: [MODEL_ID] }, noProgress)).rejects.toThrow(/unexpected names: other\.stl/);
  });

  it.skipIf(process.platform === "win32")("refuses before exporting when an expected file name is a symlink out of the allowed roots", async () => {
    const { app, home, calls } = await appWith({});
    const outside = tmp();
    writeFileSync(join(outside, "authorized_keys.stl"), "");
    symlinkSync(join(outside, "authorized_keys.stl"), join(home, `${MODEL_ID}.stl`));
    await expect(callTool(app, "export_models", { folder: home, scene_id: SCENE, model_ids: [MODEL_ID] }, noProgress)).rejects.toThrow(/outside the allowed/);
    symlinkSync(join(outside, "authorized_keys.stl"), join(home, `${SCENE}_all.stl`));
    await expect(callTool(app, "export_models", { folder: home, scene_id: SCENE, single_file: true, filename_postfix: "_all" }, noProgress)).rejects.toThrow(/outside the allowed/);
    expect(calls.filter((c) => c.path.startsWith("/v1/"))).toHaveLength(0);
  });

  it("moves models between scenes and passes warnings through", async () => {
    let sent: unknown;
    const result = { modified_model_ids: [MODEL_ID], warnings: [{ code: "SUPPORTS_CLEARED", model_id: MODEL_ID }] };
    const { app } = await appWith({
      "GET /scene/default/": (_r, _b, res) => json(res, 200, { id: SCENE }),
      "POST /v1/scene/model/send-to-scene/": (_r, b, res) => { sent = JSON.parse(b); json(res, 200, result); },
    });
    expect(await callTool(app, "send_models_to_scene", { model_ids: [MODEL_ID], target_scene_id: OTHER }, noProgress)).toEqual(result);
    expect(sent).toEqual({ scene_id: SCENE, target_scene_id: OTHER, model_ids: [MODEL_ID] });
    await expect(callTool(app, "send_models_to_scene", { model_ids: [], target_scene_id: OTHER }, noProgress)).rejects.toThrow(/model_ids/);
  });
});

describe("list_materials", () => {
  it("filters by machine type", async () => {
    const { app } = await appWith({ "GET /list-materials/": (_r, _b, res) => json(res, 200, { printer_types: [
      { label: "Form 4", supported_machine_type_ids: ["FORM-4-0"], materials: [] },
      { label: "Fuse 1+", supported_machine_type_ids: ["FS30-1-0"], materials: [] },
    ] }) });
    const out = (await callTool(app, "list_materials", { machine_type: "form-4-0" }, noProgress)) as { printer_types: { label: string }[] };
    expect(out.printer_types.map((p) => p.label)).toEqual(["Form 4"]);
  });

  it("returns an index without settings unless a filter is given, and narrows by material", async () => {
    const setting = (machine_type: string, material_code: string) => ({ label: "0.100 mm", scene_settings: { machine_type, material_code, layer_thickness_mm: 0.1, print_setting: "DEFAULT" } });
    const { app } = await appWith({ "GET /list-materials/": (_r, _b, res) => json(res, 200, { printer_types: [
      { label: "Form 4", supported_machine_type_ids: ["FORM-4-0"], materials: [
        { label: "Black V5", description: "matte", material_settings: [setting("FORM-4-0", "FLGPBK05")] },
        { label: "Grey V5", description: "grey", material_settings: [setting("FORM-4-0", "FLGPGR05")] },
      ] },
      { label: "Fuse 1+", supported_machine_type_ids: ["FS30-1-0"], materials: [{ label: "Nylon 12", material_settings: [setting("FS30-1-0", "FLP12G01")] }] },
      { label: "Fuse X1", supported_machine_type_ids: ["FUSX-1-0"], materials: [] },
    ] }) });
    const index = (await callTool(app, "list_materials", {}, noProgress)) as { printer_types: unknown[]; note: string };
    expect(index.printer_types.slice(0, 2)).toEqual([
      { label: "Form 4", machine_types: ["FORM-4-0"], materials: [{ label: "Black V5", material_codes: ["FLGPBK05"] }, { label: "Grey V5", material_codes: ["FLGPGR05"] }] },
      { label: "Fuse 1+", machine_types: ["FS30-1-0"], materials: [{ label: "Nylon 12", material_codes: ["FLP12G01"] }] },
    ]);
    expect(index.note).toContain("machine_type");
    type Full = { printer_types: { label: string; materials: { label: string; material_settings: unknown[] }[] }[] };
    const byName = (await callTool(app, "list_materials", { machine_type: "FORM-4-0", material: "black" }, noProgress)) as Full;
    expect(byName.printer_types).toHaveLength(1);
    expect(byName.printer_types[0]!.materials.map((m) => m.label)).toEqual(["Black V5"]);
    expect(byName.printer_types[0]!.materials[0]!.material_settings).toHaveLength(1);
    const byCode = (await callTool(app, "list_materials", { material: "flp12" }, noProgress)) as Full;
    expect(byCode.printer_types.map((p) => p.label)).toEqual(["Fuse 1+"]);
  });

  it("adds the Fuse X1 while PreFormServer leaves it out of the list", async () => {
    const { app } = await appWith({ "GET /list-materials/": (_r, _b, res) => json(res, 200, { printer_types: [
      { label: "Fuse 1+", supported_machine_type_ids: ["FS30-1-0"], materials: [] },
    ] }) });
    const types = (await callTool(app, "list_printer_types", {}, noProgress)) as { label: string; machine_types: string[]; unlisted?: string }[];
    expect(types.map((p) => p.label)).toEqual(["Fuse 1+", "Fuse X1"]);
    expect(types[1]).toMatchObject({ machine_types: ["FUSX-1-0"], unlisted: expect.stringContaining("list-materials") });
    const mats = (await callTool(app, "list_materials", { machine_type: "fusx-1-0" }, noProgress)) as { printer_types: { materials: { material_settings: { scene_settings: Record<string, unknown> }[] }[] }[] };
    expect(mats.printer_types[0]!.materials[0]!.material_settings[0]!.scene_settings).toEqual({ layer_thickness_mm: 0.11, machine_type: "FUSX-1-0", material_code: "FLP12G01", print_setting: "DEFAULT" });
  });

  it("does not duplicate a family the server already lists", async () => {
    const { app } = await appWith({ "GET /list-materials/": (_r, _b, res) => json(res, 200, { printer_types: [
      { label: "Fuse X1", supported_machine_type_ids: ["FUSX-1-0"], materials: [] },
    ] }) });
    const types = (await callTool(app, "list_printer_types", {}, noProgress)) as { label: string; unlisted?: string }[];
    expect(types).toHaveLength(1);
    expect(types[0]!.unlisted).toBeUndefined();
  });
});

describe("preform_status", () => {
  it("reports what is installed and configured without needing PreFormServer", async () => {
    const { app } = await appWith({});
    const out = (await callTool(app, "preform_status", {}, noProgress)) as Record<string, unknown>;
    expect(out).toMatchObject({ installed: false, mode: "local" });
    expect(out["download_page"]).toContain("formlabs.com");
    expect(out["hint"]).toContain("install_preform_server");
  });
  it("does not suggest installing here when PreFormServer runs elsewhere", async () => {
    for (const env of [{ PREFORM_SERVER_URL: "http://127.0.0.1:44388" }, { PREFORM_SPAWN: "0" }]) {
      const { app } = await appWith({}, { env });
      const out = (await callTool(app, "preform_status", {}, noProgress)) as { hint: string };
      expect(out.hint, JSON.stringify(env)).toMatch(/already running/);
      expect(out.hint).not.toContain("install_preform_server");
    }
    const { app } = await appWith({}, { remote: { host: "me@mini", port: 22, spawn: true } });
    expect(((await callTool(app, "preform_status", {}, noProgress)) as { hint: string }).hint).toMatch(/me@mini over ssh/);
  });
});

describe("app lifecycle", () => {
  it("exposes the config and a client", async () => {
    const { app } = await appWith({});
    const a: AppContext = app;
    expect(a.config.allowedPaths).toHaveLength(1);
    expect(a.client).toBeTruthy();
  });
});

describe("tool profiles", () => {
  const all = tools.map((t) => t.name);
  const names = (cfg: Parameters<typeof enabledTools>[0]) => enabledTools(cfg).map((t) => t.name);

  it("exposes every tool by default", () => {
    expect(names(makeConfig())).toEqual(all);
  });

  it("prep drops printing and the account, keeps prep and save", () => {
    const n = names(makeConfig({ toolProfile: "prep" }));
    for (const off of ["print_to_printer", "login", "logout"]) expect(n).not.toContain(off);
    for (const on of ["import_model", "auto_support", "get_print_validation", "save_form", "list_devices"]) expect(n).toContain(on);
  });

  it("read keeps only read-only tools", () => {
    const exposed = enabledTools(makeConfig({ toolProfile: "read" }));
    expect(exposed.length).toBeGreaterThan(5);
    for (const t of exposed) expect(t.annotations.readOnlyHint, t.name).toBe(true);
    expect(exposed.map((t) => t.name)).not.toContain("create_scene");
  });

  it("removes FORMLABS_DISABLED_TOOLS on top and rejects unknown names", () => {
    const n = names(makeConfig({ disabledTools: ["delete_scene", "install_preform_server"] }));
    expect(n).not.toContain("delete_scene");
    expect(n).not.toContain("install_preform_server");
    expect(n.length).toBe(all.length - 2);
    expect(() => enabledTools(makeConfig({ disabledTools: ["print_to_printr"] }))).toThrow(/print_to_printr/);
  });

  it("server instructions follow the exposed tools", () => {
    expect(instructions(new Set(all))).toMatch(/confirm with the user before print_to_printer/);
    expect(instructions(new Set(names(makeConfig({ toolProfile: "prep" }))))).toMatch(/print_to_printer is disabled/);
    expect(instructions(new Set(names(makeConfig({ toolProfile: "read" }))))).toMatch(/cannot change scenes/);
  });
});

describe("print_to_printer allowlist", () => {
  it("refuses printers outside FORMLABS_ALLOWED_PRINTERS before contacting PreFormServer", async () => {
    const { app, calls } = await appWith({ "POST /scene/default/print/": (_q, _b, res) => json(res, 200, { job_id: "j1" }) }, { allowedPrinters: ["Form 4"] });
    await expect(callTool(app, "print_to_printer", { printer: "Fuse-Loud-Otter", job_name: "x" }, noProgress)).rejects.toThrow(/PRINTER_NOT_ALLOWED/);
    expect(calls).toEqual([]);
  });

  it("accepts a listed printer case-insensitively", async () => {
    const { app, calls } = await appWith({ "POST /scene/default/print/": (_q, _b, res) => json(res, 200, { job_id: "j1" }) }, { allowedPrinters: ["Form 4"] });
    await callTool(app, "print_to_printer", { printer: "form 4 ", job_name: "x" }, noProgress).catch(() => {});
    expect(calls.map((c) => c.path)).toContain("/scene/default/print/");
  });
});
