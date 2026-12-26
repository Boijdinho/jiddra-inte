// Manual check over the real public brokers, with a random room and dummy data: node tests/live.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { connect, createRoomKey } from '../net.js';
import { createSession } from '../game.js';
import { memoryStorage } from './sim.js';

vm.runInThisContext(readFileSync(new URL('../vendor/mqtt.min.js', import.meta.url), 'utf8')); // the file the page loads
const { connect: mqttConnect } = globalThis.mqtt;
globalThis.mqtt = { connect: (url, options) => mqttConnect(url, { ...options, forceNativeWebSocket: true }) }; // browser build in Node
const until = async (check, what) => {
  const t = Date.now();
  while (!check()) { if (Date.now() - t > 25000) throw new Error('Timed out: ' + what); await new Promise(r => setTimeout(r, 50)); }
  console.log(`ok ${what} (${Date.now() - t} ms)`);
};

for (const broker of ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']) {
  const key = createRoomKey(), got = [], up = new Set();
  const open = i => connect({ key, brokers: [broker], onDoc: d => got.push([i, d]), onStatus: s => s === 'online' && up.add(i) });
  const [a, b] = await Promise.all([open('a'), open('b')]);
  await until(() => up.size === 2, broker + ' online');
  a.send({ dummy: key.length });
  await until(() => got.some(([i, d]) => i === 'b' && d.dummy === 22), broker + ' encrypted round trip');
  a.close(); b.close();
}

const key = createRoomKey();
const host = createSession({ key, role: 'host', storage: memoryStorage() });
const guest = createSession({ key, role: 'guest', storage: memoryStorage() });
host.setName('Test A'); guest.setName('Test B');
await until(() => host.view().phase === 'lobby' && guest.view().phase === 'lobby', 'both in lobby');
host.start('everyday');
await until(() => guest.view().phase === 'play', 'game started');
const value = host.view().round.kind === 'choice' ? 1 : 'dummy';
host.lock(value); guest.lock(value);
await until(() => [host, guest].every(s => s.view().round.peerValue === value), 'both answers open');
if (host.view().round.stage === 'judge') host.judge(true);
await until(() => guest.view().round.stage === 'reveal', 'reveal');
guest.next();
await until(() => host.view().round.index === 1, 'next round');
assert.equal(guest.view().me.score, 1);
host.destroy(); guest.destroy();
console.log('live ok');
process.exit(0);
