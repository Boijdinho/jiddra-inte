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
host.start('blandat');
await until(() => guest.view().phase === 'play', 'game started');
const value = host.view().round.kind === 'choice' ? 1 : 'dummy';
guest.lock(value); // too early, ignored
host.lock(value);
await until(() => guest.view().round.stage === 'answer', 'the guesser\'s turn');
guest.lock(value);
await until(() => [host, guest].every(s => s.view().round.peerValue === value), 'both answers open');
if (host.view().round.stage === 'judge') host.judge(true);
await until(() => guest.view().round.stage === 'reveal', 'reveal');
guest.next();
await until(() => host.view().round.index === 1, 'next round');
assert.equal(guest.view().me.score, 1);

const talkKey = createRoomKey();
const a = createSession({ key: talkKey, role: 'host', storage: memoryStorage() });
const b = createSession({ key: talkKey, role: 'guest', storage: memoryStorage() });
a.setName('Test A'); b.setName('Test B');
await until(() => a.view().phase === 'lobby' && b.view().phase === 'lobby', 'talk: both in lobby');
a.start('talkmix');
await until(() => b.view().mode === 'talk', 'talk: started');
a.lock('dummy a'); b.lock('dummy b');
await until(() => a.view().round.canOpen, 'talk: first can open');
a.open();
await until(() => b.view().round.peerValue === 'dummy a', 'talk: first answer opened');
b.open();
await until(() => a.view().round.canNext, 'talk: second answer opened');
a.next();
await until(() => b.view().round.index === 1, 'talk: next round');
await new Promise(r => setTimeout(r, 1000));
b.skip();
await until(() => a.view().round.index === 2, 'talk: skipped');
for (const s of [host, guest, a, b]) s.destroy();
console.log('live ok');
process.exit(0);
