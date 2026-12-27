// Game rules and state. Each player owns one document; everything shown is derived from (my doc, peer doc).
import { connect as netConnect } from './net.js';
import { MATCH_MIX, MATCHES } from './matches.js';
import { MIXED, PACKS } from './questions.js';
import { TALK_MIX, TALKS } from './talks.js';

const TOTAL = 8, MATCH_TOTAL = 12, PACK_ROUNDS = 6, TEXT_ROUNDS = 5, MAX_SCORE = 5;
const HEARTBEAT = 4000, ONLINE_FOR = 12000, REPLY_GAP = 1000;
const NAME_MAX = 24, TEXT_MAX = 600, QUESTION_MAX = 160, USED_MAX = 1000;
const NO = 0, YES = 2; // 1 is maybe
const SKIP_GUARD = 600; // a second tap on Skip must not hit the next question too
const USED_KEY = 'jiddrainte:used';

const pointsFor = r => (r === 2 || r === 3 ? 2 : 1);
const leadRole = r => (r % 2 ? 'guest' : 'host'); // the subject
const packRounds = mode => ({ talk: TOTAL, match: MATCH_TOTAL }[mode] ?? PACK_ROUNDS);
const freshFields = g => ({ g, locks: {}, vals: {}, own: {}, verdicts: {}, opened: {}, skip: {}, next: 0, done: false, picks: null });

// ---------- validation: peer docs (and whatever is in storage) are untrusted ----------

const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x);
const isCount = x => Number.isSafeInteger(x) && x >= 0;
const isId = x => typeof x === 'string' && /^[\w-]{1,64}$/.test(x);
const isBool = x => typeof x === 'boolean';

/** One line, without control or text-direction characters, cut to max characters. */
const clean = (x, max) => typeof x !== 'string' ? ''
  : [...x.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]+/gu, ' ').trim()].slice(0, max).join('').trim();

const cleanValue = x => (Number.isInteger(x) && x >= 0 && x < 4 ? x : clean(x, TEXT_MAX) || undefined);

const cleanPicks = x => (Array.isArray(x) && x.length === MATCH_TOTAL && x.every(v => isCount(v) && v <= YES) ? [...x] : null);

/** Copies only valid entries for the rounds of a game. */
function cleanRounds(raw, read, total = TOTAL) {
  const out = {};
  if (isObject(raw)) for (let r = 0; r < total; r++) {
    const v = Object.hasOwn(raw, r) ? read(raw[r]) : undefined;
    if (v !== undefined) out[r] = v;
  }
  return out;
}

function cleanDoc(raw) {
  if (!isObject(raw) || raw.v !== 2 || !isId(raw.id) || !isCount(raw.n) || !['host', 'guest'].includes(raw.role)) return null;
  const host = raw.role === 'host', game = raw.game, mode = ['talk', 'match'].includes(game?.mode) ? game.mode : 'guess';
  const flags = x => cleanRounds(x, v => v === true || undefined);
  const locks = flags(raw.locks);
  const ifLocked = map => Object.fromEntries(Object.entries(map).filter(([r]) => locks[r]));
  return {
    v: 2, id: raw.id, role: raw.role, n: raw.n, name: clean(raw.name, NAME_MAX),
    partner: host && isId(raw.partner) ? raw.partner : null,
    game: host && isObject(game) && isCount(game.no) && isId(game.packId)
      && Array.isArray(game.qs) && game.qs.length === packRounds(mode) && game.qs.every(isId)
      ? { no: game.no, mode, packId: game.packId, qs: [...game.qs] } : null,
    g: isCount(raw.g) ? raw.g : 0,
    locks,
    vals: ifLocked(cleanRounds(raw.vals, cleanValue)),
    own: ifLocked(cleanRounds(raw.own, x => clean(x, QUESTION_MAX) || undefined)),
    verdicts: cleanRounds(raw.verdicts, x => (isBool(x) ? x : undefined)),
    opened: ifLocked(flags(raw.opened)),
    skip: flags(raw.skip),
    next: isCount(raw.next) ? Math.min(raw.next, TOTAL) : 0,
    done: raw.done === true,
    picks: raw.done === true ? cleanPicks(raw.picks) : null,
  };
}

// ---------- storage: a blocked or full localStorage must not break the game ----------

const browserStorage = () => { try { return globalThis.localStorage; } catch { return null; } };
const read = (storage, key) => { try { return JSON.parse(storage.getItem(key)); } catch { return null; } };
const write = (storage, key, value) => { try { storage.setItem(key, JSON.stringify(value)); } catch {} };

function readSaved(storage, key) {
  const raw = read(storage, 'jiddrainte:' + key);
  const doc = cleanDoc(raw?.doc);
  return doc && { doc, secret: cleanRounds(raw.secret, cleanValue, MATCH_TOTAL), peer: cleanDoc(raw.peer) };
}

function readUsed(storage) {
  const used = read(storage, USED_KEY);
  return Array.isArray(used) ? used : [];
}

export function loadSaved(key, storage = browserStorage()) {
  const doc = readSaved(storage, key)?.doc;
  return doc ? { role: doc.role, name: doc.name } : null;
}

/** Tells two copies of the question files apart: a cached page may still have older questions than the peer. */
function fingerprint(...lists) {
  let hash = 0x811c9dc5;
  for (const c of JSON.stringify(lists)) hash = Math.imul(hash ^ c.codePointAt(0), 0x01000193);
  return (hash >>> 0).toString(16);
}

// ---------- picking questions ----------

const shuffle = (list, random) =>
  list.map(x => [random(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

/** Unseen first (index -1) in random order, then the ones seen longest ago. */
const rank = (questions, used, random) =>
  shuffle(questions, random).sort((a, b) => used.lastIndexOf(a.id) - used.lastIndexOf(b.id));

const pickAny = total => (questions, used, random) =>
  shuffle(rank(questions, used, random).slice(0, total), random).map(q => q.id);

/** 5 text + 1 choice (more of one kind if the pack is short of the other), split between the players. */
function pickQuestions(questions, used, random) {
  const ranked = rank(questions, used, random);
  const choices = ranked.filter(q => q.options), texts = ranked.filter(q => !q.options);
  const textCount = Math.min(texts.length, Math.max(TEXT_ROUNDS, PACK_ROUNDS - choices.length));
  const picked = [...texts.slice(0, textCount), ...choices.slice(0, PACK_ROUNDS - textCount)];
  // Slots alternate between the players, so consecutive picks get different subjects.
  const mine = shuffle([0, 2, 4], random), theirs = shuffle([1, 3, 5], random);
  const qs = [], flip = random() < 0.5 ? 1 : 0; // so the choice is not always about the same player
  picked.forEach((q, i) => { qs[(i % 2 === flip ? mine : theirs)[i >> 1]] = q.id; });
  return qs;
}

const PICKERS = { guess: pickQuestions, talk: pickAny(TOTAL), match: pickAny(MATCH_TOTAL) };

// ---------- session ----------

export function createSession({
  key, role, connect = netConnect, storage = browserStorage(), packs = PACKS, mixed = MIXED, talks = TALKS, talkMix = TALK_MIX,
  matches = MATCHES, matchMix = MATCH_MIX,
  now = Date.now, random = Math.random,
  setInterval = globalThis.setInterval.bind(globalThis), clearInterval = globalThis.clearInterval.bind(globalThis),
}) {
  let doc, secret, peer; // my broadcast doc, all my locked values, the last valid peer doc
  let status = 'connecting', net = null, destroyed = false;
  let heardAt = -Infinity, sentAt = -Infinity, repliedAt = -Infinity, movedAt = -Infinity, peerTab = null, lastView = '';
  const listeners = new Set();
  const tab = crypto.randomUUID(); // tells the peer that this page was reloaded
  const build = fingerprint(packs, talks, matches);
  let peerBuild; // undefined until the peer has been heard

  function load() {
    const saved = readSaved(storage, key);
    if (saved) ({ doc, secret, peer } = saved);
    return !!saved;
  }
  const save = () => write(storage, 'jiddrainte:' + key, { doc, secret, peer });

  /**
   * The same link open in two tabs is one player. An old page that wakes up must first take over what the
   * newer one did, or the peer would ignore its answers as outdated. Returns whether it changed.
   */
  function catchUp() {
    const saved = readSaved(storage, key);
    if (saved?.doc.id !== doc.id || saved.doc.n <= doc.n) return false;
    ({ doc, secret } = saved);
    if (saved.peer && !(peer?.id === saved.peer.id && peer.n > saved.peer.n)) peer = saved.peer;
    return true;
  }

  // ---------- derived state ----------

  const isHost = () => doc.role === 'host';
  const isFull = () => !isHost() && !!peer?.partner && peer.partner !== doc.id;
  const isOnline = () => now() - heardAt < ONLINE_FOR;
  /** We have different questions, so a round could wait forever. */
  const isOutdated = () => peerBuild !== undefined && peerBuild !== build;
  const iLead = r => leadRole(r) === doc.role;
  /** The peer's per-game fields, or empty ones while it is still in another game. */
  const theirs = () => (peer?.g === doc.g ? peer : freshFields(doc.g));

  /** The mixed pack is every pack without adult questions, so a guest also refuses a mixed game that has one. */
  function findPack(id) {
    const all = list => list.flatMap(p => p.questions);
    if (id === mixed.id) return { ...mixed, mode: 'guess', questions: all(packs.filter(p => !p.adult)) };
    if (id === talkMix.id) return { ...talkMix, mode: 'talk', questions: all(talks) };
    if (id === matchMix.id) return { ...matchMix, mode: 'match', questions: all(matches.filter(p => !p.adult)) };
    for (const [mode, list] of Object.entries({ guess: packs, talk: talks, match: matches })) {
      const pack = list.find(p => p.id === id);
      if (pack) return { ...pack, mode };
    }
  }

  /** Looks up a game's pack and questions; null if this copy of the site does not have them. */
  function resolve(game) {
    const pack = game && findPack(game.packId);
    const questions = pack && game.qs.map(id => pack.questions.find(q => q.id === id));
    return pack?.mode === game?.mode && questions?.every(Boolean) ? { mode: pack.mode, pack, questions } : null;
  }
  function currentGame() {
    const game = isHost() ? doc.game : peer?.partner === doc.id ? peer.game : null;
    return game?.no === doc.g ? resolve(game) : null;
  }

  function phase() {
    if (isFull()) return 'full';
    if (!doc.name) return 'name';
    if (!peer?.name || (!isHost() && !peer.partner)) return 'waiting';
    const game = currentGame();
    if (!game) return 'lobby';
    if (game.mode === 'match') return doc.picks && theirs().picks ? 'result' : 'play';
    return doc.next >= TOTAL ? 'result' : 'play';
  }

  const kindOf = (game, r) => (game.mode === 'talk' ? 'talk' : r >= PACK_ROUNDS ? 'own' : game.questions[r].options ? 'choice' : 'text');

  /** Whether a clean value is an answer to this kind of round. */
  const fits = (game, r, v) => (kindOf(game, r) === 'choice'
    ? typeof v === 'number' && v < game.questions[r].options.length : typeof v === 'string');

  const roundState = (game, r) => ({ talk: talkState, match: matchState }[game.mode] ?? guessState)(game, r);

  /** Match: everyone goes through the wishes at their own pace, so the round is my first unanswered one. */
  function matchState(game) {
    const at = game.questions.findIndex((_, r) => !(r in secret)), index = at < 0 ? MATCH_TOTAL : at;
    return {
      kind: 'match', index, total: MATCH_TOTAL, question: game.questions[index] ?? null,
      stage: doc.done ? 'locked' : at < 0 ? 'review' : 'answer',
      peerLocked: theirs().done, canUndo: !doc.done && index > 0,
    };
  }

  /** A wish that got a no is left out, and nothing tells who said maybe. */
  function matchResult(game) {
    const lowest = game.questions.map((_, r) => Math.min(doc.picks[r], theirs().picks[r]));
    const rounds = game.questions.map((q, r) => ({ question: copy(q), both: lowest[r] === YES })).filter((_, r) => lowest[r] !== NO);
    return { mode: 'match', packName: game.pack.name, total: MATCH_TOTAL, rounds: rounds.sort((a, b) => b.both - a.both) };
  }

  function guessState(game, r) {
    const kind = kindOf(game, r), mineIsTruth = iLead(r), them = theirs();
    const valueIn = d => (fits(game, r, d.vals[r]) ? d.vals[r] : null);
    const locked = !!doc.locks[r], peerLocked = !!them.locks[r];
    const mine = valueIn(doc), other = locked ? valueIn(them) : null;
    const open = mine !== null && other !== null;
    const match = !open ? null
      : kind === 'choice' ? mine === other
      : (mineIsTruth ? doc : them).verdicts[r] ?? null;
    const written = kind === 'own' ? (mineIsTruth ? doc : them).own[r] : null;
    const question = kind !== 'own' ? game.questions[r] : written ? { q: written, you: written } : null;
    const canLock = !locked && (mineIsTruth || (peerLocked && !!question)); // the subject goes first
    return {
      kind, question, match, peerLocked, canLock,
      subject: mineIsTruth ? 'me' : 'peer',
      stage: canLock ? 'answer' : !locked ? 'wait' : !open ? 'locked' : match === null ? 'judge' : 'reveal',
      myValue: locked ? secret[r] ?? null : null,
      peerValue: open ? other : null,
    };
  }

  function talkState(game, r) {
    const them = theirs(), locked = !!doc.locks[r], peerLocked = !!them.locks[r];
    const peerValue = locked && them.opened[r] && fits(game, r, them.vals[r]) ? them.vals[r] : null;
    const myOpen = !!doc.opened[r], peerOpen = peerValue !== null, bothOpen = myOpen && peerOpen;
    return {
      kind: 'talk', question: game.questions[r],
      stage: !locked ? 'answer' : peerLocked ? 'open' : 'locked',
      peerLocked, canLock: !locked, canSkip: !bothOpen,
      myOpen, peerOpen, canOpen: locked && peerLocked && !myOpen, canNext: bothOpen,
      myValue: locked ? secret[r] ?? null : null, peerValue,
    };
  }

  const copy = q => q && { q: q.q, ...(q.you && { you: q.you }), ...(q.options && { options: [...q.options] }) };

  function guessResult(s, r) {
    const [truth, guess] = s.subject === 'me' ? [s.myValue, s.peerValue] : [s.peerValue, s.myValue];
    return { kind: s.kind, subject: s.subject, question: copy(s.question) ?? { q: '', you: '' }, truth, guess, match: s.match, points: pointsFor(r) };
  }

  /** Opened answers stay in the recap of a skipped round; the others were never sent. Both players see the same. */
  function talkResult(s, r) {
    return {
      question: copy(s.question), mine: s.myOpen ? s.myValue : null, theirs: s.peerValue,
      skipped: !s.canNext && !!(doc.skip[r] || theirs().skip[r]),
    };
  }

  function resultOf(game, rounds, mine, others) {
    if (game.mode === 'match') return matchResult(game);
    const packName = game.pack.name;
    if (game.mode === 'talk') return { mode: 'talk', packName, rounds: rounds.map(talkResult) };
    return {
      mode: 'guess', me: mine, peer: others, max: MAX_SCORE, percent: Math.round((mine + others) / (2 * MAX_SCORE) * 100),
      packName, rounds: rounds.map(guessResult),
    };
  }

  function view() {
    const at = phase(), game = isFull() ? null : currentGame();
    const rounds = game && game.mode !== 'match' ? Array.from({ length: TOTAL }, (_, r) => roundState(game, r)) : [];
    const matched = subject => rounds.reduce((sum, s, r) => sum + (s.subject === subject && s.match ? pointsFor(r) : 0), 0);
    const mine = matched('peer'), others = matched('me'); // points go to the guesser
    const r = doc.next;
    return {
      phase: at, mode: game?.mode ?? null, status, outdated: isOutdated(),
      me: { name: doc.name, role: doc.role, score: mine },
      peer: peer?.name ? { name: peer.name, online: isOnline(), score: others } : null,
      round: at !== 'play' ? null
        : game.mode === 'match' ? { ...matchState(game), question: copy(matchState(game).question) }
        : { index: r, total: TOTAL, ...(game.mode === 'guess' && { points: pointsFor(r) }), ...rounds[r], question: copy(rounds[r].question) },
      result: at === 'result' ? resultOf(game, rounds, mine, others) : null,
    };
  }

  /** Everything both players can see so far in this game, for the book. */
  function story() {
    const game = isFull() ? null : currentGame();
    if (!game) return null;
    const about = { id: `${isHost() ? doc.id : peer.id}:${doc.g}`, mode: game.mode, packName: game.pack.name };
    if (game.mode === 'match') return { ...about, rounds: phase() === 'result' ? matchResult(game).rounds : [] };
    const states = Array.from({ length: TOTAL }, (_, r) => roundState(game, r));
    return {
      ...about, rounds: game.mode === 'talk'
        ? states.map(talkResult).filter(x => x.mine !== null || x.theirs !== null)
        : states.map((s, r) => (s.stage === 'reveal' ? guessResult(s, r) : null)).filter(Boolean),
    };
  }

  // ---------- changes ----------

  function emit() {
    if (destroyed) return;
    const v = view(), json = JSON.stringify(v);
    if (json === lastView) return;
    lastView = json;
    for (const fn of [...listeners]) fn(v);
  }

  function send() {
    if (!net || destroyed) return;
    sentAt = now();
    net.send({ ...doc, tab, build });
  }

  function reply() {
    if (now() - repliedAt < REPLY_GAP) return;
    repliedAt = now();
    send();
  }

  /** Saved before it is sent, so a refresh can never go back behind what the peer has seen. */
  function commit() {
    settle();
    doc.n++;
    save();
    send();
    emit();
  }

  function newGame(no, ids) {
    Object.assign(doc, freshFields(no));
    secret = {};
    write(storage, USED_KEY, [...readUsed(storage).filter(id => !ids.includes(id)), ...ids].slice(-USED_MAX));
  }

  /** Brings my doc in line with the peer's. Returns whether it changed. */
  function settle() {
    let changed = false;
    if (!isHost() && peer?.partner === doc.id && peer.game?.no > doc.g && resolve(peer.game)) {
      newGame(peer.game.no, peer.game.qs);
      changed = true;
    }
    const game = currentGame();
    if (!game) return changed;
    if (game.mode === 'match') return releasePicks() || changed;
    if (game.mode === 'talk') ignoreEarlyOpens();
    else changed = releaseValues() || changed;
    // Follow the peer's Next or Skip, but only past rounds that are really finished.
    while (doc.next < theirs().next && isFinished(game, doc.next)) {
      advance();
      changed = true;
    }
    return changed;
  }

  function isFinished(game, r) {
    const s = roundState(game, r);
    return game.mode === 'talk' ? s.canNext || !!theirs().skip[r] : s.stage === 'reveal';
  }

  function advance() {
    doc.next++;
    movedAt = now();
  }

  /** Talk: the peer may open only when I have locked too. Either may go first. */
  function ignoreEarlyOpens() {
    const them = theirs();
    for (let r = 0; r < TOTAL; r++) if (!doc.locks[r]) { delete them.opened[r]; delete them.vals[r]; }
  }

  /** Match: the picks enter the broadcast doc only here, once both are done and can no longer change them. */
  function releasePicks() {
    if (!doc.done || !theirs().done || doc.picks) return false;
    doc.picks = Array.from({ length: MATCH_TOTAL }, (_, r) => secret[r]);
    return true;
  }

  function releaseValues() {
    const them = theirs();
    let changed = false;
    // A guess that claims to be locked before I have answered does not count.
    for (let r = 0; r < TOTAL; r++) if (iLead(r) && !doc.locks[r]) { delete them.locks[r]; delete them.vals[r]; }
    // A value enters the broadcast doc only here (and in open() for talk): both have locked that round.
    for (let r = 0; r < TOTAL; r++) if (doc.locks[r] && them.locks[r] && !(r in doc.vals) && r in secret) {
      doc.vals[r] = secret[r];
      changed = true;
    }
    return changed;
  }

  function receive(raw) {
    const incoming = cleanDoc(raw);
    if (destroyed || !incoming || incoming.role === doc.role) return; // includes the echo of my own
    if (isHost() ? !incoming.name || (doc.partner && doc.partner !== incoming.id) : peer && peer.id !== incoming.id) return;
    catchUp();
    const known = peer?.id === incoming.id;
    if (known && incoming.n < peer.n) return;

    const theirTab = isId(raw.tab) ? raw.tab : null;
    const cameBack = !isOnline() || theirTab !== peerTab;
    heardAt = now();
    peerTab = theirTab;
    peerBuild = isId(raw.build) ? raw.build : null;

    let changed = false;
    if (!known || incoming.n > peer.n) {
      peer = incoming;
      if (isHost() && !doc.partner) { doc.partner = peer.id; changed = true; }
      changed = settle() || changed;
      if (!changed) save();
    }
    if (changed) commit();
    else { if (cameBack) reply(); emit(); }
  }

  /** The current round's state if we are playing, else null. Also null if another tab moved on: the tap was for another question. */
  function playing() {
    const { g, next: at } = doc;
    if (catchUp() && (doc.g !== g || doc.next !== at)) { emit(); return null; }
    return phase() === 'play' ? roundState(currentGame(), doc.next) : null;
  }

  function setName(name) {
    catchUp();
    name = clean(name, NAME_MAX);
    if (!name || name === doc.name) return;
    doc.name = name;
    commit();
  }

  function start(packId) {
    const pack = findPack(packId);
    catchUp();
    if (!isHost() || isOutdated() || !['lobby', 'result'].includes(phase()) || !(pack?.questions.length >= packRounds(pack?.mode))) return;
    const qs = PICKERS[pack.mode](pack.questions, readUsed(storage), random);
    const no = Math.max(doc.g, doc.game?.no ?? 0) + 1;
    newGame(no, qs);
    doc.game = { no, mode: pack.mode, packId, qs };
    commit();
  }

  function lock(value, ownQuestion) {
    const s = playing(), r = doc.next;
    if (!s?.canLock) return;
    value = cleanValue(value);
    if (!fits(currentGame(), r, value)) return;
    if (s.kind === 'own' && s.subject === 'me') {
      const text = clean(ownQuestion, QUESTION_MAX);
      if (!text) return;
      doc.own[r] = text;
    }
    secret[r] = value;
    doc.locks[r] = true;
    commit();
  }

  function judge(ok) {
    const s = playing();
    if (s?.stage !== 'judge' || s.subject !== 'me' || !isBool(ok)) return;
    doc.verdicts[doc.next] = ok;
    commit();
  }

  function next() {
    const s = playing();
    if (s?.stage !== 'reveal' && !s?.canNext) return;
    advance();
    commit();
  }

  /** Talk: shows my answer to both. */
  function open() {
    const s = playing(), r = doc.next;
    if (!s?.canOpen) return;
    doc.opened[r] = true;
    doc.vals[r] = secret[r];
    commit();
  }

  /** Talk: moves both on. Ignored just after a round change, when the tap was meant for the previous question. */
  function skip() {
    if (!playing()?.canSkip || now() - movedAt < SKIP_GUARD) return;
    doc.skip[doc.next] = true;
    advance();
    commit();
  }

  /** The match state if I can still change my picks. Null if another tab is at another wish. */
  function matching() {
    const { g } = doc, before = currentGame(), at = before?.mode === 'match' ? matchState(before).index : null;
    const moved = catchUp(), game = currentGame();
    if (at === null || game?.mode !== 'match' || doc.done) return null;
    const s = matchState(game);
    if (moved && (doc.g !== g || s.index !== at)) { emit(); return null; }
    return s;
  }

  /** Match: 0 no, 1 maybe, 2 yes. */
  function pick(value) {
    const s = matching();
    if (s?.stage !== 'answer' || !isCount(value) || value > YES) return;
    secret[s.index] = value;
    commit();
  }

  function undo() {
    const s = matching();
    if (!s?.canUndo) return;
    delete secret[s.index - 1];
    commit();
  }

  function finish() {
    if (matching()?.stage !== 'review') return;
    doc.done = true;
    commit();
  }

  // ---------- wiring ----------

  const onVisible = () => { if (document.visibilityState === 'visible') { catchUp(); send(); emit(); } };
  const onStorage = e => { if (e.key === 'jiddrainte:' + key && e.newValue && catchUp()) emit(); };
  const onStatus = s => {
    if (destroyed) return;
    status = s;
    if (s === 'online') send();
    emit();
  };

  if (!load()) {
    doc = { v: 2, id: crypto.randomUUID(), role, n: 0, name: '', partner: null, game: null, ...freshFields(0) };
    secret = {};
    peer = null;
    save();
  }

  const timer = setInterval(() => {
    catchUp();
    if (now() - sentAt >= HEARTBEAT - 100) send();
    emit(); // the peer may have gone quiet
  }, 1000);
  globalThis.document?.addEventListener('visibilitychange', onVisible);
  globalThis.window?.addEventListener('storage', onStorage);

  const attach = n => { if (destroyed) n.close(); else { net = n; send(); } };
  const link = connect({ key, onDoc: receive, onStatus });
  if (link instanceof Promise) link.then(attach, () => onStatus('offline'));
  else attach(link); // solo connects within the call

  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    view, story, setName, start, lock, judge, open, skip, next, pick, undo, finish,
    destroy() {
      destroyed = true;
      clearInterval(timer);
      globalThis.document?.removeEventListener('visibilitychange', onVisible);
      globalThis.window?.removeEventListener('storage', onStorage);
      listeners.clear();
      net?.close();
    },
  };
}

/** Reads a room this device remembers without connecting to it or changing it. */
export function peekRoom(key, read, storage = browserStorage()) {
  if (!readSaved(storage, key)) return null;
  const room = createSession({ key, role: 'host', storage, connect: () => ({ send() {}, close() {} }) });
  try { return read(room); } finally { room.destroy(); }
}

// ---------- solo test mode ----------

/** Both players on one screen: two ordinary sessions joined in memory. */
export function createSolo({ names, onChange, storage = browserStorage(), ...options }) {
  const ends = new Set(), queue = [];
  let delivering = false;
  function connect({ onDoc, onStatus }) {
    ends.add(onDoc);
    onStatus('online');
    return {
      send(doc) {
        for (const to of ends) if (to !== onDoc) queue.push(() => to(structuredClone(doc)));
        if (delivering) return;
        delivering = true;
        try { while (queue.length) queue.shift()(); } finally { delivering = false; }
      },
      close: () => ends.delete(onDoc),
    };
  }
  // Only the used question ids outlive the test game.
  const usedOnly = {
    getItem: key => (key === USED_KEY ? storage.getItem(key) : null),
    setItem: (key, value) => { if (key === USED_KEY) storage.setItem(key, value); },
  };
  const open = role => createSession({ ...options, key: 'solo', role, connect, storage: usedOnly });
  const host = open('host'), guest = open('guest');
  host.setName(names[0]);
  guest.setName(names[1]);

  let current = host;
  function active() {
    if (host.view().phase !== 'play') return (current = host);
    const turn = [host, guest].find(s => {
      const { stage, subject, canOpen } = s.view().round ?? {};
      return stage === 'answer' || stage === 'review' || canOpen || (stage === 'judge' && subject === 'me');
    });
    return (current = turn ?? current); // on a reveal, whoever was active stays
  }
  for (const s of [host, guest]) s.subscribe(() => { active(); onChange?.(); });

  return { host, guest, active, destroy() { host.destroy(); guest.destroy(); } };
}
