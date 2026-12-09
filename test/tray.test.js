const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

// The list-mode tray icon is redrawn only when what it shows changes.
const calls = [];
const paths = []; // tray pictures loaded, by file path
class FakeTray {
  constructor() { calls.push('new'); }
  on() {}
  setImage(img) { calls.push(`image:${img.path}`); }
  setToolTip(text) { calls.push(`tip:${text}`); }
  setContextMenu() { calls.push('menu'); }
  getBounds() { return {}; }
  destroy() {}
}
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { Tray: FakeTray, Menu: { buildFromTemplate: (t) => t }, nativeImage: { createFromPath: (p) => {
    paths.push(p);
    return { path: p, isEmpty: () => /[\\/]percent[\\/]85\.png$/.test(p) };
  } } };
  if (request === './lang') return { tr: (text) => text };
  return load.call(this, request, ...rest);
};
const tray = require('../src/main/tray');
Module._load = load;
tray.start();

test('tray list mode skips the shell calls when nothing shown changed', () => {
  tray.setMode('list');
  tray.updateDevice('m', { name: 'Mouse', capacity: 80, charging: false, offline: false });
  const first = calls.length;
  assert.ok(first > 0);
  tray.updateDevice('m', { name: 'Mouse', capacity: 80, charging: false, offline: false });
  assert.equal(calls.length, first, 'the same reading again changes nothing');
  tray.updateDevice('m', { name: 'Mouse', capacity: 79, charging: false, offline: false });
  assert.ok(calls.length > first);
  assert.ok(calls.some((c) => c.includes('Mouse: 79%')));
});

test('the tray picture follows the device type from the receiver', () => {
  tray.setMode('perDevice');
  tray.setShowType(true);
  tray.updateDevice('kb', { name: 'G913 TKL', capacity: 80, charging: false, offline: false, product: 'G913 TKL', driverId: 'hidpp', deviceType: 'keyboard' });
  assert.ok(paths.some((p) => /tray-keyboard-80\.png$/.test(p)), paths.join(', '));
});

test('numeric tray icons keep the exact percentage, including while charging', () => {
  tray.removeDevice('m');
  tray.removeDevice('kb');
  tray.setMode('perDevice');
  tray.setShowPercent(true);
  tray.updateDevice('ble', { name: 'Bluetooth mouse', capacity: 83, charging: true, offline: false });
  assert.match(paths.at(-1), /percent[\\/]83\.png$/);
  tray.updateDevice('ble', { name: 'Bluetooth mouse', capacity: 84, charging: true, offline: false });
  assert.match(paths.at(-1), /percent[\\/]84\.png$/);
  tray.updateDevice('ble', { name: 'Bluetooth mouse', capacity: 85, charging: true, offline: false });
  assert.match(paths.at(-1), /tray-plug-charging\.png$/);
  tray.updateDevice('ble', { name: 'Bluetooth mouse', capacity: 84, charging: true, offline: false });
  tray.setShowPercent(false);
  assert.match(calls.filter((call) => call.startsWith('image:')).at(-1), /tray-plug-charging\.png$/);
});
