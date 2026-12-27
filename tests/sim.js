// A deterministic world: fake clock, fake storage and a transport that loses, repeats, delays and reorders.
import { createSession } from '../game.js';

export function rng(seed) { // mulberry32
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const MIXED = { id: 'blandat', name: 'Mixed', blurb: '', icon: 'blandat' };
export const PACKS = ['a', 'b', 'hot'].map(id => ({ // 12 text and 6 choice each, with 2 to 4 options
  id, name: 'Pack ' + id, blurb: '', icon: id, ...(id === 'hot' && { adult: true }),
  questions: Array.from({ length: 18 }, (_, i) => ({
    id: `${id}-${i}`, q: `What is {name}'s ${id}${i}?`, you: `What is your ${id}${i} to {other}?`,
    ...(i % 3 === 2 && { options: ['w', 'x', 'y', 'z'].slice(0, 2 + (i % 9 - 2) / 3) }),
  })),
}));

export const TALK_MIX = { id: 'talkmix', name: 'Talk mix', blurb: '', icon: 'talkmix', adult: true };
export const TALKS = ['t', 'u'].map(id => ({
  id, name: 'Talk ' + id, blurb: '', icon: id, ...(id === 'u' && { adult: true }),
  questions: Array.from({ length: 12 }, (_, i) => ({ id: `${id}-${i}`, q: `What about {other} and ${id}${i}?` })),
}));

export const MATCH_MIX = { id: 'matchmix', name: 'Match mix', blurb: '', icon: 'matchmix' };
export const MATCHES = [{ id: 'm', name: 'Match m', blurb: '', icon: 'm', questions: Array.from({ length: 16 }, (_, i) => ({ id: `m-${i}`, q: `Do m-${i} with {other}` })) }];

export const memoryStorage = () => {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => void map.set(k, String(v)), removeItem: k => map.delete(k), map };
};

export function world({ seed = 1, loss = 0, dup = 0, delay = 0 } = {}) {
  const random = rng(seed);
  let time = 1e6, id = 0;
  const timers = new Map(), queue = [], nodes = new Set(), sent = [];

  const connect = async ({ onDoc, onStatus }) => {
    const node = { onDoc, cut: false };
    nodes.add(node);
    onStatus('online');
    return {
      send(doc) {
        const wire = JSON.stringify(doc);
        sent.push(JSON.parse(wire));
        if (!node.cut) broadcast(wire);
      },
      close: () => nodes.delete(node),
      node,
    };
  };
  const broadcast = wire => {
    for (const to of nodes) for (let i = 0; i < (random() < dup ? 2 : 1); i++)
      if (random() >= loss) queue.push({ at: time + random() * delay, to, wire });
  };

  const w = {
    sent, random, timers, nodes, now: () => time,
    inject: doc => broadcast(JSON.stringify(doc)),
    async run(ms) {
      for (const end = time + ms; ;) {
        await null; await null; await null; // let connect() promises settle
        queue.sort((a, b) => a.at - b.at);
        const timer = [...timers.values()].sort((a, b) => a.at - b.at)[0];
        const at = Math.min(queue[0]?.at ?? Infinity, timer?.at ?? Infinity);
        if (at > end) { time = end; return; }
        time = Math.max(time, at);
        if (queue[0]?.at <= (timer?.at ?? Infinity)) {
          const m = queue.shift();
          if (nodes.has(m.to) && !m.to.cut) m.to.onDoc(JSON.parse(m.wire));
        } else { timer.at += timer.every; timer.fn(); }
      }
    },
    /** Runs until check() is true, at most `ms`. */
    async until(check, what = String(check), ms = 300000) {
      for (let t = 0; t < ms; t += 100) { if (check()) return; await w.run(100); }
      throw new Error('Timed out: ' + what);
    },
    open: (role, storage = memoryStorage(), key = 'room') => {
      const before = new Set(nodes);
      const session = createSession({
        key, role, connect, storage, packs: PACKS, mixed: MIXED, talks: TALKS, talkMix: TALK_MIX, matches: MATCHES, matchMix: MATCH_MIX, random, now: () => time,
        setInterval: (fn, every) => (timers.set(++id, { fn, every, at: time + every }), id),
        clearInterval: t => timers.delete(t),
      });
      return Object.assign(session, { storage, node: [...nodes].find(n => !before.has(n)), reopen: () => { session.destroy(); return w.open(role, storage, key); } });
    },
  };
  return w;
}

/** Opens a named host and guest and waits until both are in the lobby. */
export async function pair(w) {
  const p = { host: w.open('host'), guest: w.open('guest') };
  p.host.setName('Ada');
  p.guest.setName('Bo');
  await w.until(() => p.host.view().phase === 'lobby' && p.guest.view().phase === 'lobby', 'lobby');
  return p;
}

export async function begin(w, p, pack = 'a') {
  p.host.start(pack);
  await w.until(() => p.guest.view().round?.index === 0, 'guest in round 0');
}

export const subjectOf = (p, r) => (r % 2 ? [p.guest, p.host] : [p.host, p.guest]);

/** Plays round r up to the reveal. `hit` decides whether the guess is right. */
export async function playRound(w, p, r, hit = true, tag = '') {
  const both = [p.host, p.guest];
  await w.until(() => both.every(s => s.view().round?.index === r), 'both in round ' + r);
  const [subject, guesser] = subjectOf(p, r), kind = subject.view().round.kind;
  const truth = kind === 'choice' ? 1 : `truth-${tag}${r}-end`, guess = kind === 'choice' ? (hit ? 1 : 0) : `guess-${tag}${r}-end`;
  subject.lock(truth, kind === 'own' ? `own question ${r}?` : undefined);
  await w.until(() => guesser.view().round.canLock, 'guesser can lock');
  guesser.lock(guess);
  if (kind !== 'choice') {
    await w.until(() => subject.view().round.stage === 'judge', 'judge ' + r);
    subject.judge(hit);
  }
  await w.until(() => both.every(s => s.view().round.stage === 'reveal'), 'reveal ' + r);
  return { truth, guess, kind };
}

export async function playGame(w, p, hits = () => true, tag = '') {
  for (let r = 0; r < 8; r++) {
    await playRound(w, p, r, hits(r), tag);
    subjectOf(p, r)[w.random() < 0.5 ? 0 : 1].next();
  }
  await w.until(() => p.host.view().phase === 'result' && p.guest.view().phase === 'result', 'result');
}
