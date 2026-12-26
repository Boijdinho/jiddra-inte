// One phone can have the same game open twice: the link tapped again in the chat, or an old page that wakes up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PACKS, begin, pair, world } from './sim.js';

/** Bo has an old tab, frozen before anything was answered, and plays on in a new one. */
async function twoTabs(w, pack) {
  const p = await pair(w);
  await begin(w, p, pack);
  const old = p.guest;
  old.node.cut = true; // a frozen page hears nothing
  const fresh = w.open('guest', old.storage);
  await w.run(6000);
  return { host: p.host, old, fresh };
}

test('tabs: an old page that wakes up does not hide a locked answer (talk)', async () => {
  const w = world(), { host, old, fresh } = await twoTabs(w, 't');
  fresh.lock('from the new tab');
  await w.until(() => host.view().round.peerLocked, 'host sees the lock');
  host.skip();
  await w.until(() => fresh.view().round.index === 1, 'round 1');
  old.node.cut = false;
  await w.run(6000);
  old.lock('from the old tab'); // whatever page Bo is on, a locked answer must arrive
  host.lock('host answer');
  await w.run(10000);
  assert.equal(old.view().round.index, 1);
  assert.equal(old.view().round.stage, 'open', 'old tab');
  assert.equal(fresh.view().round.stage, 'open', 'new tab');
  assert.equal(host.view().round.stage, 'open', 'host');
});

test('tabs: an answer locked while the old page is stale still arrives (talk)', async () => {
  const w = world(), { host, old, fresh } = await twoTabs(w, 't');
  fresh.setName('Bosse'); // the new tab is ahead by one change
  await w.run(1000);
  fresh.destroy();
  old.lock('from the old tab');
  old.node.cut = false;
  host.lock('host answer');
  await w.run(10000);
  assert.equal(host.view().round.stage, 'open');
  assert.equal(old.view().round.stage, 'open');
});

test('tabs: the same for a guess', async () => {
  const w = world(), { host, old, fresh } = await twoTabs(w, 'a');
  fresh.setName('Bosse');
  await w.run(1000);
  fresh.destroy();
  host.lock(host.view().round.kind === 'choice' ? 1 : 'truth');
  old.node.cut = false;
  await w.until(() => old.view().round.canLock, 'old tab can guess');
  old.lock(old.view().round.kind === 'choice' ? 1 : 'guess');
  await w.run(10000);
  assert.ok(['judge', 'reveal'].includes(host.view().round.stage), host.view().round.stage);
});

test('versions: players with different questions are told, and cannot start a game that would get stuck', async () => {
  const w = world(), p = await pair(w);
  assert.deepEqual([p.host.view().outdated, p.guest.view().outdated], [false, false]);
  const { options } = PACKS[0].questions[2];
  delete PACKS[0].questions[2].options; // Bo's phone still has an older copy
  const guest = p.guest.reopen();
  PACKS[0].questions[2].options = options;
  await w.run(5000);
  assert.deepEqual([p.host.view().outdated, guest.view().outdated], [true, true]);
  p.host.start('a');
  assert.equal(p.host.view().phase, 'lobby');
  const updated = guest.reopen();
  await w.run(5000);
  assert.deepEqual([p.host.view().outdated, updated.view().outdated], [false, false]);
  p.host.start('a');
  assert.equal(p.host.view().phase, 'play');
});
