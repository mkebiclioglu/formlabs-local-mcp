# formlabs-local-mcp

Connect Claude Code, Claude Desktop, Cursor or another [MCP](https://modelcontextprotocol.io) client to the Formlabs Local API. Use PreForm to orient a model, add supports, estimate print time and save a `.form` file. You can try the full preparation workflow without a printer.

[Interactive demo](https://mkebiclioglu.github.io/formlabs-claude-skills/) · [Client guide](https://mkebiclioglu.github.io/formlabs-claude-skills/docs.html) · [npm package](https://www.npmjs.com/package/formlabs-local-mcp)

## Choose a setup

- **Claude Code with guided workflows** — Install the [Formlabs plugin](https://github.com/mkebiclioglu/formlabs-claude-skills). It includes this server and adds setup, prep and print commands. Skip the separate registration below.
- **Standalone MCP server** — Use the steps below for a client that supports local stdio servers.
- **Linux or a remote machine** — Read the [Linux instructions](#linux) for Docker, Wine and SSH options.

## Install the standalone server

You’ll need Node.js 20 or later and access to PreFormServer, the headless version of PreForm. The MCP client launches the Node.js process. PreFormServer handles the model files.

### 1. Check PreFormServer

```bash
npx -y formlabs-local-mcp@1.1.3 doctor
```

On a Mac, the server detects `/Applications/PreFormServer.app`. If you need a local installation, the following command downloads PreFormServer from Formlabs, checks the signature and installs it in your user directory.

```bash
npx -y formlabs-local-mcp@1.1.3 install-preform
```

### 2. Register one client

For Claude Code, run this command in a terminal.

```bash
claude mcp add --scope user --env FORMLABS_TOOLS=prep --transport stdio formlabs -- npx -y formlabs-local-mcp@1.1.3
```

For a client that uses `mcpServers`, merge the `formlabs` entry into its configuration.

```json
{
  "mcpServers": {
    "formlabs": {
      "command": "npx",
      "args": ["-y", "formlabs-local-mcp@1.1.3"],
      "env": { "FORMLABS_TOOLS": "prep" }
    }
  }
}
```

Both examples start in **prep mode**, which removes the printer upload and account login/logout tools. The default without this setting is `all`. See [Security](#security) before enabling uploads.

### 3. Save a job

Restart the client and ask it to call `health_check`. Look for the PreFormServer version. Then try this with an existing model under your home directory. Substitute your own absolute path.

> Import `/Users/me/parts/bracket.stl` for a Form 4 in Black V5. Orient the part, add supports and lay it out. Report validation warnings and the estimated print time. Save `bracket.form` and a PNG preview next to the STL.

Open the saved job in PreForm to review the supports. If a path is rejected, check `FORMLABS_ALLOWED_PATHS` and avoid hidden directories. If the service is unreachable, run `doctor` again and check the executable, host and port in [Configuration](#configuration).

[![A bracket oriented and supported for the Form 4](https://mkebiclioglu.github.io/formlabs-claude-skills/demo/x-end-idler.png)](https://mkebiclioglu.github.io/formlabs-claude-skills/)

## Commands

| Command | What it does |
|---|---|
| `formlabs-local-mcp` | Serve MCP over stdio (what MCP clients run). |
| `formlabs-local-mcp install-preform` | Download, verify and install the latest PreFormServer. No-op when up to date; `--force` reinstalls. |
| `formlabs-local-mcp doctor` | Show what is installed, which mode is active, and whether Formlabs has a newer release. |

## Tools

| Area | Tools |
|---|---|
| Setup | `preform_status`, `install_preform_server`, `health_check` |
| Scenes | `create_scene`, `list_scenes`, `get_scene`, `update_scene`, `delete_scene`, `load_form` |
| Models | `import_model`, `get_model`, `update_model`, `duplicate_model`, `replace_model`, `delete_model`, `send_models_to_scene` |
| Prep | `auto_orient`, `auto_support`, `auto_layout`, `fill_build_platform` (SLA), `auto_pack`, `fill_build_chamber`, `pack_and_cage` (SLS), `hollow_model`, `label_model` |
| Drain holes | `auto_add_drain_holes`, `add_drain_holes` |
| Analysis | `get_print_validation`, `detect_cups`, `detect_minima`, `detect_supportedness`, `detect_thin_walls`, `get_interferences`, `estimate_print_time` |
| Export | `save_form`, `save_screenshot`, `save_fps_file`, `export_models` (STL) |
| Printers | `list_devices`, `get_device`, `discover_devices`, `print_to_printer` |
| Materials | `list_printer_types`, `list_materials` |
| Account | `login`, `logout`, `get_user` |

### Working with scenes

`create_scene` and `load_form` set the active scene for the session. Pass `scene_id` explicitly when switching between jobs. Filter `list_materials` by `machine_type` or `material` to get full print settings. Without a filter it returns a list of names and codes.

PreFormServer runs the geometry algorithms. The model chooses the tools and settings. Review `get_print_validation`, `get_interferences` and `detect_supportedness` before printing.

To rehearse an upload, enable `FORMLABS_TOOLS=all` and set `FORMLABS_ALLOWED_PRINTERS=Form 4`. Restart the client and verify the device has `connection_type: VIRTUAL` in `list_devices`. Use that virtual destination for `print_to_printer`. MCP annotations are hints to the client. The server enforces the tool and printer lists.

### Version compatibility

- This release tracks Formlabs Local API **1.0.0-alpha.2** (PreFormServer 3.66.0).
- `export_models` and `send_models_to_scene` require 3.65.0 or later. The first exports meshes without supports. The second implements Send to Build.
- On 3.63, the server adds the missing Fuse X1 listing with an `unlisted` note. Version 3.65 lists it directly (`FUSX-1-0`, `FLP12G01`, 0.11 mm).
- The installer selects the Apple Silicon build on arm64 Macs when available and falls back to Intel for older releases.

## Configuration

Set environment variables on the MCP server entry. Restart the client after changing them.

| Variable | Default | Purpose |
|---|---|---|
| `PREFORM_SERVER_PATH` | auto-detected | PreFormServer executable if it lives somewhere unusual. |
| `PREFORM_SERVER_PORT` | `44388` | Port PreFormServer listens on (local port of the tunnel in remote mode). |
| `PREFORM_SERVER_URL` | `http://127.0.0.1:<port>` | Connect to a PreFormServer you run yourself (disables spawning). |
| `PREFORM_SPAWN` | `1` | `0` never starts PreFormServer, only connects. |
| `PREFORM_STARTUP_TIMEOUT` | `120` | Seconds to wait for PreFormServer to come up. |
| `PREFORM_POLL_TIMEOUT` | `600` | Longest one operation (supports, packing, upload) may take. |
| `PREFORM_POLL_INTERVAL` | `1` | Seconds between progress checks on a running operation. |
| `PREFORM_TELEMETRY` | `0` | PreFormServer telemetry is off when spawned; `1` allows it. |
| `PREFORM_LAUNCHER` | `wine` on Linux | Command prefix used to start PreFormServer, e.g. `xvfb-run -a wine`. |
| `PREFORM_SERVER_PATH_STYLE` | `auto` | `wine` writes file paths as Wine's `Z:/...` view of this host; `native` sends them as-is. Auto: `wine` when this server starts PreFormServer through Wine. |
| `PREFORM_PATH_MAP` | unset | `local=remote` pairs, comma separated, for a PreFormServer that mounts your directories elsewhere, e.g. `~/jobs=Z:/jobs` for the preform-linux container. |
| `FORMLABS_ALLOWED_PATHS` | home directory | Directories the model may read from and write to. `:`-separated (`;` on Windows). |
| `FORMLABS_ALLOW_HIDDEN_PATHS` | `0` | Allow paths through dot-directories such as `~/.cache`. |
| `FORMLABS_TOOLS` | `all` | Which tools exist at all: `all`; `prep` (everything except `print_to_printer`, `login`, `logout`); `read` (read-only tools only). |
| `FORMLABS_DISABLED_TOOLS` | unset | Comma-separated tool names to remove on top of the profile, e.g. `delete_scene,delete_model`. An unknown name stops the server. |
| `FORMLABS_ALLOWED_PRINTERS` | any | Comma-separated printer names `print_to_printer` accepts, e.g. `Form 4` to allow only the built-in virtual printer. |
| `FORMLABS_USERNAME`, `FORMLABS_PASSWORD` | unset | Formlabs account for `login` (remote printing, Fleet Control). `FORMLABS_ACCESS_TOKEN` works too. |
| `FORMLABS_ALLOW_REMOTE_LOGIN` | `0` | Permit `login` against a non-loopback `PREFORM_SERVER_URL`. |
| `PREFORM_REMOTE_HOST` | unset | Run PreFormServer on another machine over ssh (see below). |
| `PREFORM_REMOTE_PORT` | `22` | ssh port for the remote host. |
| `PREFORM_REMOTE_SERVER_PORT` | `44388` | Port PreFormServer listens on at the remote host. |
| `PREFORM_REMOTE_SERVER_PATH` | well-known paths | PreFormServer executable on the remote host. |
| `PREFORM_REMOTE_SPAWN` | `1` | `0` only tunnels to a PreFormServer already running remotely. |
| `PREFORM_INSTALL_UNVERIFIED` | `0` | Linux only: accept a download whose Authenticode signature cannot be checked because `osslsigncode` is missing (better: install it). A signature that was checked and failed is always refused. |

On/off settings take `1` or `0` (`true`/`false`, `yes`/`no`, `on`/`off` also work). Any
other value stops the server instead of being guessed at.

## Linux

Formlabs ships PreFormServer for macOS and Windows only. Three ways to use it from Linux,
in the order most people should try them:

**A container running PreFormServer under Wine (recommended for servers and
automation).** [preform-linux](https://github.com/mkebiclioglu/preform-linux) packages
the Windows build with Wine and Xvfb, headless, no GPU, signature-checked at first start,
with printers reached by IP or through a Formlabs account. Point this server at it:

```
PREFORM_SERVER_URL=http://127.0.0.1:44388
PREFORM_SERVER_PATH_STYLE=wine
PREFORM_PATH_MAP=/home/me/preform-linux/jobs=Z:/jobs
```

Files under the mapped directory are sent as `Z:/jobs/...`, which is how PreFormServer
inside the container sees them; keep both input and output files inside that directory.

**Wine on this machine.** `install-preform` fetches the Windows build and verifies its
Authenticode signature with `osslsigncode`; the server then starts it through `wine`
with headless defaults (`QT_OPENGL=software`, no Mono/Gecko prompts) and writes file
paths as `Z:/home/me/...` automatically. Needs Wine **11.5 or newer** from
[WineHQ](https://wiki.winehq.org/Ubuntu) (distro Wine 9.0 cannot load PreFormServer
3.63) and a display: `PREFORM_LAUNCHER="xvfb-run -a wine"` on a headless box. Wine
11.13+ runs it as is; 11.5 to 11.12 need preform-linux's small `dnsapi.dll` shim. LAN
printer discovery by mDNS does not work under Wine; pass a printer's IP to
`discover_devices` and `print_to_printer` instead, or `login` for Fleet Control. A weekly
[CI job](https://github.com/mkebiclioglu/formlabs-local-mcp/actions/workflows/integration.yml)
runs the smoke test this way.

**Remote mode.** Run PreFormServer on a Mac or Linux host and let
the MCP server on Linux drive it over ssh:

```
PREFORM_REMOTE_HOST=me@studio-mac.local
```

One ssh session (keys only, `BatchMode`) forwards a loopback port and starts
PreFormServer on the remote machine, so it stops when the MCP server does. Input
files are copied over with `scp` into a per-session staging folder under the remote
user's home; `.form` files and screenshots are copied back. The remote host needs
PreFormServer installed (run `install-preform` there) and a POSIX shell over ssh
(macOS, Linux): starting PreFormServer and copying files both use it. A Windows
remote host is not supported; with `PREFORM_REMOTE_SPAWN=0` and a PreFormServer you
started there, only the tools that move no files work.

## Security

PreFormServer is a plain-HTTP server with no authentication that reads and writes
files as you. This server keeps that surface small:

- **No network listener of its own.** The MCP server speaks stdio to the client that
  started it. It opens no port; the only port involved is PreFormServer's (see the end
  of this section).
- **Only the tools you allow.** `FORMLABS_TOOLS=prep` removes `print_to_printer`,
  `login` and `logout`, so an agent can prepare and save jobs but cannot upload a job; `FORMLABS_TOOLS=read` leaves only read-only tools. `FORMLABS_DISABLED_TOOLS`
  removes more by name, and `FORMLABS_ALLOWED_PRINTERS` limits `print_to_printer` to
  named printers (`Form 4` alone means the built-in virtual printer only). Removed
  tools are never registered, so no client or prompt can call them. Prompt-level
  rules ("confirm before printing") and annotations are still there, but these
  settings are the ones that hold. A suggested rollout: run `prep` until the workflow
  is trusted, then `all` with `FORMLABS_ALLOWED_PRINTERS=Form 4` to rehearse uploads on
  the virtual printer, then add real printers and keep your client's per-call approval
  on `print_to_printer`.

- **Path guard rails.** Every file path a tool receives must be absolute, resolve
  (symlinks included) to somewhere under `FORMLABS_ALLOWED_PATHS` (default: your
  home directory), avoid hidden directories, and carry the right extension
  (models in, `.form`/`.png`/`.webp`/`.fps` out).
- **Verified installs.** `install_preform_server` only downloads over HTTPS from
  `downloads.formlabs.com` with Formlabs' release path layout, scans the archive
  for path traversal before extracting, and checks the code signature before
  moving anything into place: Developer ID team `KVPE3R79SR` plus notarization on
  macOS, a valid Authenticode signature from Formlabs on Windows, `osslsigncode` on
  Linux. A failed check leaves the previous install untouched.
- **Credentials stay out of the chat.** `login` takes no arguments; it reads
  `FORMLABS_USERNAME` / `FORMLABS_PASSWORD` from the environment and never returns
  tokens to the model. It refuses non-loopback servers unless you opt in.
- **Short-lived server.** When this server starts PreFormServer, it stops the process on exit and disables telemetry by default. Externally managed servers have their own lifecycle.
- **Remote mode** uses ssh keys only, validates the host string so it can never be
  parsed as an ssh option, binds the forward to 127.0.0.1, and sanitizes staged
  file names.
- **Supply chain.** Two runtime dependencies (`@modelcontextprotocol/server`, `zod`),
  locked to exact versions in the published package (`npm-shrinkwrap.json`), so
  `npx formlabs-local-mcp@X.Y.Z` installs the dependency tree that release was
  tested with and nothing newer. SHA-pinned GitHub Actions, Dependabot, CodeQL.
  Releases are published
  from CI with npm provenance and 2FA-only access, so `npm audit signatures` can
  check that what you installed came from a tagged commit here.

One thing this server cannot change: PreFormServer binds to **all network
interfaces** (`*:44388`) and has no option to bind loopback only. On a shared or
untrusted network keep your OS firewall on so other machines cannot reach that port.

## Contributing

```bash
git clone https://github.com/mkebiclioglu/formlabs-local-mcp.git
cd formlabs-local-mcp
npm install
npm test              # unit tests, no PreFormServer needed
npm run typecheck && npm run lint
npm run build
npm run smoke         # end-to-end against a real PreFormServer
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to add
a tool and what CI checks. Share questions and prints in
[Discussions](https://github.com/mkebiclioglu/formlabs-local-mcp/discussions).
Security reports: [SECURITY.md](SECURITY.md).

## License

MIT. The Formlabs API itself is covered by the
[Formlabs API License Agreement](https://formlabs.com/legal/formlabs-api-license-agreement/);
this project only makes HTTP calls to PreFormServer and ships no Formlabs code.
Not affiliated with or endorsed by Formlabs Inc.
