## Handoff — 2026-12-20

### Goal
Run the Starfighter WebGL2 game (`demo\`, a browser remake of Star Fighter 3DO) on an Xbox in Dev Mode, as a UWP app.

### Where we are
Scaffold builds and packages. `StarfighterUWP.sln` (repo root) -> `uwp\StarfighterUWP\StarfighterUWP.csproj` (C# UWP, Microsoft.UI.Xaml 2.8.6, WebView2 1.0.3351.48, x64). `demo\**` is globbed into the package as `demo\`, mapped to virtual host `https://app.starfighter.example/`. Xbox now uses a compatibility terrain shader and byte render targets, bypassing the HalfFloat post chain and procedural 1024² material-array build. This isolates the terrain symptom from those Xbox-sensitive paths. Bridge logs GPU, shader/console errors, and FPS. Release x64 and signed `.msix` build green with 0 warnings. Edge headless Xbox-path test rendered Earth, Ice, Chemical and Plastic maps with 0 shader/WebGL errors; normal desktop path remains unchanged. Nothing committed yet.

### Next step
Deploy `uwp\StarfighterUWP\AppPackages\StarfighterUWP_1.0.0.0_x64_Test\StarfighterUWP_1.0.0.0_x64.msix` on Xbox. Verify mountain textures, shadows/lighting, carving, and objects in Earth, Ice, Chemical and Plastic. Read `LocalAppData\StarfighterUWP_<hash>\LocalState\starfighter.log`; send the first `gpu`, `fps`, shader, and page-error lines if terrain is still wrong.

### Key files
- `uwp\StarfighterUWP\MainPage.xaml.cs` — WebView2 setup, virtual host, script injection, nav blocking, message pump.
- `uwp\StarfighterUWP\GamepadBridge.cs` — reads `Gamepad.Gamepads[0]`, posts standard-mapping JSON at 60 Hz.
- `uwp\StarfighterUWP\web\xbox-bridge.js` — rebuilds `navigator.getGamepads()`, marks Xbox, maps Start->Escape, and reports GPU/shader/FPS diagnostics.
- `demo\js\sf_terrain_shader.js` — desktop shader plus low-cost Xbox terrain fallback.
- `demo\js\sf_matgen.js`, `sf_fields.js`, `sf_gfx.js` — Xbox path avoids expensive material arrays and HalfFloat/offscreen post rendering.
- `uwp\StarfighterUWP\HostLog.cs` — `starfighter.log` + debugger output.
- `uwp\README.md` — deploy steps, cert model, file map.
- `uwp\make-dev-cert.ps1` — regenerates the git-ignored dev cert.

### Open questions
- Does the Xbox compatibility terrain path look correct on real Xbox hardware, and at what frame rate?
- Is postMessage at 60 Hz good enough for flight, or does the pad need a lower-latency path?
- Xbox One (1 GB budget) vs Series X memory: Low compatibility preset still needs real-device validation.

### Context that would be lost
- Xbox WebView2 does not expose the Gamepad API to the page — the host bridge exists only for that reason. Do not "simplify" it away.
- Packaging as a "Game" reportedly crashed WebView2 on Xbox One (research only, not reproduced here), so the manifest stays a normal app; Dev Home "App type = Game" is a manual console step.
- Signing: password-less dev cert, subject `CN=CMake Test Cert`, pfx git-ignored, console needs no `.cer`; only PC sideload needs it in TrustedPeople (same model as gopher64 `docs/xbox-port/08-packaging-deploy.md` and ymir `docs/uwp/RELEASE.md`).
- The sln project GUID must stay `{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}`; `{A5A43C5B-...}` makes VS report "The application for the project is not installed".
- UWP visual assets are final project artwork derived from the game's own screenshots: navy/violet sky, fighter silhouette and English `STARFIGHTER` splash wordmark. The 24 px icon was checked in a contact sheet.
- Xbox compatibility mode is host-only and leaves desktop WebGL2 on the full shader/post pipeline.
- Compatibility fallback preserves terrain height, slope classes, carving heat/scorch, planet colors, directional lighting, shadows, fog and the separate FX/glass layer, but intentionally drops high-cost procedural surface detail and refraction.

### Suggested skills
- `ymir-uwp` — Xbox Dev Mode build/deploy/log conventions used by the sibling ports.
- `debugging-and-error-recovery` — for the first console run.
