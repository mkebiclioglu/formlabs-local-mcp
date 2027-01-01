# formlabs-local-mcp

[![npm version](https://img.shields.io/npm/v/formlabs-local-mcp)](https://www.npmjs.com/package/formlabs-local-mcp)
[![Monthly npm downloads](https://img.shields.io/npm/dm/formlabs-local-mcp)](https://www.npmjs.com/package/formlabs-local-mcp)

Use PreForm from Claude Desktop, Cursor, Claude Code, or another MCP client. Orient a model, add supports, estimate print time, and save a `.form` file without connecting a printer.

[Interactive demo](https://mkebiclioglu.github.io/formlabs-claude-skills/) · [Server reference](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md) · [npm package](https://www.npmjs.com/package/formlabs-local-mcp)

**Using the [Claude Code plugin](https://github.com/mkebiclioglu/formlabs-claude-skills)?** It already registers this server. Run `/formlabs:setup` in Claude Code.

## Install the standalone server

You’ll need Node.js 20 or later. On Linux, [choose a setup first](#linux). Check for PreFormServer, the headless version of PreForm.

```bash
npx -y formlabs-local-mcp@1.2.1 doctor
```

If it’s missing, run `npx -y formlabs-local-mcp@1.2.1 install-preform`.

### Connect one client

For Claude Desktop, Cursor, or another client that uses `mcpServers`, add the `formlabs` entry to your existing configuration.

```json
{
  "mcpServers": {
    "formlabs": {
      "command": "npx",
      "args": ["-y", "formlabs-local-mcp@1.2.1"],
      "env": { "FORMLABS_TOOLS": "prep" }
    }
  }
}
```

For standalone Claude Code, run this in a terminal instead.

```bash
claude mcp add --scope user --env FORMLABS_TOOLS=prep --transport stdio formlabs -- npx -y formlabs-local-mcp@1.2.1
```

Both examples use **prep mode**, which disables uploads and account login/logout. Omitting `FORMLABS_TOOLS` enables all tools by default.

### Save your first job

Restart the client and ask it to run `health_check`. Once it returns the PreFormServer version, try this prompt with your own absolute file path.

> Prepare `/Users/me/parts/bracket.stl` for a Form 4 in Tough 2000. Orient it, add supports, and check for warnings. Estimate print time and resin use. Save the .form file and a PNG preview beside the STL.

## Configuration

By default, files must be under your home directory and outside hidden folders. Use `FORMLABS_ALLOWED_PATHS` to limit access to a project folder. Restart the client after changing settings.

[Environment variables](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md#configuration) · [Commands](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md#commands) · [Tools](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md#tools) · [Version compatibility](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md#version-compatibility)

## Linux

Use [preform-linux](https://github.com/mkebiclioglu/preform-linux) for a headless container, run Wine locally, or connect to a remote host over SSH. See the [Linux setup guide](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md#linux).

## Security

PreFormServer listens on all network interfaces without authentication. Block inbound access to its port (default `44388`) with your firewall. Review [printer and file permissions](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/docs/reference.md#security) before enabling uploads.

[Contributing](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/CONTRIBUTING.md) · [Discussions](https://github.com/mkebiclioglu/formlabs-local-mcp/discussions) · [Report a vulnerability](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/SECURITY.md)

[MIT](https://github.com/mkebiclioglu/formlabs-local-mcp/blob/main/LICENSE) · Independent project, unaffiliated with Formlabs Inc. The [Formlabs API License Agreement](https://formlabs.com/legal/formlabs-api-license-agreement/) covers the API.
