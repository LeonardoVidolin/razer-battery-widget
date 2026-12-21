# Razer Battery Widget

A lightweight Windows desktop widget that shows battery level and charging status for your Razer wireless devices—headphones, keyboard, and mouse—in one place. Styled with Razer’s dark theme and green accents.

<img width="439" height="265" alt="image" src="https://github.com/user-attachments/assets/eb03ec38-da64-43fe-8d12-d8c1872e3a83" />


---

## Download

**[Download the latest release (Windows installer)](https://github.com/LeonardoVidolin/razer-battery-widget/releases/latest)**

1. Download **Razer Battery Widget Setup x.x.x.exe**
2. Run the installer
3. Launch the app—the widget appears on your desktop and an icon sits in the system tray

**Requirement:** [Razer Synapse 3](https://www.razer.com/synapse-3) or [Razer Synapse 4](https://www.razer.com/synapse) must be running. The widget reads battery data from Synapse’s logs—no extra drivers needed. Without Synapse, Razer mice, keyboards and headsets are still read directly over USB (headset support is confirmed on the BlackShark V2 HyperSpeed only).

---

## Features

- **Three device slots** — Headphones, keyboard, and mouse with clear icons and circular battery indicators
- **Charging indicator** — Lightning icon when a device is charging
- **Razer-style UI** — Dark background, green accents
- **Volume** — Adjust Windows output (headphones) and microphone levels from the widget (Windows only)
- **System tray** — Minimize to the tray; double-click or use the menu to show the widget again
- **Start with Windows** — Optional launch at login (toggle in the tray menu)
- **Battery refresh** — Synapse logs are polled about every 30 seconds from the main process, with extra reads at startup so devices show up sooner

---

## Requirements

- **Windows** 10 or 11
- **Razer Synapse 3** or **Razer Synapse 4** (running in the background)
- No admin rights or extra drivers required

---

## Usage

- **Move the widget** — Drag it by the background (the card is draggable; a small transparent margin around it keeps the window edges resizable)
- **Resize** — Drag any window edge or corner to change size (including dedicated invisible hit-zones on the frameless border); dimensions are remembered. Minimum size is **50%** of the default footprint (**220×146** when the volume section is hidden, **220×266** when it is shown). Very small windows switch to a **compact** layout (smaller rings, smaller battery % text, slimmer volume rows).
- **Volume section** — Use the small button on the divider line to show or hide the volume sliders (audio keeps working; only the UI is hidden)
- **Minimize** — Close the window; the app stays in the system tray
- **Show again** — Double-click the tray icon or right-click → **Show Widget**
- **Tray menu** — Right-click the tray icon for **Always on top**, **Start with Windows**, and **Quit**

---

## Supported devices

Devices are detected automatically from Synapse. Typical matches:

| Slot       | Examples                                                                 |
| ---------- | ------------------------------------------------------------------------ |
| Headphones | BlackShark, Kraken, Barracuda, Nari, Thresher, and other headsets        |
| Keyboard   | BlackWidow, Huntsman, Ornata, Cynosa, DeathStalker                        |
| Mouse      | DeathAdder, Viper, Basilisk, Mamba, Naga, Orochi, Cobra, Pro Click       |

| Speaker    | Clio, Nommo, Leviathan                                                   |
| Controller | Wolverine, Kishi, Raiju                                                  |

Headphones, keyboard and mouse are the three fixed slots. Speakers, controllers, unrecognized devices (shown with a generic battery icon) and any second device of the same type get their own card next to them.

**Wrong icon or a device you don’t want?** Right-click the device in the widget:

- **Show as** — pick Headphones, Keyboard, Mouse, Speaker, Controller or Other device (or go back to Auto-detect). The choice is remembered per device name.
- **Hide this device** — removes it from the widget and the taskbar. Hidden devices are listed at the bottom of the widget’s right-click menu (on the background) under **Hidden devices**, where you can show them again.

---

## For developers

### Run from source

```bash
git clone https://github.com/LeonardoVidolin/razer-battery-widget.git
cd razer-battery-widget
npm install
npm start
```

### Build the installer

```bash
npm run build
```

The installer is created in the `dist/` folder. If the build fails because `app.asar` is locked, close the Razer Battery Widget (and any dev `npm start` instance), or run **`npm run dist:fresh`** (output in `dist-new/`) or **`npm run dist:install`** (output in `dist-install/`).

### How it works

Battery data is read from Razer Synapse log files (same approach as [razer-taskbar](https://github.com/sanraith/razer-taskbar)):

- **Synapse 3:** `%LOCALAPPDATA%\Razer\Synapse3\Log\Razer Synapse 3.log`
- **Synapse 4:** `%LOCALAPPDATA%\Razer\RazerAppEngine\User Data\Logs\systray_systrayv*.log`

When Synapse is not running, devices are also read directly over HID by `lib/razer-hid-battery.ps1`, with read-only requests:

- **Mice and keyboards** use Razer’s 90-byte feature-report protocol: battery `0x07/0x80`, charging `0x07/0x84`, serial `0x00/0x82`. On a HyperSpeed dongle shared by two devices, the top bit of the transaction id picks the device (`0x1F` for the dongle’s own device, `0x9F` for the second one).
- **Headsets** use 64-byte reports on vendor page `0xFF14`: serial `0x00`, battery `0x21`, charging `0x2A`. This was worked out from Synapse’s traffic with a BlackShark V2 HyperSpeed.

A reading carries the device’s serial, which is also Synapse’s id for it, so it replaces that device’s stale log entry and keeps its Synapse name. While Synapse runs, the helper touches no device, because Synapse uses the same channel. `scripts/probe-razer-hid.ps1` lists every Razer HID interface and tries the requests by hand, which helps when diagnosing a new device.

Device names and keywords can be extended in `renderer.js` to support more products.

### Regenerate tray icon

```bash
npm run tray-icon
```

---

## License

MIT — see [LICENSE](LICENSE).

---

**Maintainer:** Release checklist and Git setup are in the [docs/](docs/) folder.

*Not affiliated with Razer Inc. Razer and Synapse are trademarks of Razer Inc.*
