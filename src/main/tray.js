const { Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { moodFor } = require('./mood');
const { tr } = require('./lang');
const { TRAY_KINDS, deviceIconName } = require('../renderer/icons');
const { urgencyCompare } = require('../renderer/estimate');

// System-tray battery indicators, in one of two modes:
//   'perDevice' — one tray icon per connected device (default)
//   'list'      — a single tray icon; the connected devices are listed in its tooltip + right-click menu
//
// A device that isn't connected has no icon and no line, and the icons, lines and the flyout follow
// the cards' order: most urgent first, or the user's own (Settings sortMode 'manual').
//
// Glyphs are PRE-RENDERED PNG files (assets/tray/*.png, built by scripts/make-icon.js) — the
// app never runs a canvas / hidden window / builds a COM image at runtime, which was crashing
// Windows' shell COM layer (combase.dll). Here we just load the matching file for a Tray.
//
// Pins: Windows 11 remembers "show on the taskbar" for each icon, and knows an icon by the program
// and the icon's number, which Electron counts up for every new Tray; so an icon removed and made
// again came back unpinned. Each icon here has a fixed GUID instead (slot 0, 1, 2 ...), and Windows
// knows a GUID icon by its GUID: one removed and made again is the same icon to it, pin and all.
// Electron's Tray can't be hidden on Windows, so an icon not needed now (a device gone, the other
// mode, the tray turned off) is removed and comes back with the same GUID. The list mode uses the
// first icon, as per-device mode does, so a pin carries over between the modes.

const TRAY_DIR = path.join(__dirname, '..', '..', 'assets', 'tray');
// The same battery and device pictures drawn in dark ink, for a light taskbar (issue #377). The
// faces (mood-*.png) are coloured and read on both, so they stay in TRAY_DIR.
const TRAY_LIGHT_DIR = path.join(__dirname, '..', '..', 'assets', 'tray-light');
let lightTaskbar = false;

let handlers = { open: () => {}, quit: () => {}, flyout: () => {} };
let mode = 'perDevice';
let showType = true;           // per-device icons show the device's type beside the battery
let showPercent = false;
let sortMode = 'urgent';       // the cards' order: 'urgent' or 'manual'
let active = false;            // the tray is on (start()); while off nothing is shown
const devices = new Map();     // id -> info { name, capacity, charging, offline, order }  (source of truth)
// The icons, by number: { guid, tray (null while hidden), key, file }. Both modes use the first ones.
// A shown icon is kept and repainted, not made again: redrawing them all would flicker.
const slots = [];
const imageCache = new Map();  // file -> nativeImage

function setHandlers(open, quit, flyout) {
  handlers = { open, quit, flyout };
}

// kind: a device type with its own pictures (TRAY_KINDS), or null for the plain battery.
function imageFile(fill, charging, offline, kind) {
  const prefix = kind ? `tray-${kind}-` : 'tray-';
  if (offline || fill == null) return `${prefix}offline.png`;
  if (charging) return `${prefix}charging.png`;
  const bucket = Math.max(0, Math.min(100, Math.round(fill / 5) * 5));
  return `${prefix}${bucket}.png`;
}

// Use the same icon choice as the dashboard, including a device's custom icon.
function kindOf(info) {
  const kind = deviceIconName({ ...info, product: info.product || info.name });
  return TRAY_KINDS.includes(kind) ? kind : null;
}

function loadTrayImage(name) {
  const file = lightTaskbar ? `light/${name}` : name; // the key: a change of taskbar repaints every icon
  let img = imageCache.get(file);
  if (!img) {
    img = nativeImage.createFromPath(path.join(lightTaskbar ? TRAY_LIGHT_DIR : TRAY_DIR, name));
    imageCache.set(file, img);
  }
  return { img, file };
}

function imageForDevice(info) {
  const fill = info.capacity;
  const kind = kindOf(info);
  if (showPercent && Number.isInteger(fill) && fill >= 0 && fill <= 100) {
    if (kind && kind !== 'plug') {
      const dir = lightTaskbar ? TRAY_LIGHT_DIR : TRAY_DIR;
      const file = path.join(dir, 'percent', kind, String(fill));
      if (!imageCache.has(file)) {
        const png = require(path.join(dir, 'percent-types.json'))[kind][fill];
        imageCache.set(file, nativeImage.createFromBuffer(Buffer.from(png, 'base64')));
      }
      const img = imageCache.get(file);
      if (!img.isEmpty()) return { img, file };
    }
    const icon = loadTrayImage(`percent/${fill}.png`);
    if (!icon.img.isEmpty()) return icon;
  }
  return loadTrayImage(imageFile(fill, info.charging, false, showType ? kind : null));
}

// Windows keeps the taskbar's own light/dark choice apart from the apps' one: "Choose your default
// Windows mode" sets SystemUsesLightTheme, which Electron's nativeTheme doesn't follow.
const PERSONALIZE = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`;
const parseLightTaskbar = (out) => {
  const m = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(out || ''));
  return !!m && parseInt(m[1], 16) === 1;
};
function checkTaskbarTheme() {
  if (process.platform !== 'win32') return;
  execFile('reg', ['query', PERSONALIZE, '/v', 'SystemUsesLightTheme'], { windowsHide: true, timeout: 5000 }, (err, out) => {
    if (err) return; // the value is missing on old Windows versions: a dark taskbar
    const light = parseLightTaskbar(out);
    if (light === lightTaskbar) return;
    lightTaskbar = light;
    render();
  });
}
let themeTimer = null;
// Checked now, whenever Windows says the theme changed, and once a minute (a taskbar-only change
// may not reach nativeTheme).
function watchTaskbarTheme(nativeTheme) {
  checkTaskbarTheme();
  if (nativeTheme) nativeTheme.on('updated', checkTaskbarTheme);
  if (!themeTimer) { themeTimer = setInterval(checkTaskbarTheme, 60 * 1000); themeTimer.unref?.(); }
}

// The face shown in 'list' mode, where one icon stands for every device.
function moodImage(mood) {
  const file = `mood-${mood}.png`;
  let img = imageCache.get(file);
  if (!img) {
    img = nativeImage.createFromPath(path.join(TRAY_DIR, file));
    imageCache.set(file, img);
  }
  return img;
}

function statusText(info) {
  if (info.offline || info.capacity == null) return tr(info.offLabel || 'Not connected');
  if (info.charging) return tr(`Charging, ${info.capacity}%`);
  return `${info.capacity}%`;
}

// The cards' order (the renderer sorts the same way), then the id, so cards, tray and flyout agree.
const asCard = (info) => ({
  online: !info.offline,
  lastReading: info.capacity == null ? null : { capacity: info.capacity, charging: info.charging },
  order: info.order,
});
function ordered() {
  return Array.from(devices.entries()).sort(([idA, a], [idB, b]) => (sortMode === 'manual'
    ? (a.order ?? 1e9) - (b.order ?? 1e9)
    : urgencyCompare(asCard(a), asCard(b))) || (idA < idB ? -1 : idA > idB ? 1 : 0));
}
const isShown = (info) => !info.offline && info.capacity != null;

function render(refreshId) {
  if (!active) return;
  if (mode === 'list') renderList();
  else renderPerDevice(refreshId);
}

// info: { name, capacity, charging, offline, order, product, driverId, customIcon, deviceType }
// Kept while the tray is off too (an update can arrive just after it was turned off); shown only
// while it is on.
function updateDevice(id, info, refreshIcon = false) {
  devices.set(id, { ...info });
  render(refreshIcon ? id : undefined);
}

function removeDevice(id) {
  devices.delete(id);
  render();
}

// sortMode: 'urgent' or 'manual', as the cards are sorted.
function setSortMode(next) {
  const m = next === 'manual' ? 'manual' : 'urgent';
  if (m === sortMode) return;
  sortMode = m;
  render();
}

// The user's own order after a drag on the dashboard: { id: { order } } as the store keeps it.
function setOrders(saved) {
  for (const [id, info] of devices) if (saved[id]) info.order = saved[id].order;
  render();
}

function deviceMenu(info, status, open, quit) {
  return Menu.buildFromTemplate([
    { label: info.name, enabled: false },
    { label: status, enabled: false },
    { type: 'separator' },
    { label: open, click: () => handlers.open() },
    { label: quit, click: () => handlers.quit() },
  ]);
}

// A click opens the small panel; a double-click opens the app itself (Windows sends the first click
// before the double-click, so the panel opens for a moment and the app's window then takes over).
function listen(tray) {
  tray.on('click', () => handlers.flyout(tray.getBounds()));
  tray.on('double-click', () => handlers.open());
  return tray;
}

// ---- the icons ----

// Icon n's GUID. Windows ties a GUID to the program's path when the program isn't signed (this one
// isn't): the same GUID from another path is refused, and that icon would never show. So the path is
// part of the GUID; a program moved elsewhere gets new icons, as it did with numbered icons. Only on
// Windows: elsewhere icons keep Electron's own numbering.
function guidFor(n, execPath = process.execPath) {
  const h = crypto.createHash('sha1').update(`Battery Hub tray icon|${String(execPath).toLowerCase()}|${n}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; // a name-based UUID (version 5)
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

function newTray(slot) {
  const img = moodImage('full');
  if (!slot.guid) return new Tray(img);
  let tray = new Tray(img, slot.guid);
  // An icon left behind by an earlier run that didn't close (a crash) still holds the GUID, and
  // Windows refuses a second one: the new icon isn't there (no place on screen). Removing by the GUID
  // clears it, so it is made once more. Checked only the first time in a run.
  if (!slot.checked) {
    slot.checked = true;
    const b = tray.getBounds();
    if (!b || !b.width) {
      try { tray.destroy(); } catch (_) {}
      tray = new Tray(img, slot.guid);
    }
  }
  return tray;
}

// At least n icons (hidden until shown), numbered in the same order on every start.
function ensureSlots(n) {
  while (slots.length < n) {
    slots.push({ guid: process.platform === 'win32' ? guidFor(slots.length) : null, tray: null, key: null, file: null });
  }
}

// Shows or hides one icon; true when that changed anything.
function show(slot, on) {
  if (on === !!slot.tray) return false;
  if (on) {
    slot.tray = listen(newTray(slot));
    slot.key = null; // a new icon shows nothing yet: paint it all
    slot.file = 'mood-full.png';
  } else {
    try { slot.tray.destroy(); } catch (_) {}
    slot.tray = null;
  }
  return true;
}

// When an icon appears or goes, the taskbar moves the others a moment later, so per-device mode
// paints again once they have their places (leftToRight).
let settleTimer = null;
function repaintSoon() {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => { settleTimer = null; if (mode === 'perDevice') render(); }, 500);
  settleTimer.unref?.();
}

// Only the first n icons show; the last ones hide first, so the others keep their places.
function showFirst(n) {
  let changed = false;
  slots.forEach((slot, i) => { if (show(slot, i < n)) changed = true; });
  if (changed && mode === 'perDevice') repaintSoon();
}

// The first n icons, left to right as they are on the taskbar. Windows puts a new icon left of the
// others, but a pinned one keeps its place, so where Windows can say, the icons go by their place on
// screen. One it can't place (in the ^ overflow, or two at the same place) comes after them, newest
// (highest number) first.
function leftToRight(n) {
  const placed = [];
  const unplaced = [];
  slots.slice(0, n).forEach((slot, i) => {
    let b = null;
    try { b = slot.tray.getBounds(); } catch (_) {}
    if (b && b.width > 0) placed.push({ x: b.x, i });
    else unplaced.push(i);
  });
  const shared = (p) => placed.filter((o) => Math.abs(o.x - p.x) < 1).length > 1;
  const alone = placed.filter((p) => !shared(p));
  for (const p of placed) if (shared(p)) unplaced.push(p.i);
  alone.sort((a, b) => a.x - b.x);
  unplaced.sort((a, b) => b - a);
  return [...alone.map((p) => p.i), ...unplaced].map((i) => slots[i]);
}

// ---- per-device mode ----

function paintDevice(slot, info, refreshIcon) {
  const { img, file } = imageForDevice(info);
  // The tooltip and menu show the exact level, which changes within one 5% picture.
  const status = statusText(info);
  const open = tr('Open Battery Hub');
  const quit = tr('Quit Battery Hub');
  // The words too: a change of language repaints the menu.
  const key = `${file}|${info.name}|${status}|${open}|${quit}`;
  if (refreshIcon || slot.file !== file) slot.tray.setImage(img);
  if (slot.key === key) return; // nothing else changed
  slot.key = key;
  slot.file = file;
  slot.tray.setToolTip(`${info.name}: ${status}`);
  slot.tray.setContextMenu(deviceMenu(info, status, open, quit));
}

// With no device connected, one Battery Hub icon stays, so the app can always be opened.
function paintApp(slot) {
  const open = tr('Open Battery Hub');
  const quit = tr('Quit Battery Hub');
  const key = `app|${open}|${quit}`;
  if (slot.key === key) return;
  if (slot.file !== 'mood-full.png') slot.tray.setImage(moodImage('full'));
  slot.key = key;
  slot.file = 'mood-full.png';
  slot.tray.setToolTip('Battery Hub');
  slot.tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Battery Hub', enabled: false },
    { type: 'separator' },
    { label: open, click: () => handlers.open() },
    { label: quit, click: () => handlers.quit() },
  ]));
}

function renderPerDevice(refreshId) {
  const shown = ordered().filter(([, info]) => isShown(info));
  const want = Math.max(shown.length, 1);
  ensureSlots(want);
  showFirst(want);
  // The first card gets the leftmost icon.
  leftToRight(want).forEach((slot, i) => {
    if (!shown[i]) return paintApp(slot);
    const [id, info] = shown[i];
    paintDevice(slot, info, id === refreshId);
  });
}

// ---- single-list mode ----

// The list is the first icon (the one per-device mode shows with one device or none).
function renderList() {
  const list = ordered().map(([, info]) => info).filter(isShown);

  // One icon for all devices: its face follows the battery that most needs attention.
  const mood = moodFor(list);
  const lines = list.map((d) => `${d.name}: ${statusText(d)}`);
  const open = tr('Open Battery Hub');
  const quit = tr('Quit Battery Hub');
  // Every device update lands here; the shell's icon, tooltip and menu calls are skipped when
  // nothing they show has changed.
  const key = JSON.stringify(['list', mood, lines, open, quit]);
  ensureSlots(1);
  showFirst(1);
  const slot = slots[0];
  if (slot.key === key) return;
  slot.key = key;
  const file = `mood-${mood}.png`;
  if (slot.file !== file) slot.tray.setImage(moodImage(mood));
  slot.file = file;

  slot.tray.setToolTip(['Battery Hub', ...lines].join('\n'));
  const items = [{ label: 'Battery Hub', enabled: false }, { type: 'separator' }];
  for (const line of lines) items.push({ label: line, enabled: false });
  items.push(
    { type: 'separator' },
    { label: open, click: () => handlers.open() },
    { label: quit, click: () => handlers.quit() },
  );
  slot.tray.setContextMenu(Menu.buildFromTemplate(items));
}

// ---- mode / lifecycle ----

function setShowType(on) {
  if (showType === !!on) return;
  showType = !!on;
  if (mode === 'perDevice') render();
}

function setShowPercent(on) {
  if (showPercent === !!on) return;
  showPercent = !!on;
  if (mode === 'perDevice') render();
}

// The other mode uses the same icons (shown, hidden, repainted), so a pin stays.
function setMode(newMode) {
  const m = newMode === 'list' ? 'list' : 'perDevice';
  if (m === mode) return;
  mode = m;
  render();
}

// Drop trays for devices that are no longer saved.
function sync(savedIds) {
  for (const id of Array.from(devices.keys())) {
    if (!savedIds.includes(id)) removeDevice(id);
  }
}

// The tray is on (at start, or turned on in Settings): the icons show at once, the list's face or
// the app icon even with no device yet, so the app can always be opened.
function start() {
  active = true;
  render();
}

// The tray is turned off, or the app quits: every icon goes until start(). A late device update or
// taskbar change draws nothing meanwhile.
function hideAll() {
  active = false;
  clearTimeout(settleTimer);
  settleTimer = null;
  for (const slot of slots) show(slot, false);
}

// Every device, in the cards' order (the flyout lists them all, connected or not).
const list = () => ordered().map(([, info]) => info);

module.exports = { setHandlers, setMode, setShowType, setShowPercent, setSortMode, setOrders, updateDevice, removeDevice, sync, start, hideAll, list, watchTaskbarTheme, parseLightTaskbar, imageFile, guidFor };
