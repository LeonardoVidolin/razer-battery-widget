# Changelog

## [1.8.0] — 2026-12-21

### Added

- **Battery without Synapse** — when Synapse is not running (closed, or replaced by another tool), the widget now reads battery and charging state straight from Razer mice, keyboards and headsets over USB/HID, with no driver or admin rights. Both devices on a shared HyperSpeed dongle (e.g. a mouse and a keyboard) are read. Headset support was worked out on a BlackShark V2 HyperSpeed; other headsets may not answer. While Synapse runs nothing changes: its logs stay the only source and the devices are not touched.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.8.0.exe`.

## [1.7.0] — 2026-10-20

### Added

- **Warning when Synapse sends no data** — Synapse sometimes starts stuck on a pending self-update and reports no batteries until it is opened by hand. If no devices show up 45 s after launch, the widget now shows a banner with an **Open Synapse** button, a Windows notification (click to open Synapse) and a tray tooltip. The banner and notification appear at most once per launch, so a flaky Synapse can't spam warnings.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.7.0.exe`.

## [1.6.1] — 2026-10-16

### Fixed

- **Choppy dragging** — every 2 seconds the widget started a new PowerShell to read the volume and waited for it (~1.3 s each), freezing the app and making the window stutter while being dragged. A single PowerShell now stays open and answers in a few milliseconds without blocking. Volume polling also pauses while the volume panel is closed or the widget is hidden, and "always on top" is no longer re-applied in the middle of a drag.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.6.1.exe`.

## [1.6.0] — 2026-10-16

### Added

- **Change a device’s icon** — right-click a device in the widget → **Show as** Headphones, Keyboard, Mouse, Speaker, Controller or Other device, or Auto-detect. Remembered per device.
- **Hide a single device** — right-click a device → **Hide this device** (e.g. a wired keyboard Synapse reports as always 100%). Bring it back from **Hidden devices** in the widget’s background right-click menu.
- **Speaker and controller icons** — Clio, Nommo and Leviathan are detected as speakers; Wolverine, Kishi and Raiju as controllers.

### Changed

- Unrecognized devices no longer take over an empty headphones/keyboard/mouse slot (which showed them with the wrong icon); they get their own card with a generic battery icon. A second device of the same type also gets its own card instead of being dropped.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.6.0.exe`.

## [1.5.0] — 2026-10-09

### Added

- **Hide widget** — a "–" button on the widget (borderless in the top corners when the widget is small, so it never covers the battery rings), a "Hide widget" item in its right-click menu, and a Hide/Show Widget toggle in the tray menu. The battery icons stay in the taskbar while the widget is hidden; Quit still exits completely.
- **Start hidden (taskbar icons only)** — new option in both menus. When the app is launched by "Start with Windows", it starts with only the taskbar icons; opening it by hand always shows the widget.

### Fixed

- **Duplicate tray icons** — launching the app a second time started another copy with its own set of icons. Only one copy runs now; a second launch brings the existing widget back.
- **Taskbar icon visibility not remembered** — tray icons now have stable IDs per device type, so Windows 11 can remember to keep them shown in the taskbar (not hidden behind ^) after a restart.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.5.0.exe`.

## [1.4.2] — 2026-10-03

### Fixed

- **Widget opening off-screen** — after rearranging or unplugging a monitor, the saved window position could fall outside every display, so the widget ran (tray icon visible) but never appeared. Saved bounds are now pulled onto the nearest display at startup, when shown from the tray, and whenever a display is removed or reconfigured.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.4.2.exe`.

## [1.4.1] — 2026-08-20

### Fixed

- **Start with Windows (dev)** — in dev mode the login item was registered as bare `electron.exe` with no app path, so logging into Windows opened the Electron welcome window instead of the widget. The app path is now passed as an argument when not packaged; packaged builds are unaffected.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.4.1.exe`.

## [1.4.0] — 2026-08-19

### Added

- **Battery icons in the taskbar tray** — one icon per active (non-hidden) device: the device glyph (mouse / keyboard / headphones) in the top-left corner and the battery number as a badge in the bottom-right, colored like the widget rings (green / yellow ≤40% / red ≤20%) with a lightning bolt while charging. DPI-aware (16/24/32px variants). Tooltip shows the device name and level; double-click shows the widget; right-click opens the usual menu. Toggle via **Battery icons in taskbar** in the tray or in-app context menu.

### Fixed

- **Synapse 4 log rotation** — right after Synapse rotates its systray logs, the newest file has no battery lines yet and the widget showed no devices; the watcher now falls back to older systray logs until one has data.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.4.0.exe`.

## [1.3.0] — 2026-08-19

### Added

- **Hide unused devices** — Toggle each device slot (Headphones / Keyboard / Mouse) from the tray menu, or right-click a device in the widget to hide it. Choice is persisted; only the devices you actually use stay visible.
- **In-app context menu** — Right-click anywhere in the widget (outside a device) for the same menu as the tray: device toggles, Always on top, Start with Windows, Quit. Checkbox items keep the menu open, so several devices can be toggled in one go.
- **Tray menu stays handy for multi-toggle** — Device toggles now sit at the tray menu root and the menu reopens right after each toggle (native menus always close on click), so re-enabling several devices is quick.

### Fixed

- **Volume panel resize** — Closing the volume panel now restores the window to the height it had before opening the panel forced it taller (it previously stayed stuck at the expanded size). A manual resize while the panel is open is respected and not undone.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.3.0.exe`.

## [1.2.0] — 2026-04-02

### Added

- **Resizable frameless window** — Drag edges and corners (including invisible border hit-zones); bounds are saved.
- **Volume panel toggle** — Show or hide the volume section from the divider control; state is persisted.
- **Compact layout** — When the window is very small, rings and typography scale down; battery percentage stays visible.

### Changed

- **Minimum size** — Floor at **50%** of the default footprint (**220×146** with volume hidden, **220×266** with volume shown).
- **Build reliability (Windows)** — `forceCodeSigning: false` and `signAndEditExecutable: false` to avoid symlink/signing issues during packaging.
- **Alternate dist outputs** — `npm run dist:fresh` → `dist-new/`, `npm run dist:install` → `dist-install/` when `dist/` or `app.asar` is locked.

### Documentation

- README: resize behavior, compact mode, and troubleshooting for locked build folders.

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.2.0.exe`.

## [1.1.0] — 2026-04-09

### Added

- **Windows audio:** output (headphones) and microphone level sliders (PowerShell + Core Audio), with mouse drag and keyboard adjustment.
- **Always on top** tray option, with Windows Z-order levels and periodic re-application.
- Main-process battery polling and centralized push to the renderer for more reliable updates.

### Fixed / improved

- **Synapse 4:** battery `level` read as number or string; systray log discovery aligned; keeps last valid battery when the field is missing from JSON.
- **Synapse 3:** alternate regex for `_OnBatteryLevelChanged` (e.g. wireless headsets); reduces spurious **0%** when the latest log line contradicts the previous one.
- **UI:** when duplicate entries exist for the same model, prefers the more plausible battery reading (by name / type).

### Build

- NSIS installer: `npm run dist` → `dist/Razer Battery Widget Setup 1.1.0.exe`.

## [1.0.0] — earlier

- Initial version published in this repository.

