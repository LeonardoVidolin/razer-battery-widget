const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { RazerWatcher } = require('./watcher/razer_watcher');
const { readWindowsAudioLevels, setWindowsAudioLevels, shutdownAudioWorker } = require('./lib/read_windows_audio');
const { readHidBatteries, shutdownHidWorker } = require('./lib/hid_battery');

// Use a local userData folder in dev so cache/settings aren't blocked (e.g. "Access is denied")
if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getAppPath(), '.electron-userdata'));
}

// Only one copy may run: a second launch just brings the existing widget back
// (otherwise every launch adds another full set of tray icons).
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

/** Added to the login item so a Windows-startup launch can honour "Start hidden". */
const START_HIDDEN_ARG = '--start-hidden';

let mainWindow = null;
let windowResizeSession = null;
/** Height the window had before opening the volume panel forced it taller (restored on close). */
let heightBeforeVolumeExpand = null;

/** Default / design size (also used for 50% minimum math). */
const DEFAULT_WINDOW_WIDTH = 440;
const DEFAULT_WINDOW_HEIGHT = 292;
const MIN_WINDOW_WIDTH = Math.round(DEFAULT_WINDOW_WIDTH * 0.5);
const MIN_WINDOW_HEIGHT_COLLAPSED = Math.round(DEFAULT_WINDOW_HEIGHT * 0.5);
/** When volume panel is visible: min height to avoid overlap (~20% below previous 332px cap). */
const MIN_WINDOW_HEIGHT_VOLUME_OPEN = 266;

const RESIZE_MAX_W = 2400;
const RESIZE_MAX_H = 1800;

function getWindowMinimumHeight() {
  const s = loadSettings();
  return s.volumePanelVisible !== false ? MIN_WINDOW_HEIGHT_VOLUME_OPEN : MIN_WINDOW_HEIGHT_COLLAPSED;
}

function getResizeMinimums() {
  return { w: MIN_WINDOW_WIDTH, h: getWindowMinimumHeight() };
}

function applyWindowMinimumConstraints() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const minW = MIN_WINDOW_WIDTH;
  const minH = getWindowMinimumHeight();
  mainWindow.setMinimumSize(minW, minH);
  const b = mainWindow.getBounds();
  let { x, y, width, height } = b;
  let changed = false;
  if (width < minW) {
    width = minW;
    changed = true;
  }
  if (height < minH) {
    height = minH;
    changed = true;
  }
  if (changed) mainWindow.setBounds({ x, y, width, height }, false);
}

function computeResizedBounds(orig, edge, dx, dy) {
  const { w: RESIZE_MIN_W, h: RESIZE_MIN_H } = getResizeMinimums();
  let x = orig.x;
  let y = orig.y;
  let width = orig.width;
  let height = orig.height;
  const e = String(edge || '');

  if (e.includes('n')) {
    let newH = orig.height - dy;
    newH = Math.min(RESIZE_MAX_H, Math.max(RESIZE_MIN_H, newH));
    y = orig.y + orig.height - newH;
    height = newH;
  }
  if (e.includes('s')) {
    height = Math.min(RESIZE_MAX_H, Math.max(RESIZE_MIN_H, orig.height + dy));
  }
  if (e.includes('w')) {
    let newW = orig.width - dx;
    newW = Math.min(RESIZE_MAX_W, Math.max(RESIZE_MIN_W, newW));
    x = orig.x + orig.width - newW;
    width = newW;
  }
  if (e.includes('e')) {
    width = Math.min(RESIZE_MAX_W, Math.max(RESIZE_MIN_W, orig.width + dx));
  }

  return { x, y, width, height };
}
let razerWatcher = null;
let tray = null;
let isQuitting = false;
let audioLevelsTimer = null;
let devicesPushTimer = null;
let alwaysOnTopPollTimer = null;
const AUDIO_LEVELS_POLL_MS = 2000;
const DEVICES_POLL_MS = 30 * 1000;
const ALWAYS_ON_TOP_REAPPLY_MS = 2500;
const SETTINGS_PATH = path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    const data = fs.readFileSync(SETTINGS_PATH, 'utf8');
    const defaults = defaultSettings();
    const parsed = JSON.parse(data);
    return {
      ...defaults,
      ...parsed,
      deviceVisibility: { ...defaults.deviceVisibility, ...(parsed.deviceVisibility || {}) },
      deviceOverrides: { ...(parsed.deviceOverrides || {}) },
    };
  } catch (_) {
    return defaultSettings();
  }
}

function defaultSettings() {
  return {
    openAtLogin: true,
    alwaysOnTop: true,
    volumePanelVisible: true,
    deviceVisibility: { headphones: true, keyboard: true, mouse: true },
    /** Per-device icon choice or "hidden", keyed by lowercase device name (absent = auto-detect). */
    deviceOverrides: {},
    deviceTrayIcons: true,
    startHidden: false,
    windowBounds: null,
  };
}

function saveSettings(settings) {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) {
    console.warn('Could not save settings:', e.message);
  }
}

/**
 * Register/unregister start-at-login. In dev, a bare setLoginItemSettings would register
 * node_modules electron.exe with no app path (login then opens the Electron welcome window),
 * so pass the app path explicitly.
 */
function applyOpenAtLogin(enabled) {
  try {
    if (app.isPackaged) {
      app.setLoginItemSettings({ openAtLogin: !!enabled, args: [START_HIDDEN_ARG] });
    } else {
      app.setLoginItemSettings({
        openAtLogin: !!enabled,
        path: process.execPath,
        args: [app.getAppPath(), START_HIDDEN_ARG],
      });
    }
  } catch (e) {
    console.warn('applyOpenAtLogin:', e.message);
  }
}

/** Windows Z-order levels (Electron): higher tiers beat games/fullscreen better; fallback if one fails. */
const WIN32_ALWAYS_ON_TOP_LEVELS = ['screen-saver', 'pop-up-menu', 'floating'];

function applyAlwaysOnTopWin32(enabled) {
  if (!enabled) {
    mainWindow.setAlwaysOnTop(false);
    return;
  }
  for (const level of WIN32_ALWAYS_ON_TOP_LEVELS) {
    try {
      mainWindow.setAlwaysOnTop(true, level);
      return;
    } catch (_) {}
  }
  try {
    mainWindow.setAlwaysOnTop(true);
  } catch (e) {
    console.warn('applyAlwaysOnTopWin32:', e.message);
  }
}

function applyAlwaysOnTopToMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const on = !!loadSettings().alwaysOnTop;
  try {
    if (process.platform === 'win32') {
      applyAlwaysOnTopWin32(on);
    } else {
      mainWindow.setAlwaysOnTop(on);
    }
  } catch (e) {
    console.warn('applyAlwaysOnTopToMainWindow:', e.message);
  }
}

/** Minimum visible overlap (px) with a display's work area for saved bounds to count as on-screen. */
const MIN_VISIBLE_OVERLAP = 60;

function isBoundsVisible(b) {
  return screen.getAllDisplays().some(({ workArea: wa }) => {
    const ox = Math.min(b.x + b.width, wa.x + wa.width) - Math.max(b.x, wa.x);
    const oy = Math.min(b.y + b.height, wa.y + wa.height) - Math.max(b.y, wa.y);
    // Top edge must be inside the display too, so the drag region stays reachable.
    return ox >= MIN_VISIBLE_OVERLAP && oy >= MIN_VISIBLE_OVERLAP && b.y >= wa.y;
  });
}

/** Returns bounds moved onto the nearest display if they are off-screen (e.g. monitor unplugged or rearranged). */
function fitBoundsToScreen(b) {
  if (isBoundsVisible(b)) return b;
  const wa = screen.getDisplayMatching(b).workArea;
  const width = Math.min(b.width, wa.width);
  const height = Math.min(b.height, wa.height);
  const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width);
  const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height);
  return { x, y, width, height };
}

function ensureMainWindowOnScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const b = mainWindow.getBounds();
  const fitted = fitBoundsToScreen(b);
  if (fitted !== b) mainWindow.setBounds(fitted, false);
}

function showWidgetWithoutStealingFocus() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  ensureMainWindowOnScreen();
  if (typeof mainWindow.showInactive === 'function') mainWindow.showInactive();
  else mainWindow.show();
  applyAlwaysOnTopToMainWindow();
}

/**
 * Fallback for when Synapse is not running (closed, or replaced by another tool): batteries read
 * straight from the devices over HID (mice, keyboards and headsets; see lib/razer-hid-battery.ps1).
 * While Synapse runs the helper touches no device and its logs stay the only source.
 */
/** Shown for a device that reports no name and that Synapse's logs never named either. */
const HID_UNNAMED_DEVICE = 'Razer wireless device';
let hidSynapseRunning = true;
/** When the helper last saw Synapse start (0 = not running at the last read). */
let hidSynapseSeenAt = 0;
/**
 * Synapse takes a while after starting before it logs batteries. Meanwhile the last direct
 * readings stay on screen, so the widget does not go blank (and fire the "no data" warning).
 * Past this, an empty Synapse counts as stuck again.
 */
const HID_HANDOVER_MS = 2 * 60 * 1000;
/**
 * Last direct reading per device. handle = the device's serial, which is also Synapse's handle
 * for it, so a reading lines up with the device's log entry (and its name).
 * @type {Map<string, { handle: string, pid: number, name: string, batteryPercentage: number, isCharging: boolean }>}
 */
const hidDevices = new Map();
let hidReadInFlight = null;

function refreshHidDevices() {
  if (process.platform !== 'win32' || isQuitting) return Promise.resolve();
  if (hidReadInFlight) return hidReadInFlight;
  hidReadInFlight = (async () => {
    try {
      const reading = await readHidBatteries(app);
      if (!reading || isQuitting) return;
      hidSynapseRunning = reading.synapseRunning;
      if (reading.synapseRunning) {
        if (!hidSynapseSeenAt) hidSynapseSeenAt = Date.now();
        // Keep the last readings for the handover (see listAllDevices); drop them once it is over.
        if (razerWatcher && razerWatcher.listDevices().length > 0) hidDevices.clear();
        else if (Date.now() - hidSynapseSeenAt >= HID_HANDOVER_MS) hidDevices.clear();
        return;
      }
      hidSynapseSeenAt = 0;
      for (const d of reading.devices) {
        const handle = d.serial || `hid-1532-${d.pid.toString(16).padStart(4, '0')}${d.name ? '' : '-2'}`;
        hidDevices.set(handle, {
          handle,
          pid: d.pid,
          name: d.name,
          batteryPercentage: d.battery,
          isCharging: d.charging,
        });
      }
      // A device that did not answer (e.g. asleep) keeps its last reading while its receiver is
      // plugged in; once the receiver is gone, so is the device.
      const present = new Set(reading.present);
      for (const [handle, d] of [...hidDevices]) {
        if (!present.has(d.pid)) hidDevices.delete(handle);
      }
    } catch (e) {
      console.warn('refreshHidDevices:', e.message);
    } finally {
      hidReadInFlight = null;
    }
  })();
  return hidReadInFlight;
}

/**
 * HID readings in the renderer's shape. The name comes from the device's log entry when Synapse
 * ever logged it (same handle), so it matches what Synapse showed and any per-name "Show as"
 * choice; otherwise from the device itself.
 */
function hidDevicesForRenderer(fromLogs) {
  const logByHandle = new Map(fromLogs.map((d) => [String(d.handle), d]));
  return [...hidDevices.values()].map((d) => {
    const logged = logByHandle.get(d.handle);
    return {
      name: (logged && logged.name) || d.name || HID_UNNAMED_DEVICE,
      handle: d.handle,
      batteryPercentage: d.batteryPercentage,
      isCharging: d.isCharging,
      isConnected: true,
    };
  });
}

/**
 * Devices for the widget: Synapse's logs, plus the HID readings while Synapse is not running.
 * A HID reading replaces the (stale) log entry of the same device; devices only in the logs keep
 * their last logged value, as before.
 */
function listAllDevices() {
  const fromLogs = razerWatcher ? razerWatcher.listDevices() : [];
  if (hidDevices.size === 0) return fromLogs;
  if (hidSynapseRunning) {
    const inHandover = hidSynapseSeenAt && Date.now() - hidSynapseSeenAt < HID_HANDOVER_MS;
    return fromLogs.length === 0 && inHandover ? hidDevicesForRenderer(fromLogs) : fromLogs;
  }
  const hid = hidDevicesForRenderer(fromLogs);
  const hidHandles = new Set(hid.map((d) => d.handle));
  const hidNames = new Set(hid.map((d) => d.name.trim().toLowerCase()));
  return [
    ...hid,
    ...fromLogs.filter((d) => !hidHandles.has(String(d.handle)) && !hidNames.has(d.name.trim().toLowerCase())),
  ];
}

function pushDevicesToRenderer() {
  if (isQuitting || !razerWatcher) return;
  updateSynapseStatus();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const wc = mainWindow.webContents;
    if (wc.isDestroyed()) return;
    wc.send('devices-update', listAllDevices());
    wc.send('synapse-status', getSynapseStatus());
  } catch (e) {
    console.warn('pushDevicesToRenderer:', e.message);
  }
}

/**
 * Synapse sometimes starts stuck on a pending self-update ("Downloading..." in its window) and
 * reports no devices until it is opened by hand. Its logs carry no reliable marker for that, so
 * the symptom is used instead: still no devices once the startup re-reads (up to 30s) are done.
 */
const SYNAPSE_NO_DATA_GRACE_MS = 45 * 1000;
const SYNAPSE_LAUNCHER_PATH = path.join(
  process.env.ProgramFiles || 'C:\\Program Files',
  'Razer',
  'RazerAppEngine',
  'RazerAppEngine.exe'
);
let watcherStartedAt = 0;
let synapseNoData = false;
let synapseNotification = null;
/** The warning (banner + toast) is shown at most once per launch, so a flaky Synapse can't spam it. */
let synapseWarnedThisLaunch = false;
let synapseWarningActive = false;

function getSynapseStatus() {
  return { noData: synapseWarningActive, canOpen: fs.existsSync(SYNAPSE_LAUNCHER_PATH) };
}

function updateSynapseStatus() {
  if (isQuitting || !razerWatcher || !watcherStartedAt) return;
  const noData =
    listAllDevices().length === 0 && Date.now() - watcherStartedAt >= SYNAPSE_NO_DATA_GRACE_MS;
  if (noData === synapseNoData) return;
  synapseNoData = noData;
  if (noData && !synapseWarnedThisLaunch) {
    synapseWarnedThisLaunch = true;
    synapseWarningActive = true;
    showSynapseNoDataNotification();
  } else if (!noData) {
    // Once data is back the warning is over for this launch; a later dropout only shows in the tray tooltip.
    synapseWarningActive = false;
    if (synapseNotification) {
      synapseNotification.close();
      synapseNotification = null;
    }
  }
  if (tray) {
    tray.setToolTip(noData ? 'Razer Battery Widget — no data from Synapse (open Synapse)' : 'Razer Battery Widget');
  }
}

/** Windows toast, so the problem is noticed even with the widget hidden; clicking it opens Synapse. */
function showSynapseNoDataNotification() {
  if (!Notification.isSupported()) return;
  try {
    synapseNotification = new Notification({
      title: 'Razer Synapse is not reporting batteries',
      body: 'It may be waiting for an update. Click to open Synapse so it can finish.',
      silent: true,
    });
    synapseNotification.on('click', () => openSynapse());
    synapseNotification.show();
  } catch (e) {
    console.warn('showSynapseNoDataNotification:', e.message);
  }
}

/** Same command as Synapse's own Start Menu shortcut. */
function openSynapse() {
  if (!fs.existsSync(SYNAPSE_LAUNCHER_PATH)) return false;
  try {
    const child = spawn(SYNAPSE_LAUNCHER_PATH, ['--url-params=apps=synapse'], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.warn('openSynapse:', e.message));
    child.unref();
  } catch (e) {
    console.warn('openSynapse:', e.message);
    return false;
  }
  // Re-read soon after so the warning clears once Synapse (and its update) is up.
  [5000, 15000, 30000].forEach((ms) => setTimeout(tickDevicesFromMain, ms));
  return true;
}

let audioLevelsInFlight = false;

/** Poll Windows volume for the panel; skipped while nobody can see it (widget hidden or panel closed). */
async function pushAudioLevels() {
  if (isQuitting || audioLevelsInFlight) return;
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  if (loadSettings().volumePanelVisible === false) return;
  audioLevelsInFlight = true;
  try {
    const levels = await readWindowsAudioLevels(app);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('audio-levels-update', levels);
    }
  } finally {
    audioLevelsInFlight = false;
  }
}

/** Last time the widget moved; Z-order re-apply waits until a drag is over. */
let lastWindowMoveAt = 0;

async function tickDevicesFromMain() {
  if (!razerWatcher || isQuitting) return;
  try {
    await Promise.all([razerWatcher.refresh(), refreshHidDevices()]);
  } catch (e) {
    console.warn('tickDevicesFromMain:', e.message);
  }
  pushDevicesToRenderer();
}

function hideWidget() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
}

/**
 * Create the widget window (or show it if it already exists). With `{ show: false }` the window
 * is still created, just hidden, because its renderer draws the taskbar battery icons.
 */
function createWindow({ show = true } = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (show) showWidgetWithoutStealingFocus();
    return;
  }

  const settingsForWin = loadSettings();
  const winAlwaysOnTop = !!settingsForWin.alwaysOnTop;
  const wb = settingsForWin.windowBounds;
  const minW0 = MIN_WINDOW_WIDTH;
  const minH0 = getWindowMinimumHeight();
  let winW = DEFAULT_WINDOW_WIDTH;
  let winH = DEFAULT_WINDOW_HEIGHT;
  let winX;
  let winY;
  if (wb && typeof wb.width === 'number' && typeof wb.height === 'number') {
    winW = Math.max(minW0, Math.min(2000, Math.round(wb.width)));
    winH = Math.max(minH0, Math.min(1600, Math.round(wb.height)));
    if (typeof wb.x === 'number' && typeof wb.y === 'number') {
      const fitted = fitBoundsToScreen({ x: Math.round(wb.x), y: Math.round(wb.y), width: winW, height: winH });
      winX = fitted.x;
      winY = fitted.y;
    }
  }
  mainWindow = new BrowserWindow({
    width: winW,
    height: winH,
    x: winX,
    y: winY,
    minWidth: minW0,
    minHeight: minH0,
    frame: false,
    transparent: true,
    resizable: true,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: winAlwaysOnTop,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!show || !mainWindow || mainWindow.isDestroyed()) return;
    showWidgetWithoutStealingFocus();
  });
  mainWindow.on('show', () => {
    applyAlwaysOnTopToMainWindow();
    applyWindowMinimumConstraints();
    updateTrayMenu();
    pushAudioLevels();
  });
  mainWindow.on('hide', () => updateTrayMenu());
  mainWindow.webContents.once('did-finish-load', () => {
    pushDevicesToRenderer();
    applyAlwaysOnTopToMainWindow();
    applyWindowMinimumConstraints();
  });
  mainWindow.loadFile('index.html');
  mainWindow.setIgnoreMouseEvents(false);

  // Right-click on the drag region never reaches the page (it's treated as window caption),
  // so catch it here and let the renderer open the in-app context menu at the cursor.
  mainWindow.on('system-context-menu', (event) => {
    event.preventDefault();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const b = mainWindow.getBounds();
    mainWindow.focus();
    try {
      mainWindow.webContents.send('open-context-menu-at', { x: cursor.x - b.x, y: cursor.y - b.y });
    } catch (_) {}
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  let boundsSaveTimer = null;
  function scheduleSaveWindowBounds() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const b = mainWindow.getBounds();
      const s = loadSettings();
      saveSettings({
        ...s,
        windowBounds: { width: b.width, height: b.height, x: b.x, y: b.y },
      });
    }, 450);
  }
  mainWindow.on('resize', scheduleSaveWindowBounds);
  mainWindow.on('move', () => {
    lastWindowMoveAt = Date.now();
    scheduleSaveWindowBounds();
  });

  applyWindowMinimumConstraints();
}

/**
 * Stable per-icon GUID so Windows remembers each icon's "show in taskbar" choice across restarts.
 * Unsigned apps have their GUIDs tied to the exe path, so the path is hashed in: dev and installed
 * builds (or a moved install) get their own GUIDs instead of failing to register the icon.
 */
function trayGuid(slot) {
  const h = crypto.createHash('sha1').update(`${process.execPath.toLowerCase()}|${slot}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function createTrayIcon(image, slot) {
  if (process.platform !== 'win32') return new Tray(image);
  try {
    return new Tray(image, trayGuid(slot));
  } catch (e) {
    console.warn(`Tray GUID for ${slot} rejected, falling back:`, e.message);
    return new Tray(image);
  }
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
  let icon = null;
  try {
    const buf = fs.readFileSync(iconPath);
    if (buf && buf.length > 0) {
      icon = nativeImage.createFromBuffer(buf);
      if (!icon.isEmpty() && process.platform === 'win32') {
        icon = icon.resize({ width: 16, height: 16 });
      }
    }
  } catch (_) {}
  if (!icon || icon.isEmpty()) icon = nativeImage.createEmpty();
  tray = createTrayIcon(icon, 'main');
  tray.setToolTip('Razer Battery Widget');
  tray.on('double-click', () => createWindow());
  updateTrayMenu();
}

function pushSettingsToRenderer() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const wc = mainWindow.webContents;
    if (wc.isDestroyed()) return;
    wc.send('settings-update', loadSettings());
  } catch (e) {
    console.warn('pushSettingsToRenderer:', e.message);
  }
}

const DEVICE_SLOT_TYPES = [
  { key: 'headphones', label: 'Headphones' },
  { key: 'keyboard', label: 'Keyboard' },
  { key: 'mouse', label: 'Mouse' },
];

function setDeviceTypeVisible(typeKey, visible) {
  const settings = loadSettings();
  settings.deviceVisibility = { ...settings.deviceVisibility, [typeKey]: !!visible };
  saveSettings(settings);
  updateTrayMenu();
  pushSettingsToRenderer();
  return settings;
}

const DEVICE_OVERRIDE_VALUES = ['headphones', 'keyboard', 'mouse', 'speaker', 'controller', 'other', 'hidden'];

function setDeviceOverride(name, value) {
  const key = String(name || '').trim().toLowerCase().slice(0, 200);
  const settings = loadSettings();
  if (!key) return settings;
  const overrides = { ...settings.deviceOverrides };
  if (DEVICE_OVERRIDE_VALUES.includes(value)) overrides[key] = value;
  else delete overrides[key];
  settings.deviceOverrides = overrides;
  saveSettings(settings);
  pushSettingsToRenderer();
  return settings;
}

/** Per-device taskbar battery icons (rendered as canvas PNGs by the renderer). */
const deviceTrays = new Map(); // device type (or handle if unknown) -> Tray

function destroyDeviceTrays() {
  for (const t of deviceTrays.values()) {
    try {
      t.destroy();
    } catch (_) {}
  }
  deviceTrays.clear();
}

function setTrayIconsEnabled(enabled) {
  const settings = loadSettings();
  settings.deviceTrayIcons = !!enabled;
  saveSettings(settings);
  if (!settings.deviceTrayIcons) destroyDeviceTrays();
  updateTrayMenu();
  // Re-render in the widget re-sends fresh icons when turning back on.
  pushSettingsToRenderer();
}

function setStartHidden(enabled) {
  const settings = loadSettings();
  settings.startHidden = !!enabled;
  saveSettings(settings);
  updateTrayMenu();
}

/** Native menus always close on click; reopen right away so toggling several devices is quick. */
function reopenTrayMenu() {
  if (!tray) return;
  setTimeout(() => {
    if (!tray || isQuitting) return;
    try {
      tray.popUpContextMenu();
    } catch (_) {}
  }, 0);
}

function updateTrayMenu() {
  if (!tray) return;
  const settings = loadSettings();
  const vis = settings.deviceVisibility || {};
  const widgetVisible = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  const menu = Menu.buildFromTemplate([
    widgetVisible
      ? { label: 'Hide Widget', type: 'normal', click: () => hideWidget() }
      : { label: 'Show Widget', type: 'normal', click: () => createWindow() },
    { type: 'separator' },
    { label: 'Devices', enabled: false },
    ...DEVICE_SLOT_TYPES.map(({ key, label }) => ({
      label,
      type: 'checkbox',
      checked: vis[key] !== false,
      click: (item) => {
        setDeviceTypeVisible(key, item.checked);
        reopenTrayMenu();
      },
    })),
    { type: 'separator' },
    {
      label: 'Always on top',
      type: 'checkbox',
      checked: !!settings.alwaysOnTop,
      click: (item) => {
        const next = { ...loadSettings(), alwaysOnTop: item.checked };
        saveSettings(next);
        applyAlwaysOnTopToMainWindow();
      },
    },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: settings.openAtLogin,
      click: (item) => {
        const next = { ...loadSettings(), openAtLogin: item.checked };
        saveSettings(next);
        applyOpenAtLogin(next.openAtLogin);
      },
    },
    {
      label: 'Start hidden (taskbar icons only)',
      type: 'checkbox',
      checked: !!settings.startHidden,
      click: (item) => setStartHidden(item.checked),
    },
    {
      label: 'Battery icons in taskbar',
      type: 'checkbox',
      checked: settings.deviceTrayIcons !== false,
      click: (item) => setTrayIconsEnabled(item.checked),
    },
    { type: 'separator' },
    { label: 'Quit', type: 'normal', click: () => { isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  for (const t of deviceTrays.values()) {
    try {
      t.setContextMenu(menu);
    } catch (_) {}
  }
}

app.on('second-instance', () => createWindow());

app.whenReady().then(() => {
  const settings = loadSettings();
  applyOpenAtLogin(settings.openAtLogin);
  // Hidden start only applies to the Windows-startup launch; opening the app by hand always shows it.
  const startHidden = !!settings.startHidden && process.argv.includes(START_HIDDEN_ARG);

  screen.on('display-removed', ensureMainWindowOnScreen);
  screen.on('display-metrics-changed', ensureMainWindowOnScreen);

  if (process.platform === 'win32') app.setAppUserModelId('com.razer.batterywidget');

  razerWatcher = new RazerWatcher(() => pushDevicesToRenderer());
  razerWatcher.initialize();
  razerWatcher.start();
  watcherStartedAt = Date.now();
  setTimeout(pushDevicesToRenderer, SYNAPSE_NO_DATA_GRACE_MS + 500);
  // Extra reads at startup so headsets appear sooner (Synapse often logs them late)
  [400, 1500, 3000, 8000, 15000, 30000].forEach((ms) => setTimeout(tickDevicesFromMain, ms));

  devicesPushTimer = setInterval(tickDevicesFromMain, DEVICES_POLL_MS);
  setTimeout(tickDevicesFromMain, 2500);

  audioLevelsTimer = setInterval(pushAudioLevels, AUDIO_LEVELS_POLL_MS);
  setTimeout(pushAudioLevels, 500);

  createTray();
  createWindow({ show: !startHidden });

  alwaysOnTopPollTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
    if (!loadSettings().alwaysOnTop) return;
    // Changing Z-order mid-drag makes the window hitch; it is re-applied once the drag stops.
    if (Date.now() - lastWindowMoveAt < 1000) return;
    applyAlwaysOnTopToMainWindow();
  }, ALWAYS_ON_TOP_REAPPLY_MS);
});

app.on('window-all-closed', (e) => {
  if (!isQuitting) {
    e.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  }
});

app.on('activate', () => {
  createWindow();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (audioLevelsTimer) {
    clearInterval(audioLevelsTimer);
    audioLevelsTimer = null;
  }
  if (devicesPushTimer) {
    clearInterval(devicesPushTimer);
    devicesPushTimer = null;
  }
  if (alwaysOnTopPollTimer) {
    clearInterval(alwaysOnTopPollTimer);
    alwaysOnTopPollTimer = null;
  }
  shutdownAudioWorker();
  shutdownHidWorker();
  destroyDeviceTrays();
  if (tray) try { tray.destroy(); tray = null; } catch (_) {}
  if (razerWatcher) razerWatcher.stop();
  razerWatcher = null;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  mainWindow = null;
});

ipcMain.handle('get-audio-levels', () => readWindowsAudioLevels(app));
ipcMain.handle('set-audio-levels', async (_, payload) => {
  const playbackPct =
    payload && Number.isFinite(payload.playback) ? Math.max(0, Math.min(100, Math.round(payload.playback))) : -1;
  const capturePct =
    payload && Number.isFinite(payload.capture) ? Math.max(0, Math.min(100, Math.round(payload.capture))) : -1;
  if (playbackPct < 0 && capturePct < 0) return readWindowsAudioLevels(app);
  const result = await setWindowsAudioLevels(app, { playbackPct, capturePct });
  const out = result ?? (await readWindowsAudioLevels(app));
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('audio-levels-update', out);
  }
  return out;
});
ipcMain.handle('get-devices', () => listAllDevices());
ipcMain.handle('refresh-devices', async () => {
  if (razerWatcher) {
    await tickDevicesFromMain();
    return listAllDevices();
  }
  return [];
});
ipcMain.handle('get-synapse-status', () => getSynapseStatus());
ipcMain.handle('open-synapse', () => openSynapse());
ipcMain.handle('get-settings', () => loadSettings());
ipcMain.handle('set-open-at-login', (_, value) => {
  const settings = loadSettings();
  settings.openAtLogin = !!value;
  saveSettings(settings);
  applyOpenAtLogin(settings.openAtLogin);
  updateTrayMenu();
});
ipcMain.handle('quit-app', () => {
  isQuitting = true;
  app.quit();
});
ipcMain.handle('hide-widget', () => hideWidget());
ipcMain.handle('set-start-hidden', (_, value) => setStartHidden(value));
ipcMain.handle('focus-widget-window', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
});
ipcMain.handle('set-tray-icons-enabled', (_, value) => setTrayIconsEnabled(value));
ipcMain.handle('set-tray-battery-icons', (_, list) => {
  if (isQuitting) return;
  if (loadSettings().deviceTrayIcons === false) {
    destroyDeviceTrays();
    return;
  }
  const items = Array.isArray(list) ? list : [];
  const seen = new Set();
  let created = false;
  for (const it of items) {
    if (!it || !it.handle || typeof it.dataURL !== 'string') continue;
    let icon;
    try {
      const src = nativeImage.createFromDataURL(it.dataURL);
      if (src.isEmpty()) continue;
      if (process.platform === 'win32') {
        // DPI-aware variants so the icon stays crisp (and as large as the tray allows) on scaled displays.
        icon = nativeImage.createEmpty();
        icon.addRepresentation({ scaleFactor: 1.0, buffer: src.resize({ width: 16, height: 16 }).toPNG() });
        icon.addRepresentation({ scaleFactor: 1.5, buffer: src.resize({ width: 24, height: 24 }).toPNG() });
        icon.addRepresentation({ scaleFactor: 2.0, buffer: src.resize({ width: 32, height: 32 }).toPNG() });
      } else {
        icon = src;
      }
    } catch (_) {
      continue;
    }
    // Slot devices keep a per-type key (stable tray GUID); extra cards are keyed by device.
    const key = it.slot && DEVICE_SLOT_TYPES.some((d) => d.key === it.type) ? it.type : String(it.handle);
    seen.add(key);
    let t = deviceTrays.get(key);
    if (!t) {
      try {
        t = createTrayIcon(icon, `device:${key}`);
      } catch (_) {
        continue;
      }
      t.on('double-click', () => createWindow());
      deviceTrays.set(key, t);
      created = true;
    } else {
      t.setImage(icon);
    }
    const pct = Math.max(0, Math.min(100, Math.round(Number(it.pct) || 0)));
    t.setToolTip(`${String(it.name || 'Device')} — ${pct}%${it.charging ? ' (charging)' : ''}`);
  }
  for (const [key, t] of deviceTrays) {
    if (seen.has(key)) continue;
    try {
      t.destroy();
    } catch (_) {}
    deviceTrays.delete(key);
  }
  if (created) updateTrayMenu();
});
ipcMain.handle('set-always-on-top', (_, value) => {
  const settings = loadSettings();
  settings.alwaysOnTop = !!value;
  saveSettings(settings);
  applyAlwaysOnTopToMainWindow();
  updateTrayMenu();
});
ipcMain.handle('set-volume-panel-visible', (_, value) => {
  const settings = loadSettings();
  settings.volumePanelVisible = !!value;
  saveSettings(settings);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Polling pauses while the panel is closed, so fetch fresh levels when it opens.
  if (value) pushAudioLevels();
  const before = mainWindow.getBounds();
  applyWindowMinimumConstraints();
  if (value) {
    // applyWindowMinimumConstraints already grew the window if needed; remember
    // the pre-expand height so closing the panel returns to the original size.
    heightBeforeVolumeExpand = before.height < getWindowMinimumHeight() ? before.height : null;
  } else if (heightBeforeVolumeExpand !== null) {
    const b = mainWindow.getBounds();
    const restored = Math.max(MIN_WINDOW_HEIGHT_COLLAPSED, Math.round(heightBeforeVolumeExpand));
    mainWindow.setBounds({ x: b.x, y: b.y, width: b.width, height: restored }, false);
    heightBeforeVolumeExpand = null;
  }
});

ipcMain.handle('set-device-visibility', (_, payload) => {
  const typeKey = payload && String(payload.type);
  if (!DEVICE_SLOT_TYPES.some((t) => t.key === typeKey)) return loadSettings();
  return setDeviceTypeVisible(typeKey, payload.visible);
});

ipcMain.handle('set-device-override', (_, payload) =>
  setDeviceOverride(payload && payload.name, payload && payload.value)
);

ipcMain.on('window-resize-start', (event, edge) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  // A manual resize expresses a new preferred size; don't undo it when the volume panel closes.
  heightBeforeVolumeExpand = null;
  windowResizeSession = {
    win,
    edge: String(edge || ''),
    orig: win.getBounds(),
    start: screen.getCursorScreenPoint(),
  };
});

ipcMain.on('window-resize-move', (event, point) => {
  if (!windowResizeSession || windowResizeSession.win.isDestroyed()) return;
  const { win, edge, orig, start } = windowResizeSession;
  const pt =
    point && typeof point.x === 'number' && typeof point.y === 'number'
      ? { x: point.x, y: point.y }
      : screen.getCursorScreenPoint();
  const dx = pt.x - start.x;
  const dy = pt.y - start.y;
  win.setBounds(computeResizedBounds(orig, edge, dx, dy));
});

ipcMain.on('window-resize-end', () => {
  windowResizeSession = null;
});
