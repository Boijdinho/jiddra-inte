import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connect, createRoomKey, roomCipher } from '../net.js';

const settle = () => new Promise(r => setTimeout(r, 20));

test('room keys are 16 random bytes in base64url', () => {
  const keys = Array.from({ length: 50 }, createRoomKey);
  for (const k of keys) assert.match(k, /^[\w-]{22}$/);
  assert.equal(new Set(keys).size, 50);
});

test('sealing: roundtrip, fresh IV, and rejects other rooms, changes and junk', async () => {
  const key = createRoomKey(), a = await roomCipher(key), b = await roomCipher(createRoomKey());
  const doc = { name: 'Åsa 🎈' }, one = await a.seal(doc), two = await a.seal(doc);
  assert.deepEqual(await a.open(Buffer.from(one)), doc);
  assert.notDeepEqual(one.slice(0, 12), two.slice(0, 12));
  assert.ok(!a.topic.includes(key) && a.topic !== b.topic && !Buffer.from(one).includes('sa'.repeat(2)));
  await assert.rejects(b.open(one));
  one[20] ^= 1;
  await assert.rejects(a.open(one));
  await assert.rejects(a.open(new Uint8Array(3)));
  await assert.rejects(a.open(new Uint8Array(70000)));
  await assert.rejects(roomCipher('short'));
});

test('two brokers: status, resend on connect, dropped junk, close', async t => {
  const clients = [];
  globalThis.mqtt = { connect() {
    const c = Object.assign(new EventEmitter(), { out: [], subscribe: (_t, _o, cb) => cb(null), publish: (topic, bytes) => c.out.push({ topic, bytes }), end: () => (c.ended = true) });
    clients.push(c);
    return c;
  } };
  t.after(() => delete globalThis.mqtt);
  const key = createRoomKey(), { topic, seal } = await roomCipher(key), docs = [], statuses = [];
  const net = await connect({ key, onDoc: d => docs.push(d), onStatus: s => statuses.push(s) });
  const [one, two] = clients;
  net.send({ hello: 'plain' });
  await settle();
  assert.equal(one.out.length, 0);
  one.emit('connect'); await settle();
  assert.equal(one.out.length, 1, 'the latest doc goes out as soon as a broker is up');
  assert.equal(one.out[0].topic, topic);
  assert.ok(!Buffer.from(one.out[0].bytes).includes('plain'));
  two.emit('close'); one.emit('close'); two.emit('connect');
  assert.deepEqual(statuses, ['connecting', 'online', 'offline', 'online']);
  two.emit('message', topic, Buffer.from('junk'));
  two.emit('message', topic, Buffer.alloc(70000));
  two.emit('message', topic, Buffer.from(await seal(5)));
  two.emit('message', topic, Buffer.from(await seal({ ok: 1 })));
  await settle();
  assert.deepEqual(docs, [{ ok: 1 }]);
  net.close();
  two.emit('close');
  assert.ok(one.ended && two.ended && statuses.length === 4);
});
