import test from 'node:test';
import assert from 'node:assert/strict';
import { createSession, createSolo, loadSaved } from '../game.js';
import { PACKS as REAL, MIXED as REAL_MIXED } from '../questions.js';
import { world, pair, begin, playRound, playGame, subjectOf, memoryStorage, PACKS, MIXED } from './sim.js';

const BAD_NET = { loss: 0.35, dup: 0.4, delay: 6000 };

/** No doc may carry a value for a round (as a field or anywhere in its text) unless both have locked it. */
function assertNoLeaks(sent) {
  const locked = {}, values = {};
  for (const d of sent) for (const [r, v] of Object.entries(d.vals)) (values[`${d.g}:${r}`] ??= {})[d.role] = v;
  let checked = 0;
  for (const d of sent) {
    for (const r of Object.keys(d.locks)) (locked[`${d.g}:${r}`] ??= new Set()).add(d.role);
    const text = JSON.stringify(d);
    for (const [at, byRole] of Object.entries(values)) {
      if (locked[at]?.size === 2) continue;
      const [g, r] = at.split(':');
      assert.ok(d.g !== +g || !(r in d.vals), `value of ${at} sent early`);
      for (const v of Object.values(byRole)) if (typeof v === 'string') assert.ok(!text.includes(v), `${v} leaked`);
      checked++;
    }
  }
  assert.ok(checked > 50, 'the check looked at something');
}

test('a full game and a rematch over a lossy, repeating, reordering network', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const w = world({ seed, ...BAD_NET }), p = await pair(w);
    await begin(w, p);
    const miss = new Set([0, 3, 7]); // Bo misses 1 point, Ada misses 2 + 1
    await playGame(w, p, r => !miss.has(r), 'g1-');
    const h = p.host.view(), g = p.guest.view();
    assert.deepEqual([h.me.score, h.peer.score, h.result.me, h.result.peer], [2, 4, 2, 4]);
    assert.deepEqual([g.result.me, g.result.peer, g.result.percent, h.result.percent, g.result.max], [4, 2, 60, 60, 5]);
    assert.equal(h.result.packName, 'Pack a');
    assert.equal(h.result.rounds.length, 8);
    const own = { q: 'own question 6?', you: 'own question 6?' };
    assert.deepEqual(h.result.rounds[6], { kind: 'own', subject: 'me', question: own, truth: 'truth-g1-6-end', guess: 'guess-g1-6-end', match: true, points: 1 });
    assert.deepEqual(g.result.rounds[6], { ...h.result.rounds[6], subject: 'peer' });
    assert.match(g.result.rounds[0].question.q, /^What is \{name\}'s a\d+\?$/);
    assert.match(g.result.rounds[0].question.you, /to \{other\}\?$/);
    const at = h.result.rounds.findIndex(x => x.kind === 'choice'), choice = h.result.rounds[at];
    assert.deepEqual([choice.truth, choice.guess === 1, choice.match], [1, !miss.has(at), !miss.has(at)]);
    assert.equal(choice.question.options[1], 'x');

    p.guest.start('b'); // only the host may
    await w.run(5000);
    assert.equal(p.host.view().phase, 'result');
    await begin(w, p, 'b');
    assert.deepEqual([p.guest.view().me.score, p.guest.view().round.stage, p.guest.view().round.peerLocked], [0, 'wait', false]);
    await playGame(w, p, () => true, 'g2-');
    assert.equal(p.guest.view().result.percent, 100);
    assert.equal(p.guest.view().result.me, 5);
    assertNoLeaks(w.sent);
  }
});

test('refreshing either side at any stage resumes, on a bad network', async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const w = world({ seed, ...BAD_NET }), p = await pair(w);
    await begin(w, p);
    const reload = who => {
      const before = p[who].view();
      p[who] = p[who].reopen();
      const after = p[who].view();
      assert.deepEqual([after.phase, after.round, after.me], [before.phase, before.round, before.me]);
    };
    for (let r = 0; r < 8; r++) {
      await w.until(() => ['host', 'guest'].every(k => p[k].view().round?.index === r));
      const [s, g] = r % 2 ? ['guest', 'host'] : ['host', 'guest'];
      const kind = p[s].view().round.kind, value = kind === 'choice' ? 1 : 'v' + r;
      reload(s); reload(g);
      p[s].lock(value, 'q' + r);
      reload(s); // right after locking
      assert.equal(p[s].view().round.myValue, value);
      assert.equal(p[s].view().round.stage, 'locked');
      p[s].lock(kind === 'choice' ? 0 : 'changed my mind', 'other');
      assert.equal(p[s].view().round.myValue, value);
      await w.until(() => p[g].view().round.canLock && p[g].view().round.peerLocked);
      reload(g);
      p[g].lock(value);
      reload(g);
      if (kind !== 'choice') {
        await w.until(() => p[s].view().round.stage === 'judge');
        reload(s);
        p[s].judge(true);
        reload(s);
      }
      await w.until(() => p[g].view().round.stage === 'reveal' && p[s].view().round.stage === 'reveal');
      reload(g);
      p[g].next();
      reload(g);
    }
    await w.until(() => p.host.view().result && p.guest.view().result);
    assert.equal(p.host.view().result.percent, 100);
    reload('host');
    assert.equal(p.host.view().result.percent, 100);
  }
});

test('Next: both at once, twice, late, and too early', async () => {
  const w = world({ delay: 50 }), p = await pair(w);
  await begin(w, p);
  const index = () => [p.host.view().round.index, p.guest.view().round.index];
  p.host.next(); p.guest.next();
  await w.run(500);
  assert.deepEqual(index(), [0, 0], 'not before anyone locked');
  p.host.lock(p.host.view().round.kind === 'choice' ? 1 : 't');
  p.host.next();
  await w.run(500);
  assert.deepEqual(index(), [0, 0], 'not before both locked');
  p.guest.lock(p.guest.view().round.kind === 'choice' ? 1 : 'g');
  await w.run(500);
  if (p.host.view().round.stage === 'judge') {
    p.host.next(); p.guest.next(); p.guest.judge(true);
    await w.run(500);
    assert.deepEqual(index(), [0, 0], 'not before the verdict, which only the subject gives');
    assert.equal(p.guest.view().round.stage, 'judge');
    p.host.judge(true);
    await w.run(500);
  }
  p.host.next(); p.guest.next(); // at once
  await w.run(5000);
  assert.deepEqual(index(), [1, 1]);
  await playRound(w, p, 1);
  p.host.next(); p.host.next();  // twice
  await w.run(5000);
  assert.deepEqual(index(), [2, 2]);
  await playRound(w, p, 2);
  p.host.next();
  await w.run(200);
  p.guest.next();                // stale: already advanced by the host
  await w.run(5000);
  assert.deepEqual(index(), [3, 3]);
});

test('a text round cannot be passed without a verdict', async () => {
  const w = world({ delay: 50 }), p = await pair(w);
  await begin(w, p);
  for (let r = 0; r < 6; r++) { await playRound(w, p, r); p.guest.next(); }
  await w.until(() => [p.host, p.guest].every(s => s.view().round.index === 6));
  assert.equal(p.guest.view().round.question, null);
  assert.deepEqual([p.guest.view().round.canLock, p.guest.view().round.stage], [false, 'wait']);
  p.guest.lock('too early');
  p.host.lock('truth only'); // no question written
  p.host.lock('   ', 'Question?');
  assert.equal(p.host.view().round.stage, 'answer');
  p.host.lock('the truth', 'My question?');
  await w.run(500);
  assert.deepEqual(p.guest.view().round.question, { q: 'My question?', you: 'My question?' });
  assert.equal(p.guest.view().round.peerValue, null);
  p.guest.lock('a guess');
  await w.run(500);
  for (const s of [p.host, p.guest]) { assert.equal(s.view().round.stage, 'judge'); s.next(); }
  p.guest.judge(true);
  await w.run(500);
  assert.equal(p.guest.view().round.index, 6);
  p.host.judge(false);
  await w.run(500);
  assert.deepEqual([p.guest.view().round.match, p.guest.view().round.peerValue, p.guest.view().me.score], [false, 'the truth', 4]);
});

test('a third person is told the room is full and disturbs nothing', async () => {
  const w = world(BAD_NET), p = await pair(w);
  const third = w.open('guest');
  await w.until(() => third.view().phase === 'full');
  third.setName('Eve');
  await begin(w, p);
  assert.equal(third.view().phase, 'full');
  third.lock(1); third.next(); third.start('a');
  await playGame(w, p);
  assert.equal(p.host.view().peer.name, 'Bo');
  assert.equal(third.view().phase, 'full');
  assert.equal(third.view().round, null);
});

test('malformed and hostile docs neither crash, skip, leak nor bloat', async () => {
  const w = world({ delay: 20 }), p = await pair(w);
  await begin(w, p);
  await w.run(5000);
  const real = w.sent.findLast(d => d.role === 'guest');
  p.host.lock(p.host.view().round.kind === 'choice' ? 1 : 'my secret');
  await w.run(100);
  const before = p.host.view();
  const junk = [null, 7, 'x', [], {}, { v: 1 }, { ...real, v: 1, n: 1e6 }, { ...real, id: 5 }, { ...real, id: '<b>' }, { ...real, n: '9999' },
    { ...real, n: -1 }, { ...real, n: NaN }, { ...real, n: 1e300 }, { ...real, role: 'admin' }, { ...real, id: 'someone-else', n: 1e6, name: 'Eve' }];
  junk.forEach(w.inject);
  await w.run(1000);
  assert.deepEqual(p.host.view(), before);

  w.inject({ ...real, n: 5000, name: ' <img src=x>\u202e\u0000' + 'n'.repeat(500), partner: 'x', game: { no: 99, packId: 'b', qs: [] },
    locks: [true, true], vals: { 0: 'early' }, own: 'x', verdicts: { 0: true, 5: 'yes', 77: true }, next: 1e9 });
  await w.run(100);
  assert.equal(p.host.view().peer.name.length, 24);
  assert.deepEqual([p.host.view().round.index, p.host.view().round.stage], [0, 'locked']);
  w.inject(JSON.parse(`{"v":2,"id":"${real.id}","role":"guest","n":5001,"name":"Bo","g":1,"next":10,"__proto__":{"x":1},
    "locks":{"__proto__":true,"1":1,"2":"true"},"vals":{"0":{"a":1},"1":99,"2":1.5},"own":{"9":"unlocked"},"verdicts":null}`));
  await w.run(100);
  assert.deepEqual([p.host.view().round.index, p.host.view().round.stage, p.host.view().round.peerLocked], [0, 'locked', false]);
  assert.equal(w.sent.findLast(d => d.role === 'host').vals[0], undefined);

  // A complete game claimed in one go, without ever sending the own question.
  const all = f => Object.fromEntries(Array.from({ length: 8 }, (_, r) => [r, f(r)]));
  w.inject({ ...real, n: 5002, locks: all(() => true), vals: all(() => 'z'.repeat(5000)), verdicts: all(() => true), own: {}, next: 10 });
  await w.run(100);
  assert.equal(p.host.view().round.index, 0);
  assert.ok((p.host.view().round.peerValue ?? '').length <= 600);
});

test('a hostile host cannot give a guest a broken game', async () => {
  const w = world(), g = w.open('guest');
  g.setName('Bo');
  await w.run(100);
  const id = w.sent.at(-1).id, base = { v: 2, id: 'h', role: 'host', name: 'H', partner: id, g: 1, next: 0 };
  [null, {}, { no: 1, packId: 'a', qs: 'abcdef' }, { no: 1, packId: '__proto__', qs: Array(6).fill('a-1') },
    { no: 1, packId: 'a', qs: Array(6).fill('nope') }, { no: 1, packId: 'a', qs: Array(7).fill('a-1') }]
    .forEach((game, n) => w.inject({ ...base, n, game }));
  await w.run(100);
  assert.equal(g.view().phase, 'lobby');
});

test('a player who was cut off catches up', async () => {
  const w = world({ delay: 50 }), p = await pair(w);
  await begin(w, p);
  await playRound(w, p, 0);
  p.guest.node.cut = true;
  p.host.next(); // the host moves on alone
  await w.run(15000);
  assert.deepEqual([p.host.view().peer.online, p.guest.view().peer.online, p.guest.view().round.index], [false, false, 0]);
  p.guest.node.cut = false;
  await w.run(5500);
  assert.deepEqual([p.guest.view().round.index, p.guest.view().round.stage, p.guest.view().peer.online, p.host.view().peer.online], [1, 'answer', true, true]);

  // Now the guess is made while the guest cannot hear it.
  const answer = p.guest.view().round.kind === 'choice' ? 1 : 'alone';
  p.guest.lock(answer);
  await w.run(500);
  p.guest.node.cut = true;
  p.host.lock(answer);
  await w.run(5000);
  assert.deepEqual([p.guest.view().round.stage, p.guest.view().round.peerValue], ['locked', null]);
  p.guest.node.cut = false;
  await w.run(5500);
  assert.equal(p.guest.view().round.peerValue, answer);
  if (p.guest.view().round.stage === 'judge') p.guest.judge(true);
  await w.run(500);
  p.host.next();
  for (let r = 2; r < 7; r++) { await playRound(w, p, r); p.host.next(); }
  await playRound(w, p, 7);
  p.host.node.cut = true;
  p.guest.next();
  await w.run(20000);
  assert.equal(p.host.view().phase, 'play');
  p.host.node.cut = false;
  await w.run(5500);
  assert.equal(p.host.view().phase, 'result');
  assert.deepEqual(p.host.view().result.me, p.guest.view().result.peer);
});

test('a rematch reaches a guest who is still on the last reveal', async () => {
  const w = world({ delay: 50 }), p = await pair(w);
  await begin(w, p);
  for (let r = 0; r < 7; r++) { await playRound(w, p, r); p.guest.next(); }
  await playRound(w, p, 7);
  p.guest.node.cut = true;
  p.host.next(); p.host.start('b');
  await w.run(1000);
  p.guest.node.cut = false;
  await w.run(6000);
  assert.deepEqual([p.guest.view().phase, p.guest.view().round.index, p.guest.view().me.score, p.host.view().round.index], ['play', 0, 0, 0]);
});

test('a returning peer is answered at once, without reply storms', async () => {
  const w = world({ delay: 20 }), p = await pair(w);
  await w.run(20000);
  p.guest = p.guest.reopen();
  await w.run(150);
  assert.equal(p.guest.view().peer.online, true);
  const from = w.sent.length;
  await w.run(60000);
  const perMinute = w.sent.length - from;
  assert.ok(perMinute >= 28 && perMinute <= 34, `${perMinute} docs a minute from two players`);
});

test('phases before the game, saved role, and subscriptions', async () => {
  const w = world({ delay: 20 }), host = w.open('host'), guest = w.open('guest');
  let calls = 0;
  const off = host.subscribe(v => { calls++; assert.ok(v.phase); });
  assert.equal(host.view().phase, 'name');
  await w.run(5000);
  assert.deepEqual([host.view().phase, guest.view().phase, host.view().peer], ['name', 'name', null]);
  host.setName('  Ada  ');
  await w.run(100);
  assert.equal(host.view().phase, 'waiting');
  assert.deepEqual(guest.view().peer.name, 'Ada');
  guest.setName('B'.repeat(50));
  await w.run(100);
  assert.deepEqual([host.view().phase, guest.view().phase, host.view().peer.name.length], ['lobby', 'lobby', 24]);
  const settled = calls;
  await w.run(30000);
  assert.equal(calls, settled, 'heartbeats do not re-render');
  off();
  host.start('nope');
  host.start('a');
  assert.equal(calls, settled);
  assert.deepEqual(loadSaved('room', host.storage), { role: 'host', name: 'Ada' });
  assert.equal(loadSaved('other', host.storage), null);
  host.destroy();
  const again = w.open('guest', host.storage); // the saved role wins
  assert.equal(again.view().me.role, 'host');
  again.destroy(); guest.destroy();
  await w.run(1); // closes even when destroyed before the connection was ready
  assert.equal(w.timers.size + w.nodes.size, 0);
});

test('blocked or corrupt storage does not break anything', async () => {
  const w = world(), boom = () => { throw new Error('blocked'); };
  const corrupt = memoryStorage();
  corrupt.setItem('jiddrainte:room', '{"doc":{"v":2'); corrupt.setItem('jiddrainte:used', '{}');
  const p = { host: w.open('host', { getItem: boom, setItem: boom }), guest: w.open('guest', corrupt) };
  p.host.setName('Ada'); p.guest.setName('Bo');
  await w.run(100);
  await begin(w, p);
  await playGame(w, p);
  assert.equal(p.host.view().result.percent, 100);
});

/** Starts `count` games of a pack and returns their question ids. */
async function picks(count, packId, extra = []) {
  const w = world({ seed: 9 }), out = [];
  PACKS.push(...extra);
  try {
    const p = await pair(w);
    for (let i = 0; i < count; i++) {
      p.host.start(packId);
      await w.run(50);
      if (p.host.view().phase !== 'play') break;
      out.push(w.sent.findLast(d => d.role === 'host').game.qs);
      await playGame(w, p);
    }
  } finally { PACKS.splice(PACKS.length - extra.length, extra.length); }
  return out;
}
const isChoice = (packs, id) => !!packs.flatMap(p => p.questions).find(q => q.id === id).options;
/** 5 text and 1 choice, whoever the choice is about. */
function assertBalanced(packs, qs) {
  assert.equal(new Set(qs).size, 6);
  assert.equal(qs.filter(id => isChoice(packs, id)).length, 1);
}

test('picks 5 text + 1 choice, balanced per subject, unseen first', async () => {
  const picked = await picks(6, 'a');
  picked.forEach(qs => assertBalanced(PACKS, qs));
  assert.equal(new Set(picked.slice(0, 2).flat()).size, 12, 'nothing repeats while there are unseen questions');
  assert.equal(new Set(picked.slice(0, 3).flat()).size, 15, 'three games cover all 12 text questions and 3 choices');
  assert.equal(new Set(picked.flat()).size, 18, 'six games cover the whole pack');
  const about = (await picks(20, 'a')).map(qs => qs.findIndex(id => isChoice(PACKS, id)) % 2);
  assert.equal(new Set(about).size, 2, 'the choice is not always about the same player');

  const pack = (id, choices, texts) => ({ id, name: id, blurb: '', questions: [
    ...Array.from({ length: choices }, (_, i) => ({ id: `${id}-c${i}`, q: 'q', you: 'y', options: ['a', 'b'] })),
    ...Array.from({ length: texts }, (_, i) => ({ id: `${id}-t${i}`, q: 'q', you: 'y' }))] });
  for (const [c, t, expected] of [[12, 0, 0], [12, 1, 1], [1, 9, 5], [0, 8, 6], [2, 4, 4], [4, 10, 5]]) {
    const [qs] = await picks(1, 'odd', [pack('odd', c, t)]);
    assert.equal(new Set(qs).size, 6);
    const slots = qs.flatMap((id, r) => (id.includes('-t') ? [r % 2] : []));
    assert.equal(slots.length, expected);
    assert.ok(Math.abs(slots.filter(x => x).length - slots.filter(x => !x).length) <= 1);
  }
  assert.deepEqual(await picks(1, 'small', [pack('small', 3, 2)]), [], 'a pack that is too small does not start');
});

test('the mixed pack draws from every pack except adult ones, and a guest refuses a cheating one', async () => {
  const games = await picks(6, 'blandat'), all = games.flat();
  games.forEach(qs => assertBalanced(PACKS, qs));
  assert.equal(new Set(games.slice(0, 4).flat()).size, 24, 'nothing repeats while there are unseen questions');
  assert.equal(new Set(all).size, 30, 'all 24 text questions and 6 choices');
  assert.ok(all.every(id => !id.startsWith('hot')));

  const w = world(), g = w.open('guest');
  g.setName('Bo');
  await w.run(100);
  const doc = { v: 2, id: 'h', role: 'host', name: 'H', partner: w.sent.at(-1).id, g: 1, next: 0 };
  w.inject({ ...doc, n: 1, game: { no: 1, packId: 'blandat', qs: ['a-0', 'a-1', 'a-2', 'b-0', 'b-1', 'hot-0'] } });
  await w.run(100);
  assert.equal(g.view().phase, 'lobby');
});

test('the guesser cannot lock before the subject', async () => {
  const w = world({ delay: 50 }), p = await pair(w);
  await begin(w, p);
  const answer = p.host.view().round.kind === 'choice' ? 1 : 'x';
  const g = () => p.guest.view().round;
  assert.deepEqual([g().stage, g().canLock, p.host.view().round.stage], ['wait', false, 'answer']);
  assert.ok(g().question, 'the question itself is shown while waiting');
  p.guest.lock(answer);
  await w.run(10000);
  assert.deepEqual([g().stage, g().myValue, p.host.view().round.peerLocked], ['wait', null, false]);
  assert.ok(w.sent.every(d => !Object.keys(d.locks).length));
  p.host.lock(answer);
  assert.equal(p.host.view().round.stage, 'locked');
  await w.run(200);
  assert.deepEqual([g().stage, g().peerLocked, g().peerValue], ['answer', true, null]);
});

test('a hostile guesser who claims a lock first gains nothing, in any order of arrival', async () => {
  const w = world({ delay: 20 }), p = await pair(w);
  await begin(w, p);
  await w.run(5000);
  p.guest.node.cut = true; // from here on we speak for the guest
  const real = w.sent.findLast(d => d.role === 'guest'), choice = p.host.view().round.kind === 'choice';
  const claim = { ...real, n: 5000, locks: { 0: true }, vals: { 0: choice ? 1 : 'claimed' } };
  w.inject(claim);
  await w.run(100);
  assert.deepEqual([p.host.view().round.stage, p.host.view().round.peerLocked], ['answer', false]);
  p.host = p.host.reopen(); // the ignored claim is not restored either
  p.host.lock(choice ? 1 : 'my secret');
  w.inject(claim); w.inject({ ...claim, n: 4999 }); // the same claim again, and an older one, after my lock
  await w.run(9000);
  assert.deepEqual([p.host.view().round.stage, p.host.view().round.peerLocked, p.host.view().round.peerValue], ['locked', false, null]);
  assert.ok(w.sent.filter(d => d.role === 'host').every(d => !(0 in d.vals)));
  w.inject({ ...claim, n: 5001 }); // a guess made after my lock counts
  await w.run(100);
  assert.equal(p.host.view().round.stage, choice ? 'reveal' : 'judge');
});

test('a choice outside the options is refused from me and from the peer', async () => {
  const two = { id: 'two', name: 'Two', blurb: '', questions: Array.from({ length: 6 }, (_, i) => ({ id: 'two-' + i, q: 'q', you: 'y', options: ['a', 'b'] })) };
  PACKS.push(two);
  try {
    const w = world({ delay: 20 }), p = await pair(w);
    await begin(w, p, 'two');
    for (const bad of [2, 3, -1, 0.5, '0', null, undefined, {}]) p.host.lock(bad);
    assert.equal(p.host.view().round.stage, 'answer');
    p.host.lock(0);
    await w.run(5000);
    const real = w.sent.findLast(d => d.role === 'guest');
    w.inject({ ...real, n: 5000, locks: { 0: true }, vals: { 0: 3 } });
    await w.run(100);
    assert.deepEqual([p.host.view().round.stage, p.host.view().round.peerValue], ['locked', null]);
  } finally { PACKS.pop(); }
});

test('solo: a whole game and a rematch through active(), without a connection or saved room', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const none = name => () => assert.fail(name + ' was used');
  globalThis.mqtt = { connect: none('mqtt') };
  t.mock.method(globalThis, 'fetch', none('fetch'));
  t.mock.method(globalThis, 'WebSocket', none('WebSocket'));
  t.after(() => delete globalThis.mqtt);
  const storage = memoryStorage();
  let changes = 0;
  const solo = createSolo({ names: ['Ada', 'Bo'], storage, packs: PACKS, mixed: MIXED, onChange: () => { changes++; solo.active().view(); } });
  assert.deepEqual([solo.host, solo.guest].map(s => [s.view().phase, s.view().me.name, s.view().peer.name, s.view().peer.online, s.view().status]),
    [['lobby', 'Ada', 'Bo', true, 'online'], ['lobby', 'Bo', 'Ada', true, 'online']]);
  for (let game = 0; game < 2; game++) {
    assert.equal(solo.active(), solo.host);
    solo.active().start('blandat');
    for (let r = 0; r < 8; r++) {
      const subject = r % 2 ? solo.guest : solo.host, guesser = r % 2 ? solo.host : solo.guest;
      const { kind, index } = solo.active().view().round, value = kind === 'choice' ? 1 : 'answer ' + r;
      assert.equal(index, r);
      assert.equal(solo.active(), subject);
      solo.active().lock(value, 'question ' + r);
      assert.equal(solo.active(), guesser);
      t.mock.timers.tick(20000);
      assert.equal(solo.active(), guesser);
      assert.equal(guesser.view().round.peerValue, null);
      solo.active().lock(value);
      if (kind !== 'choice') { assert.equal(solo.active(), subject); solo.active().judge(true); }
      assert.equal(solo.active(), kind === 'choice' ? guesser : subject, 'reveal stays where it was');
      assert.equal(solo.active().view().round.stage, 'reveal');
      solo.active().next();
    }
    assert.equal(solo.active(), solo.host);
    assert.deepEqual([solo.host.view().result.percent, solo.guest.view().result.percent, solo.host.view().result.me], [100, 100, 5]);
  }
  assert.ok(changes > 50);
  assert.deepEqual([...storage.map.keys()], ['jiddrainte:used']);
  assert.equal(JSON.parse(storage.getItem('jiddrainte:used')).length, 12);
  solo.destroy();
  const after = changes;
  t.mock.timers.tick(60000);
  assert.equal(changes, after);
});

test('every real pack, and the mixed one, starts a complete game', t => {
  for (const id of [REAL_MIXED.id, ...REAL.map(p => p.id)]) for (let i = 0; i < 20; i++) {
    const storage = memoryStorage(), solo = createSolo({ names: ['Ada', 'Bo'], storage });
    t.after(solo.destroy); // a failed check must not leave timers running
    solo.active().start(id);
    assert.equal(solo.guest.view().phase, 'play', id);
    const qs = JSON.parse(storage.getItem('jiddrainte:used'));
    assert.equal(qs.length, 6);
    const written = REAL.find(p => p.id === id)?.questions.every(q => !q.options); // "Which one of us?" has no choices
    assert.equal(qs.filter(q => isChoice(REAL, q)).length, written ? 0 : 1, id);
    if (id === REAL_MIXED.id) assert.ok(!REAL.some(p => p.adult && p.questions.some(q => qs.includes(q.id))));
  }
});
