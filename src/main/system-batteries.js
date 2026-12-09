// Batteries read through Windows rather than HID: paired Bluetooth devices and Xbox controllers.
// One watcher stays running while any such device is tracked. It is a small program built from
// batteries/SystemBatteries.cs (about 17 MB running); without it, the same work runs as a PowerShell
// script, which holds about 125 MB.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROGRAM = path.join(__dirname, 'system-batteries.exe');
// Bluetooth LE devices whose level Windows doesn't show, read from their Battery Service
// (batteries/BleBatteries.cs). The Settings refresh interval controls these direct reads.
const BLE_PROGRAM = path.join(__dirname, 'ble-batteries.exe');
const DEFAULT_BLE_EVERY_MS = 60 * 1000;
const BLE_TIMEOUT_MS = 60000;
const BLE_SCAN_WAIT_MS = 8000;
// A device not read for two rounds (switched off, flat, unpaired) is shown as not connected, with its
// last level, as the Bluetooth entries Windows keeps are.
const BLE_STALE_MS = 2 * DEFAULT_BLE_EVERY_MS + BLE_TIMEOUT_MS;
let bleEveryMs = DEFAULT_BLE_EVERY_MS;
const bleNow = (d) => (d && Date.now() - d.seenAt > 2 * bleEveryMs + BLE_TIMEOUT_MS ? { ...d, connected: false } : d);
const SCRIPT = path.join(__dirname, 'system-batteries.ps1');
const ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT];

// The command for one scan, or for a watcher scanning every few seconds while the app runs.
function command(every) {
  if (fs.existsSync(PROGRAM)) return [PROGRAM, every ? ['--every', String(every), '--parent', String(process.pid)] : []];
  return ['powershell.exe', every ? [...ARGS, '-Every', String(every), '-ParentId', String(process.pid)] : ARGS];
}
const SCAN_TIMEOUT_MS = 20000;
const WATCH_EVERY_S = 10; // cheap once running: it asks the device manager directly

let watcher = null;
let latest = new Map(); // id -> { id, name, kind, capacity, connected }
let ble = new Map();    // the same, from the Bluetooth LE reader
let bleTimer = null;
let bleOnly = null;     // the MACs the saved cards read directly; the timer reads only those
let bleRun = null;      // the reader that's running, so a scan and the timer never start two
let bleLinks = new Map();
let onChange = null;
const connectionChanged = (before, after) => !before || !after || before.connected !== after.connected;

// only: a list of MACs to read, or null for every paired LE device without a Windows level (Add device).
function readBle(only = null) {
  if (bleRun) return bleRun;
  bleRun = new Promise((resolve) => {
    if (process.platform !== 'win32' || !fs.existsSync(BLE_PROGRAM)) { resolve([]); return; }
    const args = only ? ['--only', only.join(',')] : [];
    execFile(BLE_PROGRAM, args, { windowsHide: true, timeout: BLE_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout) => {
      const list = err ? null : parseScan(String(stdout).trim().split(/\r?\n/).pop());
      // A device that didn't answer this time (asleep) keeps its last level until it does.
      const updated = [];
      if (list) for (const d of list) {
        const previous = get(d.id);
        ble.set(d.id, { ...d, seenAt: Date.now() });
        const current = get(d.id);
        if (connectionChanged(previous, current) || previous.capacity !== current.capacity) updated.push(d.id);
      }
      resolve(list || []);
      if (updated.length && onChange) onChange(updated);
    });
  }).finally(() => { bleRun = null; });
  return bleRun;
}
let seenAt = 0;

function parseScan(line) {
  try {
    const list = JSON.parse(line);
    return (Array.isArray(list) ? list : [list]).filter((d) => d && d.id && (
      d.kind === 'ble-link' ? typeof d.connected === 'boolean' : d.capacity >= 0 && d.capacity <= 100
    ));
  } catch (_) {
    return null;
  }
}

function remember(list) {
  const previous = latest;
  latest = new Map(list.filter((d) => d.kind !== 'ble-link').map((d) => [d.id, d]));
  seenAt = Date.now();
  const updated = [...new Set([...previous.keys(), ...latest.keys()])]
    .filter((id) => connectionChanged(previous.get(id), latest.get(id)));
  const links = new Map(list.filter((d) => d.kind === 'ble-link').map((d) => [d.id, d.connected]));
  // A previously visible node can disappear when the Bluetooth adapter is switched off.
  for (const id of bleLinks.keys()) if (!links.has(id)) links.set(id, false);
  const reconnected = [];
  for (const [id, connected] of links) {
    if (connected === bleLinks.get(id)) continue;
    updated.push(id);
    if (connected && bleOnly && bleOnly.includes(id.slice(4))) reconnected.push(id.slice(4));
  }
  bleLinks = links;
  if (updated.length && onChange) onChange(updated);
  if (reconnected.length && bleTimer) {
    // A scan started before reconnection may have missed it. Read again after it finishes.
    Promise.resolve(bleRun).then(() => {
      const connected = reconnected.filter((mac) => bleOnly?.includes(mac) && bleLinks.get(`ble:${mac}`));
      if (bleTimer && connected.length) return readBle(connected);
    });
  }
}

function runScript() {
  return new Promise((resolve) => {
    const [file, args] = command(0);
    execFile(file, args, { windowsHide: true, timeout: SCAN_TIMEOUT_MS, encoding: 'utf8' }, (err, stdout, stderr) => {
      const list = err ? null : parseScan(stdout.trim().split(/\r?\n/).pop());
      resolve({ list, error: list ? null : String(stderr || (err && err.message) || 'no output').slice(0, 200) });
    });
  });
}

// One fresh look, for the Add device list.
async function scan() {
  if (process.platform !== 'win32') return [];
  // The Bluetooth LE read can take a while per sleeping device, so the list doesn't wait for it long:
  // what it hasn't read yet shows up on the next look.
  const wait = new Promise((resolve) => setTimeout(resolve, BLE_SCAN_WAIT_MS));
  const [{ list }] = await Promise.all([runScript(), Promise.race([readBle(), wait])]);
  if (list) remember(list);
  return (list || []).filter((d) => d.kind !== 'ble-link').concat(Array.from(ble.keys(), get));
}

// For the support check: can PowerShell run the script at all?
async function selfTest() {
  if (process.platform !== 'win32') return { ok: true, count: 0 };
  const { list, error } = await runScript();
  return list ? { ok: true, count: list.filter((d) => d.kind !== 'ble-link').length } : { ok: false, error };
}

// opts.ble is the list of tracked LE addresses (or true for all). Windows' cached snapshots
// drive immediate connection updates, while the regular poll consumes their latest battery values.
function startWatching(opts = {}) {
  if (process.platform !== 'win32') return;
  onChange = opts.onChange || null;
  const wanted = Array.isArray(opts.ble) ? opts.ble : null;
  if (opts.ble && (!Array.isArray(opts.ble) || opts.ble.length)) {
    const devicesChanged = String(bleOnly) !== String(wanted);
    const interval = opts.intervalMs || DEFAULT_BLE_EVERY_MS;
    const startReader = !bleTimer || devicesChanged;
    bleOnly = wanted;
    if (startReader || interval !== bleEveryMs) {
      if (bleTimer) clearInterval(bleTimer);
      bleEveryMs = interval;
      if (startReader) readBle(bleOnly);
      bleTimer = setInterval(() => readBle(bleOnly), bleEveryMs);
    }
  } else if (bleTimer) {
    clearInterval(bleTimer);
    bleTimer = null;
  }
  if (watcher) return;
  const [file, args] = command(WATCH_EVERY_S);
  const child = watcher = spawn(file, args, { windowsHide: true });
  let buffer = '';
  watcher.stdout.setEncoding('utf8');
  watcher.stdout.on('data', (chunk) => {
    if (watcher !== child) return;
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      const list = parseScan(line);
      if (list) remember(list);
    }
  });
  const ended = () => { if (watcher === child) watcher = null; };
  watcher.on('error', ended);
  watcher.on('exit', ended);
}

function stopWatching() {
  onChange = null;
  if (watcher) watcher.kill();
  watcher = null;
  if (bleTimer) clearInterval(bleTimer);
  bleTimer = null;
  bleEveryMs = DEFAULT_BLE_EVERY_MS;
}

function get(id) {
  if (latest.has(id)) return latest.get(id);
  const reading = bleNow(ble.get(id));
  return reading && bleLinks.get(id) === false ? { ...reading, connected: false } : reading || null;
}
const list = () => Array.from(latest.values()).concat(Array.from(ble.keys(), get));
const hasScanned = () => seenAt > 0;
const isSystemId = (id) => /^(bt|ble|xinput):/.test(id);

module.exports = { scan, selfTest, startWatching, stopWatching, get, list, hasScanned, isSystemId, parseScan, _ble: ble, BLE_STALE_MS };
