import test from 'node:test';
import assert from 'node:assert/strict';
import { bookText, importRooms, keepGame, readBook, removeGame } from '../book.js';
import { createSolo, peekRoom } from '../game.js';
import { MATCHES as REAL, MATCH_MIX as REAL_MIX } from '../matches.js';
import { MIXED, PACKS as REAL_PACKS } from '../questions.js';
import { TALKS as REAL_TALKS, TALK_MIX } from '../talks.js';
import { begin, memoryStorage, pair, playRound, world } from './sim.js';

const ADA = [2, 2, 2, 1, 1, 1, 0, 0, 0, 2, 2, 0], BO = [2, 1, 0, 2, 1, 0, 2, 1, 0, 2, 0, 0];
const pickAll = (s, picks) => { for (const v of picks) s.pick(v); };

test('match: only shared wishes show, and picks are sent only when both are done, on a bad network', async () => {
  for (let seed = 1; seed <= 15; seed++) {
    const w = world({ seed, loss: 0.35, dup: 0.4, delay: 6000 }), p = await pair(w);
    await begin(w, p, 'm');
    const qs = p.host.view().round && w.sent.findLast(d => d.game).game.qs;
    assert.equal(qs.length, 12);
    pickAll(p.host, ADA);
    assert.equal(p.host.view().round.stage, 'review');
    p.host.finish();
    p.host.pick(0); p.host.undo(); // final
    pickAll(p.guest, BO);
    await w.run(20000);
    assert.equal(p.host.view().round.stage, 'locked');
    assert.ok(w.sent.every(d => d.picks === null), 'nothing is sent while one is still choosing');
    assert.deepEqual(p.host.story().rounds, []);
    p.guest.finish();
    await w.until(() => [p.host, p.guest].every(s => s.view().phase === 'result'), 'result');
    for (const s of [p.host, p.guest]) {
      const { rounds, mode } = s.view().result;
      assert.equal(mode, 'match');
      const number = x => qs.indexOf(x.question.q.match(/m-\d+/)[0]);
      assert.deepEqual(rounds.filter(x => x.both).map(number), [0, 9]);
      assert.deepEqual(rounds.filter(x => !x.both).map(number), [1, 3, 4]);
      assert.ok(rounds.every(x => Object.keys(x).join() === 'question,both'));
    }
    await begin(w, p, 'a'); // and on to another kind of game
    assert.equal(p.guest.view().mode, 'guess');
  }
});

test('match: undo, reload and a second tab keep the picks', async () => {
  const w = world(), p = await pair(w);
  await begin(w, p, 'm');
  p.guest.pick(2); p.guest.pick(0); p.guest.undo(); p.guest.pick(1); p.guest.pick(7); p.guest.pick('2');
  assert.equal(p.guest.view().round.index, 2);
  p.guest.next(); p.guest.skip(); p.guest.lock('x'); p.guest.open(); p.guest.finish();
  assert.equal(p.guest.view().round.index, 2);
  const again = p.guest.reopen();
  await w.run(1000);
  assert.equal(again.view().round.index, 2);
  const second = w.open('guest', again.storage);
  second.pick(0);
  again.pick(2); // meant for the wish the second tab already answered
  assert.equal(again.view().round.index, 3);
});

test('match: solo lets one finish before the other', () => {
  const solo = createSolo({ names: ['Ada', 'Bo'], storage: memoryStorage(), matches: REAL });
  solo.host.start(REAL[0].id);
  for (let i = 0; i < 12; i++) { assert.equal(solo.active(), solo.host); solo.host.pick(2); }
  assert.equal(solo.active(), solo.host);
  solo.host.finish();
  assert.equal(solo.active(), solo.guest);
  pickAll(solo.guest, Array(12).fill(2));
  solo.guest.finish();
  assert.equal(solo.host.view().result.rounds.length, 12);
  solo.destroy();
});

test('match: the real packs are complete and ids are unique across the game', () => {
  const all = [...REAL_PACKS, ...REAL_TALKS, ...REAL], ids = [...all, MIXED, TALK_MIX, REAL_MIX].map(p => p.id);
  assert.equal(new Set(ids).size, ids.length);
  const qs = all.flatMap(p => p.questions);
  assert.equal(new Set(qs.map(q => q.id)).size, qs.length);
  for (const p of REAL) assert.ok(p.questions.length >= 20 && p.questions.every(q => /^[\w-]+$/.test(q.id) && !/\{(?!other\})/.test(q.q)));
});

test('story: has opened answers only, from the first finished round', async () => {
  let w = world();
  const p = await pair(w);
  assert.equal(p.host.story(), null);
  await begin(w, p, 'a');
  assert.deepEqual(p.host.story().rounds, []);
  await playRound(w, p, 0);
  assert.equal(p.host.story().rounds.length, 1);
  assert.equal(p.host.story().id, p.guest.story().id);

  const t = await pair(w = world());
  await begin(w, t, 't');
  t.host.lock('ada opened'); t.guest.lock('bo sealed');
  await w.until(() => t.host.view().round.canOpen);
  t.host.open();
  await w.run(1000);
  t.guest.skip();
  await w.run(5000);
  assert.deepEqual(t.guest.story().rounds.map(x => [x.mine, x.theirs]), [[null, 'ada opened']]);
});

const game = (id, n = 1) => ({ id, kind: 'Spill it', pack: 'P', names: ['Ada', 'Bo'], rounds: Array.from({ length: n }, (_, i) => ({ q: `q${i}?`, lines: [{ role: 'host', who: 'Ada', text: `a${i}` }], tag: '', hit: false })) });

test('book: grows with the game, keeps its first date, and a removed game stays away', () => {
  const s = memoryStorage();
  keepGame(null, 1, s); keepGame(game('x', 0), 1, s);
  assert.deepEqual(readBook(s), []);
  keepGame(game('x'), 10, s); keepGame(game('y'), 20, s); keepGame(game('x', 2), 30, s);
  assert.deepEqual(readBook(s).map(g => [g.id, g.at, g.rounds.length]), [['y', 20, 1], ['x', 10, 2]]);
  assert.match(bookText(readBook(s)), /q1\?\n {2}Ada: a1/);
  removeGame('x', s); keepGame(game('x', 3), 40, s);
  assert.deepEqual(readBook(s).map(g => g.id), ['y']);
  assert.equal(keepGame(game('z'), 1, { getItem: () => null, setItem() { throw new Error('full'); } }), false);
  s.setItem('jiddrainte:book', '{"games":[null,{"id":1},{"id":"a","rounds":[{}]}]}');
  assert.deepEqual(readBook(s), []);
});

test('book: takes in rooms from before the book, once', () => {
  const s = memoryStorage(), room = 'A'.repeat(22);
  Object.defineProperty(s, 'length', { get: () => s.map.size });
  s.key = i => [...s.map.keys()][i];
  const fields = { v: 2, name: 'Ada', n: 9, g: 1, locks: { 0: true }, vals: { 0: 'mine' }, opened: { 0: true }, skip: {}, own: {}, verdicts: {}, next: 1 };
  const qs = REAL_TALKS[0].questions.slice(0, 8).map(q => q.id);
  const saved = JSON.stringify({
    doc: { ...fields, id: 'h', role: 'host', partner: 'g', game: { no: 1, mode: 'talk', packId: REAL_TALKS[0].id, qs } }, secret: { 0: 'mine' },
    peer: { ...fields, id: 'g', role: 'guest', name: 'Bo', vals: { 0: 'yours' } },
  });
  s.setItem('jiddrainte:' + room, saved);
  s.setItem('jiddrainte:used', '[]');
  const read = r => ({ ...game(r.story().id), rounds: r.story().rounds.map(x => ({ q: x.question.q, lines: [{ who: 'Bo', text: x.theirs }] })) });
  importRooms(key => peekRoom(key, read, s), s);
  assert.deepEqual(readBook(s).map(g => [g.id, g.at, g.rounds[0].lines[0].text]), [['h:1', null, 'yours']]);
  assert.equal(s.getItem('jiddrainte:' + room), saved, 'the room is untouched');
  importRooms(() => assert.fail('only once'), s);
});
