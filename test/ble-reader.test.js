const test = require('node:test');
const assert = require('node:assert');
const Module = require('module');

// The Bluetooth LE reader never runs twice at once, and its timer asks only for the tracked devices.
const runs = [];
let finish = null;
let receive = null;
const fakeChild = {
  execFile: (file, args, options, cb) => {
    runs.push({ file, args });
    if (/ble-batteries/.test(file)) finish = () => cb(null, '[{"id":"ble:AABBCCDDEEFF","name":"Mouse","kind":"bluetooth","capacity":70,"connected":true}]\n');
    else cb(null, '[]\n');
  },
  spawn: () => ({ stdout: { setEncoding() {}, on(_event, callback) { receive = callback; } }, on() {}, kill() {} }),
};
const realFs = require('fs');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'child_process') return fakeChild;
  if (request === 'fs') return { ...realFs, existsSync: () => true };
  return load.call(this, request, ...rest);
};
delete require.cache[require.resolve('../src/main/system-batteries')];
const system = require('../src/main/system-batteries');
Module._load = load;

const bleRuns = () => runs.filter((r) => /ble-batteries/.test(r.file));

test('the LE reader asks only for the tracked devices, and a second start joins the running one', async () => {
  if (process.platform !== 'win32') return;
  system.startWatching({ ble: ['AABBCCDDEEFF'] });
  assert.equal(bleRuns().length, 1);
  assert.deepEqual(bleRuns()[0].args, ['--only', 'AABBCCDDEEFF']);
  // Add device's scan while the timer's read is still running: no second reader.
  const scanning = system.scan();
  assert.equal(bleRuns().length, 1);
  finish();
  await scanning;
  assert.equal(system.get('ble:AABBCCDDEEFF').capacity, 70);
  // The same devices again: the timer keeps going, nothing new starts.
  system.startWatching({ ble: ['AABBCCDDEEFF'] });
  assert.equal(bleRuns().length, 1);
  system.stopWatching();
});

test('the Windows watcher publishes disconnects and starts a new BLE read on reconnect', async () => {
  if (process.platform !== 'win32') return;
  const id = 'ble:AABBCCDDEEFF';
  const updates = [];
  const snapshot = (connected) => receive(JSON.stringify([{ id, kind: 'ble-link', connected }]) + '\n');
  const before = bleRuns().length;
  system.startWatching({ ble: [id.slice(4)], onChange: (ids) => updates.push(ids) });
  finish();
  await Promise.resolve();
  snapshot(false);
  assert.equal(system.get(id).connected, false);
  assert.equal(system.list().length, 1, 'the link row is not a separate device');
  assert.deepEqual(updates.at(-1), [id]);
  const notifications = updates.length;
  snapshot(false);
  assert.equal(updates.length, notifications);
  snapshot(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bleRuns().length, before + 2);
  assert.deepEqual(bleRuns().at(-1).args, ['--only', id.slice(4)]);
  finish();
  system.stopWatching();
});

test('changing the refresh interval reschedules direct BLE reads', async (t) => {
  if (process.platform !== 'win32') return;
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => system.stopWatching());
  const before = bleRuns().length;
  const ble = ['AABBCCDDEEFF'];
  const settle = async () => {
    finish();
    await new Promise((resolve) => setImmediate(resolve));
  };

  system.startWatching({ ble, intervalMs: 20000 });
  await settle();
  t.mock.timers.tick(19999);
  assert.equal(bleRuns().length, before + 1);
  t.mock.timers.tick(1);
  assert.equal(bleRuns().length, before + 2);
  await settle();

  system.startWatching({ ble, intervalMs: 10000 });
  t.mock.timers.tick(9999);
  assert.equal(bleRuns().length, before + 2);
  t.mock.timers.tick(1);
  assert.equal(bleRuns().length, before + 3);
  await settle();
});
