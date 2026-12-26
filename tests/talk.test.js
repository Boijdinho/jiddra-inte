import test from 'node:test';
import assert from 'node:assert/strict';
import { createSolo } from '../game.js';
import { TALKS as REAL, TALK_MIX as REAL_MIX } from '../talks.js';
import { PACKS as GUESS, MIXED as GUESS_MIX } from '../questions.js';
import { world, pair, begin, playGame, memoryStorage, PACKS, MIXED, TALKS, TALK_MIX } from './sim.js';

const BAD_NET = { loss: 0.35, dup: 0.4, delay: 6000 };
const PAST_GUARD = 700; // a skip right after a round change is ignored
const openers = (p, r) => (r % 2 ? [p.guest, p.host] : [p.host, p.guest]);
const both = p => [p.host, p.guest];
const inRound = (w, p, r) => w.until(() => both(p).every(s => s.view().round?.index === r), 'both in round ' + r);
const finished = (w, p) => w.until(() => both(p).every(s => s.view().phase === 'result'), 'result');
const answer = (s, r, tag = '') => `${tag}${s.view().me.role}-${r}-end`;

/** The texts in `never` are in no doc at all, and every value sent belongs to a round its sender had opened by then. */
function assertPrivate(sent, never = []) {
  assert.ok(sent.length > 0);
  for (const d of sent) {
    const text = JSON.stringify(d);
    for (const secret of never) assert.ok(!text.includes(secret), secret + ' was sent');
    if (d.game?.mode === 'guess') continue;
    assert.deepEqual(Object.keys(d.vals), Object.keys(d.opened));
  }
}

async function talkRound(w, p, r, tag = '') {
  await inRound(w, p, r);
  const [first, second] = openers(p, r);
  for (const s of w.random() < 0.5 ? [first, second] : [second, first]) s.lock(answer(s, r, tag));
  await w.until(() => first.view().round.canOpen, 'first can open');
  first.open();
  await w.until(() => second.view().round.canOpen, 'second can open');
  second.open();
  await w.until(() => both(p).every(s => s.view().round.canNext), 'both open');
}

test('talk: a full game on a bad network, then guess, then talk again', async () => {
  for (let seed = 1; seed <= 15; seed++) {
    const w = world({ seed, ...BAD_NET }), p = await pair(w);
    assert.equal(p.host.view().mode, null);
    await begin(w, p, 't');
    const v = p.guest.view();
    assert.equal(v.mode, 'talk');
    assert.deepEqual({ ...v.round, question: null }, { index: 0, total: 8, kind: 'talk', question: null, stage: 'answer',
      peerLocked: false, canLock: true, canSkip: true, myOpen: false, peerOpen: false, canOpen: false, canNext: false, myValue: null, peerValue: null });
    assert.deepEqual(Object.keys(v.round.question), ['q']);
    for (let r = 0; r < 8; r++) { await talkRound(w, p, r); both(p)[w.random() < 0.5 ? 0 : 1].next(); }
    await finished(w, p);
    const h = p.host.view(), g = p.guest.view();
    assert.deepEqual([h.me.score, h.peer.score, h.result.mode, h.result.packName, h.result.rounds.length], [0, 0, 'talk', 'Talk t', 8]);
    h.result.rounds.forEach((x, r) => {
      assert.deepEqual(x, { question: x.question, mine: `host-${r}-end`, theirs: `guest-${r}-end`, skipped: false });
      assert.deepEqual(g.result.rounds[r], { question: x.question, mine: x.theirs, theirs: x.mine, skipped: false });
    });

    await begin(w, p, 'a');
    assert.deepEqual([p.guest.view().mode, p.guest.view().round.stage], ['guess', 'wait']);
    p.host.open(); p.host.skip(); // talk only
    assert.equal(p.host.view().round.index, 0);
    await playGame(w, p);
    assert.deepEqual([p.guest.view().result.mode, p.guest.view().result.percent], ['guess', 100]);

    await begin(w, p, 'talkmix');
    assert.deepEqual([p.guest.view().mode, p.guest.view().round.myValue, p.guest.view().me.score], ['talk', null, 0]);
    for (let r = 0; r < 8; r++) { await talkRound(w, p, r, 'again-'); p.guest.next(); }
    await finished(w, p);
    assert.equal(p.host.view().result.rounds[7].theirs, 'again-guest-7-end');
  }
});

test('talk: an answer leaves the device only when its owner opens it, in any order', async () => {
  const w = world({ delay: 50 }), p = await pair(w), h = () => p.host.view().round, g = () => p.guest.view().round;
  await begin(w, p, 't');
  p.host.open(); p.host.next(); p.guest.open(); p.guest.next();
  for (const bad of ['  ', 2, null, undefined]) p.host.lock(bad);
  assert.equal(h().stage, 'answer');
  p.guest.lock('guest-secret');
  await w.run(5000);
  assert.deepEqual([g().stage, h().peerLocked, h().canLock, g().canOpen], ['locked', true, true, false]);
  p.host.lock('host-secret');
  p.host.lock('changed');
  await w.run(5000);
  assert.deepEqual([h().stage, g().stage, h().canOpen, g().canOpen, h().myValue], ['open', 'open', true, true, 'host-secret']);
  p.guest.next(); p.host.next();
  await w.run(5000);
  assertPrivate(w.sent, ['guest-secret', 'host-secret']);
  p.host.open();
  await w.run(5000);
  assert.deepEqual([g().peerOpen, g().peerValue, g().canOpen, g().canNext, h().peerValue, h().canNext], [true, 'host-secret', true, false, null, false]);
  assertPrivate(w.sent, ['guest-secret']);
  p.host.next(); p.guest.next(); // not before both are open
  await w.run(1000);
  assert.deepEqual([h().index, g().index], [0, 0]);
  p.guest.open();
  await w.run(1000);
  assert.deepEqual([h().canNext, g().canNext, h().canSkip, g().canSkip, h().stage], [true, true, false, false, 'open']);
  p.host.skip(); p.guest.skip(); // too late
  assert.deepEqual([h().index, g().index], [0, 0]);
  p.host.next(); p.host.next(); p.guest.next();
  await w.run(5000);
  assert.deepEqual([h().index, g().index], [1, 1]);

  // The guest may just as well go first, and both may open at the same moment.
  p.host.lock('host-1'); p.guest.lock('guest-1');
  await w.run(1000);
  p.guest.open();
  await w.run(1000);
  assert.deepEqual([h().peerValue, g().peerValue, h().canOpen], ['guest-1', null, true]);
  assertPrivate(w.sent, ['host-1']);
  p.host.open(); await w.run(1000); p.host.next(); await w.run(1000);
  p.host.lock('host-2'); p.guest.lock('guest-2');
  await w.run(1000);
  p.host.open(); p.guest.open();
  await w.run(1000);
  assert.deepEqual([h().peerValue, g().peerValue, h().canNext, g().canNext], ['guest-2', 'host-2', true, true]);
});

test('talk: skipping at every stage, unopened answers never sent, opened ones kept', async () => {
  const w = world({ delay: 50 }), p = await pair(w);
  await begin(w, p, 't');
  const skip = async (s, r) => {
    await w.run(PAST_GUARD);
    assert.equal(s.view().round.canSkip, true);
    s.skip();
    await w.run(500);
    if (r < 7) assert.deepEqual(both(p).map(x => x.view().round.index), [r + 1, r + 1]);
  };
  const lock = async (...who) => { for (const s of who) s.lock(answer(s, p.host.view().round.index)); await w.run(500); };
  await skip(p.guest, 0);                                                  // nobody wrote
  await lock(p.host); await skip(p.host, 1);                               // by the one who locked
  await lock(p.host); await skip(p.guest, 2);                              // by the other
  await lock(p.host, p.guest); await skip(p.host, 3);                      // both locked
  await lock(p.host, p.guest); p.host.open(); await w.run(500); await skip(p.host, 4);  // regret after opening
  await lock(p.host, p.guest); p.guest.open(); await w.run(500); await skip(p.host, 5); // the other does not want to
  await lock(p.host, p.guest); p.host.open(); await w.run(500); p.guest.open(); await w.run(500); p.host.next(); await w.run(500);
  await skip(p.guest, 7);
  await finished(w, p);
  const [h, g] = both(p).map(s => s.view().result.rounds.map(x => [x.mine, x.theirs, x.skipped]));
  const none = [null, null, true];
  assert.deepEqual(h, [none, none, none, none, ['host-4-end', null, true], [null, 'guest-5-end', true], ['host-6-end', 'guest-6-end', false], none]);
  assert.deepEqual(g, h.map(([mine, theirs, skipped]) => [theirs, mine, skipped]));
  assertPrivate(w.sent, ['host-1-', 'host-2-', 'host-3-', 'guest-3-', 'guest-4-', 'host-5-']);
});

test('talk: skips that cross a lock, an open, a Next or another skip never jump two rounds', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const w = world({ seed, ...BAD_NET }), p = await pair(w), written = [];
    await begin(w, p, 't');
    for (let r = 0; r < 8; r++) {
      await inRound(w, p, r);
      await w.run(PAST_GUARD);
      const [first, second] = openers(p, r), lock = s => { s.lock(answer(s, r)); written.push(answer(s, r)); };
      switch ((r + seed) % 6) {
        case 0: first.skip(); second.skip(); break;               // at once
        case 1: first.skip(); lock(second); break;                // crosses a lock
        case 2: lock(first); lock(second); second.skip(); break;  // locks cross, then a skip
        case 3: lock(first); lock(second);                        // crosses the first open
          await w.until(() => first.view().round.canOpen);
          first.open(); second.skip(); break;
        case 4: lock(first); lock(second);                        // crosses the second open and its Next attempt
          await w.until(() => first.view().round.canOpen);
          first.open();
          await w.until(() => second.view().round.canOpen);
          second.open(); second.next(); first.skip(); break;
        case 5: first.skip(); first.skip(); first.next(); break;  // a double tap
      }
      for (let i = 0; i < 40; i++) { // neither side ever gets past the next round
        await w.run(500);
        for (const s of both(p)) assert.ok((s.view().round?.index ?? 8) <= r + 1, `seed ${seed} round ${r}`);
      }
    }
    await finished(w, p);
    await w.run(60000);
    const [h, g] = both(p).map(s => s.view().result.rounds);
    assert.deepEqual(g.map(x => [x.theirs, x.mine, x.skipped]), h.map(x => [x.mine, x.theirs, x.skipped]), 'both see the same recap');
    h.forEach((x, r) => {
      const kind = (r + seed) % 6, opened = [x.mine, x.theirs].filter(Boolean).length;
      assert.deepEqual([opened, x.skipped], kind === 3 ? [1, true] : kind === 4 ? [2, false] : [0, true]);
    });
    const shown = h.flatMap(x => [x.mine, x.theirs]);
    assertPrivate(w.sent, written.filter(x => !shown.includes(x)));
  }
});

test('talk: a skip pressed just as the peer moved both on is ignored', async () => {
  const w = world({ delay: 0 }), p = await pair(w);
  await begin(w, p, 't');
  p.host.skip();
  await w.run(100);
  p.guest.skip();
  await w.run(1000);
  assert.deepEqual(both(p).map(s => s.view().round.index), [1, 1]);
  p.guest.skip();
  await w.run(100);
  assert.deepEqual(both(p).map(s => s.view().round.index), [2, 2]);
});

test('talk: a hostile peer cannot open before I have locked, send junk, or move on alone', async () => {
  const w = world({ delay: 20 }), p = await pair(w), h = () => p.host.view().round;
  await begin(w, p, 't');
  await w.run(5000);
  p.guest.node.cut = true; // from here on we speak for the guest
  let n = 5000;
  const real = w.sent.findLast(d => d.role === 'guest');
  const say = async extra => { w.inject({ ...real, n: ++n, ...extra }); await w.run(100); };
  const claim = { locks: { 0: true }, opened: { 0: true }, vals: { 0: 'too early' }, next: 8 };
  await say(claim);
  assert.deepEqual([h().index, h().stage, h().peerOpen, h().peerValue], [0, 'answer', false, null]);
  p.host.lock('mine');
  await w.run(100);
  assert.deepEqual([h().peerOpen, h().canOpen, h().canNext], [false, true, false], 'the earlier claim does not count');
  assertPrivate(w.sent.filter(d => d.role === 'host'), ['mine']);
  p.host = p.host.reopen();
  await w.run(100);
  p.host.open();
  await w.run(100);
  assert.deepEqual([h().peerOpen, h().canNext, h().index], [false, false, 0]);
  await say({ ...claim, vals: { 0: 3 } }); // not a text
  await say({ ...claim, locks: {} });
  await say({ ...claim, opened: { 0: 'yes' }, skip: { 0: 1 } });
  await say({ ...claim, opened: null, skip: [], vals: 'x' });
  assert.deepEqual([h().index, h().peerOpen], [0, false]);
  await say({ ...claim, vals: { 0: 'in turn' }, next: 0 });
  assert.deepEqual([h().peerValue, h().canNext], ['in turn', true]);
});

test('talk: a guest refuses a game whose mode, pack and questions do not belong together', async () => {
  const w = world(), g = w.open('guest'), ids = (p, n) => Array.from({ length: n }, (_, i) => `${p}-${i}`);
  g.setName('Bo');
  await w.run(100);
  const base = { v: 2, id: 'h', role: 'host', name: 'H', partner: w.sent.at(-1).id, g: 1, next: 0 };
  let n = 0;
  const offer = async game => { w.inject({ ...base, n: ++n, game: { no: 1, ...game } }); await w.run(50); return g.view().phase; };
  assert.equal(await offer({ mode: 'talk', packId: 't', qs: ids('t', 6) }), 'lobby');
  assert.equal(await offer({ mode: 'guess', packId: 't', qs: ids('t', 6) }), 'lobby');
  assert.equal(await offer({ mode: 'talk', packId: 'a', qs: ids('a', 8) }), 'lobby');
  assert.equal(await offer({ mode: 'talk', packId: 't', qs: ids('u', 8) }), 'lobby');
  assert.equal(await offer({ mode: 'talk', packId: 't', qs: ids('t', 8) }), 'play');
});

test('talk: refreshing either side at every stage, on a bad network', async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const w = world({ seed, ...BAD_NET }), p = await pair(w);
    await begin(w, p, 't');
    const reload = (...who) => {
      for (const k of who) {
        const before = p[k].view();
        p[k] = p[k].reopen();
        const after = p[k].view();
        assert.deepEqual([after.phase, after.mode, after.round, after.result], [before.phase, before.mode, before.round, before.result]);
      }
    };
    for (let r = 0; r < 8; r++) {
      await inRound(w, p, r);
      const [a, b] = r % 2 ? ['guest', 'host'] : ['host', 'guest'];
      reload(a, b);
      p[a].lock(answer(p[a], r)); reload(a);
      assert.equal(p[a].view().round.myValue, answer(p[a], r));
      if (r === 5) { await w.run(PAST_GUARD); p[a].skip(); reload(a, b); continue; }
      p[b].lock(answer(p[b], r)); reload(b);
      await w.until(() => p[a].view().round.canOpen);
      reload(a, b);
      p[a].open(); reload(a);
      await w.until(() => p[b].view().round.canOpen);
      reload(b);
      p[b].open(); reload(b, a);
      await w.until(() => p[a].view().round.canNext);
      reload(a);
      p[a].next(); reload(a, b);
    }
    await finished(w, p);
    reload('host', 'guest');
    assert.deepEqual(p.host.view().result.rounds.map(x => x.skipped), [false, false, false, false, false, true, false, false]);
    assertPrivate(w.sent, ['guest-5-', 'host-5-']);
  }
});

test('talk: picks 8 different questions, unseen first', async () => {
  const w = world({ seed: 4 }), p = await pair(w), games = [];
  for (let i = 0; i < 3; i++) {
    p.host.start('talkmix');
    await w.run(50);
    games.push(w.sent.findLast(d => d.role === 'host').game.qs);
    for (let r = 0; r < 8; r++) { await w.run(PAST_GUARD); p.host.skip(); }
    await finished(w, p);
  }
  assert.equal(new Set(games.flat()).size, 24, 'three games cover both packs');
});

test('talk: a whole solo game through active()', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const storage = memoryStorage();
  let changes = 0;
  const solo = createSolo({ names: ['Ada', 'Bo'], storage, packs: PACKS, mixed: MIXED, talks: TALKS, talkMix: TALK_MIX, onChange: () => changes++ });
  t.after(solo.destroy);
  const { host, guest } = solo;
  for (const pack of ['u', 'talkmix']) {
    solo.active().start(pack);
    for (let r = 0; r < 8; r++) {
      const [first, second] = [host, guest];
      t.mock.timers.tick(1000);
      assert.equal(solo.active().view().round.index, r);
      assert.equal(solo.active(), host);
      solo.active().lock('h' + r);
      assert.equal(solo.active(), guest);
      if (r === 3) { solo.active().skip(); continue; }
      solo.active().lock('g' + r);
      assert.equal(solo.active(), first);
      solo.active().open();
      assert.equal(solo.active(), second);
      solo.active().open();
      assert.equal(solo.active(), second, 'stays when both are open');
      solo.active().next();
    }
    assert.equal(solo.active(), host);
    assert.deepEqual(host.view().result.rounds.map(x => [x.mine, x.theirs, x.skipped]),
      Array.from({ length: 8 }, (_, r) => (r === 3 ? [null, null, true] : ['h' + r, 'g' + r, false])));
  }
  assert.ok(changes > 50);
  assert.deepEqual([...storage.map.keys()], ['jiddrainte:used']);
});

test('talk: every real pack starts, and ids are unique across both modes', t => {
  for (const id of [REAL_MIX.id, ...REAL.map(p => p.id)]) {
    const solo = createSolo({ names: ['Ada', 'Bo'], storage: memoryStorage() });
    t.after(solo.destroy);
    solo.active().start(id);
    const v = solo.guest.view();
    assert.deepEqual([v.phase, v.mode, typeof v.round?.question.q], ['play', 'talk', 'string'], id);
  }
  const packs = [...REAL, ...GUESS], packIds = [REAL_MIX, GUESS_MIX, ...packs].map(p => p.id), ids = packs.flatMap(p => p.questions.map(q => q.id));
  assert.equal(new Set(packIds).size, packIds.length);
  assert.equal(new Set(ids).size, ids.length);
});
