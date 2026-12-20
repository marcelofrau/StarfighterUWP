# StarfighterUWP

UWP host for the Starfighter WebGL game (`demo\` at the repo root), made for the Xbox.

| File | Job |
|------|-----|
| `MainPage.xaml.cs` | WebView2 fills the window; maps `app.starfighter.example` to the packaged `demo\` folder; injects `web\xbox-bridge.js`; forwards pad state; logs. |
| `GamepadBridge.cs` | Reads `Gamepad.Gamepads[0]` at 60 Hz, posts a standard-mapping state when it changes. |
| `web\xbox-bridge.js` | Rebuilds `navigator.getGamepads()` from host messages, marks the Xbox path, maps Start -> Escape, starts Low, and reports GPU/error/FPS diagnostics. |
| `HostLog.cs` | Writes `starfighter.log` in the app's local folder and the debugger output. |
| `StarfighterUWP\Assets\` | Final icon, tile, and splash artwork; English branding, with the 24 px icon checked at target size. |

## Open and deploy

1. Open `StarfighterUWP.sln` at the repo root in Visual Studio 2026.
2. Pick `x64` and `Debug` or `Release`. **Debug** turns on Edge DevTools remote debugging (WDP) on the Xbox; **Release** is the one to play.
3. The package is signed with a local dev key, `certs\StarfighterUWP_TemporaryKey.pfx` (subject `CN=CMake Test Cert`, no password, git-ignored). Run `pwsh uwp\make-dev-cert.ps1` once on a fresh clone. Xbox Dev Mode trusts a dev-signed package as is.
4. Deploy: F5 in Visual Studio with the Xbox as the remote machine, or Device Portal -> My games & apps -> Add and pick the `.msix` from `AppPackages\`.
5. First run: Start = pause, A/B/X/Y and sticks are the game's own pad controls, O on a keyboard (or the options menu) changes the graphics preset. The first launch starts on Low.

Only a PC sideload cares about trust: import `certs\StarfighterUWP.cer` into `LocalMachine\TrustedPeople` there (error `0x800B0109` otherwise). The console does not need it.

The app is a normal app, not a "Game" (`uap:VisualElements`, no `Xbox` game declaration): a game declaration crashed WebView2 on Xbox One before.

## Deploy notes and limits

- `MainPage` calls `WebView2.EnsureCoreWebView2Async` before wiring handlers. Only the Discord-style `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` DevTools switch is debug-only.
- No Xbox Live, no package identity features beyond the local virtual host. `internetClient` is declared because WebView2 wants it on some OS builds; the game itself loads only from the virtual host.
- `demo\` is globbed in at build time (`..\..\demo\**\*.*`), so edits to the game are picked up by a rebuild without touching the project file.
- The Xbox bridge enables a compatibility terrain path: it avoids 1024² material-array generation, HalfFloat post rendering and the complex terrain shader. The desktop browser keeps the full pipeline.
- `starfighter.log` now reports GPU vendor/renderer, float-render-target support, console/shader errors and FPS every 5 seconds. Use it to verify each console build.
