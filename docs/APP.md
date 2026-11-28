# One codebase, three ways to run it

Finance Hub runs as:

1. **The public demo** on GitHub Pages: a static site, made-up data, nothing to install.
2. **The local dashboard** at `http://127.0.0.1:5202`: a real server on your Mac, your real data.
3. **Finance Hub.app**: the same local dashboard in a Mac window you double-click.

The pages, charts and API code are the same in all three. What changes is where the API runs and what database it uses. This note explains how that works, so another project can copy the pattern.

## The trick: the API is a function, not a server

The whole API is one [Hono](https://hono.dev) app built by `createApp(deps)` in `packages/core/src/api/app.ts`. A Hono app is just a function from a `Request` to a `Response`. It doesn't care whether that request came over the network or from inside the page.

Everything the API touches comes in through `deps`:

| `deps` field | Local (server and app) | Public demo |
| --- | --- | --- |
| `db` | SQLite file through Node (`nodeDriver.ts`) | The same SQLite engine compiled to WebAssembly (`sql.js`, `db/wasm.ts`), holding `demo.sqlite` in memory |
| `secrets` | macOS Keychain | An in-memory stand-in |
| `archive` | Raw Plaid responses on disk | An in-memory stand-in |
| `now` | The real clock | Pinned to the demo data's last day, so "this month" is never empty |

Both databases sit behind one small `SqlDriver` interface, so every query and migration is shared.

## How the dashboard reaches the API

The React app makes every call through one function, `api()` in `packages/web/src/api.ts`. Underneath it there's a single switch:

```ts
const send = DEMO
  ? async (path, init) => (await import("./demo.ts")).demoFetch(path, init)
  : (path, init) => fetch(path, init);
```

- **Local:** `fetch("/api/...")` goes to the Node server (`fh serve`). That server also hands out the built dashboard from `packages/web/dist`.
- **Demo:** `demoFetch` builds the same Hono app in the page, on a sql.js database loaded from `demo.sqlite`, and calls `app.fetch(new Request(...))` directly. No network is involved, and edits last until the page is reloaded.

`DEMO` comes from a build flag (`VITE_MODE=demo`), so the local build leaves the demo code out completely and the demo build never contains anything that talks to Plaid. Pages that only make sense locally (linking a bank, importing files) check `status.mode` and explain themselves in the demo.

So the answer to "is the demo static?" is yes. GitHub Pages serves plain files (HTML, JS, a `.wasm` file and `demo.sqlite`, made by `fh demo-db`), and the "backend" runs in the visitor's browser. The local version is not static: it's a real server that syncs from Plaid, writes to your database and keeps secrets in the Keychain. The data layer didn't need rewriting for the demo, just the four `deps` above swapped out.

Builds:

- `npm run build`: the local dashboard.
- `npm run build:demo`: the Pages site. `.github/workflows/pages.yml` runs it on every push to `main`.

## How the Mac app works

Finance Hub.app is about 400 lines of Swift (`packages/server/macos/FinanceHub.swift`). It's a native window containing a `WKWebView`, which is Safari's engine, already part of macOS. The built app is about 600 KB. An Electron app ships its own copy of Chromium and Node and runs to hundreds of MB.

What it does:

1. **On launch:** asks `http://127.0.0.1:5202/api/health` whether the server is already up (for example, started from a terminal). If not, it starts `node fh.js serve` as a child process and writes its output to a log.
2. **Shows the dashboard** once the health check answers. The app adds nothing to the page except one marker, `data-shell="mac"` on `<html>`, so the CSS can behave like an app. For example, the page scroll bar is hidden in the app but not in a browser tab.
3. **Navigation:** stays on `127.0.0.1`. Any other link opens in the default browser. Popups, such as a bank's sign-in during Plaid Link, open in their own small window.
4. **Native parts:** a menu bar (reload, back and forward, zoom, "Open in Browser"), file pickers for imports, alert and confirm dialogs, and an icon drawn in code.
5. **On quit:** stops the server it started. A server started from a terminal is left running.

How it's built (`fh app`, in `packages/server/src/macApp.ts`):

- `swiftc` from the Xcode command line tools compiles the one Swift file. Nothing is downloaded and there's no Xcode project.
- Paths to `node`, `fh.js`, the repo and the data folder go into the bundle's `Info.plist`, so the app doesn't depend on your shell.
- The app is signed ad hoc (`codesign --sign -`) and copied to `~/Applications`.
- `fh install` runs this too. Run `npm run fh -- app` again after pulling changes to rebuild the dashboard and the app.

The server's other jobs don't need the app open:

- launchd runs `fh sync` on a schedule.
- Claude starts the MCP server (`fh mcp`) itself whenever a session needs it.

The app is only a window.

## Why not an Electron app, a Tauri app or a Claude artifact app

- **Electron:** bundles Chromium and Node. It's 100 MB+ for what is, here, a window around a page the system browser engine can already render.
- **Tauri:** also uses the system WebView and would be the next step if the app ever needed auto-update, notarized distribution or Windows. For one person's Mac, one Swift file is less to maintain.
- **A Claude artifact installed as an app:** good for pages whose data lives in Claude (an artifact's own storage, or connectors). An installed artifact can add a menu bar item, hotkeys and local file access, but its code is served from claude.ai. It can't run a local server, keep Plaid's secret in the Keychain, or sync on a schedule while it's closed, and Finance Hub's data must never leave the Mac. It does suit small tools whose data is fine on claude.ai.

## Copying this to another project

1. Put the API behind a `Request → Response` function (Hono, or anything fetch-shaped) with its dependencies passed in.
2. Give the front end a single `send()` and switch it on a build flag.
3. For the static demo, compile the same storage to the browser (sql.js for SQLite) and ship a synthetic database file.
4. For a Mac app, copy `FinanceHub.swift` and `macApp.ts`, then change the port, names and the command it launches.
