/**
 * MCP wiring: registers every tool from ./tools.ts on an McpServer and serves
 * it over stdio. Progress is forwarded as notifications/progress when the
 * client supplied a progress token.
 */

import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createRequire } from "node:module";
import type { AppContext } from "./app.js";
import { PathNotAllowed } from "./paths.js";
import { PreFormError } from "./client.js";
import { enabledTools, runTool, type ToolCtx } from "./tools.js";

const require = createRequire(import.meta.url);
export const VERSION: string = (require("../package.json") as { version: string }).version;

const BASE_INSTRUCTIONS =
  "Prepares and sends 3D print jobs through a local Formlabs PreFormServer. " +
  "Typical flow: create_scene -> import_model -> auto_orient -> auto_support -> auto_layout (SLA) or auto_pack (SLS) -> " +
  "get_print_validation -> estimate_print_time -> save_form or print_to_printer. " +
  "Tools act on the scene create_scene or load_form last returned unless you pass another scene_id. " +
  "File paths must be absolute and live under the user's home directory. " +
  "If health_check reports PreFormServer is not installed, ask the user and then call install_preform_server. ";

/** Server instructions, worded for the tools this configuration actually exposes. */
export function instructions(names: ReadonlySet<string>): string {
  if (!names.has("create_scene")) {
    return "Inspects a local Formlabs PreFormServer read-only: scenes, models, printers, materials and print estimates. " +
      "This configuration cannot change scenes, write files or print; say so if the user asks for that.";
  }
  if (names.has("print_to_printer")) return BASE_INSTRUCTIONS + "Always confirm with the user before print_to_printer.";
  return BASE_INSTRUCTIONS + "print_to_printer is disabled in this configuration: finish with save_form and tell the user the job is ready to print from PreForm.";
}

function progressReporter(ctx: ServerContext): ToolCtx["progress"] {
  const token = ctx.mcpReq._meta?.progressToken;
  let last = -1;
  return async (fraction, message) => {
    if (token === undefined) return;
    const value = Math.max(0, Math.min(100, Math.round(fraction * 100)));
    if (value <= last) return; // progress must increase for the same token
    last = value;
    try {
      await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: value, total: 100, message } });
    } catch {
      /* clients without progress support must never break a call */
    }
  };
}

function errorText(err: unknown): string {
  if (err instanceof PreFormError) return `${err.code ?? "error"}: ${err.detail}`;
  if (err instanceof PathNotAllowed) return `PATH_NOT_ALLOWED: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function createMcpServer(app: AppContext): McpServer {
  const exposed = enabledTools(app.config);
  const names = new Set(exposed.map((t) => t.name));
  const server = new McpServer({ name: "formlabs", version: VERSION }, { instructions: instructions(names), capabilities: { tools: {} } });
  for (const t of exposed) {
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: t.input, annotations: t.annotations },
      async (args, ctx) => {
        try {
          const result = await runTool(app, t, args, { progress: progressReporter(ctx), signal: ctx.mcpReq.signal });
          // Compact: the reader is a model, and indentation nearly doubles the size of the larger results.
          return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
        } catch (err) {
          const text = errorText(err);
          app.log(`[tool:${t.name}] ${text}`);
          return { isError: true, content: [{ type: "text", text }] };
        }
      },
    );
  }
  return server;
}

export async function serve(app: AppContext): Promise<void> {
  const server = createMcpServer(app);
  const transport = new StdioServerTransport();
  const shutdown = async () => {
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  transport.onclose = () => void shutdown();
  await server.connect(transport);
  app.log(`formlabs-local-mcp ${VERSION} ready (${JSON.stringify(app.config.summary())})`);
}
