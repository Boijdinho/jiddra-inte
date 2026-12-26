// Game rules and state. Each player owns one document; everything shown is derived from (my doc, peer doc).
import { connect as netConnect } from './net.js';
import { PACKS } from './questions.js';

const TOTAL = 10, PACK_ROUNDS = 8, TEXT_ROUNDS = 2, MAX_SCORE = 6;
const HEARTBEAT = 4000, ONLINE_FOR = 12000, REPLY_GAP = 1000;
const NAME_MAX = 24, TEXT_MAX = 200, QUESTION_MAX = 160, USED_MAX = 1000;
const USED_KEY = 'spoton:used';

const pointsFor = r => (r === 4 || r === 5 ? 2 : 1);
const subjectRole = r => (r % 2 ? 'guest' : 'host');
const freshFields = g => ({ g, locks: {}, vals: {}, own: {}, verdicts: {}, next: 0 });

// ---------- validation: peer docs (and whatever is in storage) are untrusted ----------

const isObject = x => !!x && typeof x === 'object' && !Array.isArray(x);
const isCount = x => Number.isSafeInteger(x) && x >= 0;
const isId = x => typeof x === 'string' && /^[\w-]{1,64}$/.test(x);
const isBool = x => typeof x === 'boolean';

/** One line, without control or text-direction characters, cut to max characters. */
const clean = (x, max) => typeof x !== 'string' ? ''
  : [...x.replace(/[\p{Cc}\u2028-\u202e\u2066-\u2069]+/gu, ' ').trim()].slice(0, max).join('').trim();

const cleanValue = x => (Number.isInteger(x) && x >= 0 && x < 4 ? x : clean(x, TEXT_MAX) || undefined);

/** Copies only valid entries for rounds 0..9. */
function cleanRounds(raw, read) {
  const out = {};
  if (isObject(raw)) for (let r = 0; r < TOTAL; r++) {
    const v = Object.hasOwn(raw, r) ? read(raw[r]) : undefined;
    if (v !== undefined) out[r] = v;
  }
  return out;
}

function cleanDoc(raw) {
  if (!isObject(raw) || raw.v !== 1 || !isId(raw.id) || !isCount(raw.n) || !['host', 'guest'].includes(raw.role)) return null;
  const host = raw.role === 'host', game = raw.game;
  const locks = cleanRounds(raw.locks, x => x === true || undefined);
  const ifLocked = map => Object.fromEntries(Object.entries(map).filter(([r]) => locks[r]));
  return {
    v: 1, id: raw.id, role: raw.role, n: raw.n, name: clean(raw.name, NAME_MAX),
    partner: host && isId(raw.partner) ? raw.partner : null,
    game: host && isObject(game) && isCount(game.no) && isId(game.packId)
      && Array.isArray(game.qs) && game.qs.length === PACK_ROUNDS && game.qs.every(isId)
      ? { no: game.no, packId: game.packId, qs: [...game.qs] } : null,
    g: isCount(raw.g) ? raw.g : 0,
    locks,
    vals: ifLocked(cleanRounds(raw.vals, cleanValue)),
    own: ifLocked(cleanRounds(raw.own, x => clean(x, QUESTION_MAX) || undefined)),
    verdicts: cleanRounds(raw.verdicts, x => (isBool(x) ? x : undefined)),
    next: isCount(raw.next) ? Math.min(raw.next, TOTAL) : 0,
  };
}

// ---------- storage: a blocked or full localStorage must not break the game ----------

const browserStorage = () => { try { return globalThis.localStorage; } catch { return null; } };
const read = (storage, key) => { try { return JSON.parse(storage.getItem(key)); } catch { return null; } };
const write = (storage, key, value) => { try { storage.setItem(key, JSON.stringify(value)); } catch {} };

function readSaved(storage, key) {
  const raw = read(storage, 'spoton:' + key);
  const doc = cleanDoc(raw?.doc);
  return doc && { doc, secret: cleanRounds(raw.secret, cleanValue), peer: cleanDoc(raw.peer) };
}

function readUsed(storage) {
  const used = read(storage, USED_KEY);
  return Array.isArray(used) ? used : [];
}

export function loadSaved(key, storage = browserStorage()) {
  const doc = readSaved(storage, key)?.doc;
  return doc ? { role: doc.role, name: doc.name } : null;
}

// ---------- picking questions ----------

const shuffle = (list, random) =>
  list.map(x => [random(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

/** 6 choice + 2 text (more of one kind if the pack is short of the other), with the texts split between the players. */
function pickQuestions(questions, used, random) {
  // Unseen first (index -1) in random order, then the ones seen longest ago.
  const ranked = shuffle(questions, random).sort((a, b) => used.lastIndexOf(a.id) - used.lastIndexOf(b.id));
  const choices = ranked.filter(q => q.options), texts = ranked.filter(q => !q.options);
  const textCount = Math.min(texts.length, Math.max(TEXT_ROUNDS, PACK_ROUNDS - choices.length));
  const picked = [...texts.slice(0, textCount), ...choices.slice(0, PACK_ROUNDS - textCount)];
  // Slots alternate between the players, so consecutive picks get different subjects.
  const mine = shuffle([0, 2, 4, 6], random), theirs = shuffle([1, 3, 5, 7], random);
  const qs = [];
  picked.forEach((q, i) => { qs[(i % 2 ? theirs : mine)[i >> 1]] = q.id; });
  return qs;
}

// ---------- session ----------

export function createSession({
  key, role, connect = netConnect, storage = browserStorage(), packs = PACKS,
  now = Date.now, random = Math.random,
  setInterval = globalThis.setInterval.bind(globalThis), clearInterval = globalThis.clearInterval.bind(globalThis),
}) {
  let doc, secret, peer; // my broadcast doc, all my locked values, the last valid peer doc
  let status = 'connecting', net = null, destroyed = false;
  let heardAt = -Infinity, sentAt = -Infinity, repliedAt = -Infinity, peerTab = null, lastView = '';
  const listeners = new Set();
  const tab = crypto.randomUUID(); // tells the peer that this page was reloaded

  function load() {
    const saved = readSaved(storage, key);
    if (saved) ({ doc, secret, peer } = saved);
    return !!saved;
  }
  const save = () => write(storage, 'spoton:' + key, { doc, secret, peer });

  // ---------- derived state ----------

  const isHost = () => doc.role === 'host';
  const isFull = () => !isHost() && !!peer?.partner && peer.partner !== doc.id;
  const isOnline = () => now() - heardAt < ONLINE_FOR;
  const isMySubject = r => subjectRole(r) === doc.role;
  /** The peer's per-game fields, or empty ones while it is still in another game. */
  const theirs = () => (peer?.g === doc.g ? peer : freshFields(doc.g));

  /** Looks up a game's pack and questions; null if this copy of the site does not have them. */
  function resolve(game) {
    const pack = game && packs.find(p => p.id === game.packId);
    const questions = pack && game.qs.map(id => pack.questions.find(q => q.id === id));
    return questions?.every(Boolean) ? { pack, questions } : null;
  }
  function currentGame() {
    const game = isHost() ? doc.game : peer?.partner === doc.id ? peer.game : null;
    return game?.no === doc.g ? resolve(game) : null;
  }

  function phase() {
    if (isFull()) return 'full';
    if (!doc.name) return 'name';
    if (!peer?.name || (!isHost() && !peer.partner)) return 'waiting';
    if (!currentGame()) return 'lobby';
    return doc.next >= TOTAL ? 'result' : 'play';
  }

  const kindOf = (game, r) => (r >= PACK_ROUNDS ? 'own' : game.questions[r].options ? 'choice' : 'text');

  function roundState(game, r) {
    const kind = kindOf(game, r), mineIsTruth = isMySubject(r), them = theirs();
    const valueIn = d => {
      const v = d.vals[r];
      return v !== undefined && (typeof v === 'number') === (kind === 'choice') ? v : null;
    };
    const locked = !!doc.locks[r];
    const mine = valueIn(doc), other = locked ? valueIn(them) : null;
    const open = mine !== null && other !== null;
    const match = !open ? null
      : kind === 'choice' ? mine === other
      : (mineIsTruth ? doc : them).verdicts[r] ?? null;
    const written = kind === 'own' ? (mineIsTruth ? doc : them).own[r] : null;
    const question = kind !== 'own' ? game.questions[r] : written ? { q: written, you: written } : null;
    return {
      kind, question, match,
      subject: mineIsTruth ? 'me' : 'peer',
      stage: !locked ? 'answer' : !open ? 'locked' : match === null ? 'judge' : 'reveal',
      peerLocked: !!them.locks[r],
      canLock: !locked && (kind !== 'own' || mineIsTruth || !!question),
      myValue: locked ? secret[r] ?? null : null,
      peerValue: open ? other : null,
    };
  }

  function resultRound(s, r) {
    const shown = v => (s.kind === 'choice' && v !== null ? s.question.options[v] : v);
    const [truth, guess] = s.subject === 'me' ? [s.myValue, s.peerValue] : [s.peerValue, s.myValue];
    const question = s.kind === 'own' ? s.question?.q ?? ''
      : s.subject === 'me' ? s.question.you : s.question.q.replaceAll('{name}', () => peer.name);
    return { question, kind: s.kind, subject: s.subject, truth: shown(truth), guess: shown(guess), match: s.match, points: pointsFor(r) };
  }

  function view() {
    const at = phase(), game = isFull() ? null : currentGame();
    const rounds = game ? Array.from({ length: TOTAL }, (_, r) => roundState(game, r)) : [];
    const matched = subject => rounds.reduce((sum, s, r) => sum + (s.subject === subject && s.match ? pointsFor(r) : 0), 0);
    const mine = matched('peer'), others = matched('me'); // points go to the guesser
    const copy = q => q && { q: q.q, you: q.you, ...(q.options && { options: [...q.options] }) };
    const r = doc.next;
    return {
      phase: at, status,
      me: { name: doc.name, role: doc.role, score: mine },
      peer: peer?.name ? { name: peer.name, online: isOnline(), score: others } : null,
      round: at !== 'play' ? null
        : { index: r, total: TOTAL, points: pointsFor(r), ...rounds[r], question: copy(rounds[r].question) },
      result: at !== 'result' ? null : {
        me: mine, peer: others, max: MAX_SCORE, percent: Math.round((mine + others) / (2 * MAX_SCORE) * 100),
        packName: game.pack.name, rounds: rounds.map(resultRound),
      },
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
    net.send({ ...doc, tab });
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
    const game = currentGame(), them = theirs();
    if (!game) return changed;
    // The only place a value enters the broadcast doc: both have locked that round.
    for (let r = 0; r < TOTAL; r++) if (doc.locks[r] && them.locks[r] && !(r in doc.vals) && r in secret) {
      doc.vals[r] = secret[r];
      changed = true;
    }
    // Follow the peer's Next, but only past rounds that are really finished.
    while (doc.next < them.next && roundState(game, doc.next).stage === 'reveal') {
      doc.next++;
      changed = true;
    }
    return changed;
  }

  function receive(raw) {
    const incoming = cleanDoc(raw);
    if (destroyed || !incoming || incoming.role === doc.role) return; // includes the echo of my own
    if (isHost() ? !incoming.name || (doc.partner && doc.partner !== incoming.id) : peer && peer.id !== incoming.id) return;
    const known = peer?.id === incoming.id;
    if (known && incoming.n < peer.n) return;

    const theirTab = isId(raw.tab) ? raw.tab : null;
    const cameBack = !isOnline() || theirTab !== peerTab;
    heardAt = now();
    peerTab = theirTab;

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

  /** The current round's state if we are playing, else null. */
  const playing = () => (phase() === 'play' ? roundState(currentGame(), doc.next) : null);

  function setName(name) {
    name = clean(name, NAME_MAX);
    if (!name || name === doc.name) return;
    doc.name = name;
    commit();
  }

  function start(packId) {
    const pack = packs.find(p => p.id === packId);
    if (!isHost() || !['lobby', 'result'].includes(phase()) || !(pack?.questions.length >= PACK_ROUNDS)) return;
    const qs = pickQuestions(pack.questions, readUsed(storage), random);
    const no = Math.max(doc.g, doc.game?.no ?? 0) + 1;
    newGame(no, qs);
    doc.game = { no, packId, qs };
    commit();
  }

  function lock(value, ownQuestion) {
    const s = playing(), r = doc.next;
    if (!s?.canLock) return;
    value = cleanValue(value);
    if (value === undefined || (typeof value === 'number') !== (s.kind === 'choice')) return;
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
    if (playing()?.stage !== 'reveal') return;
    doc.next++;
    commit();
  }

  // ---------- wiring ----------

  const onVisible = () => { if (document.visibilityState === 'visible') send(); };
  // The same link open in two tabs is one player: follow what the other tab saved.
  const onStorage = e => { if (e.key === 'spoton:' + key && e.newValue && load()) emit(); };
  const onStatus = s => {
    if (destroyed) return;
    status = s;
    if (s === 'online') send();
    emit();
  };

  if (!load()) {
    doc = { v: 1, id: crypto.randomUUID(), role, n: 0, name: '', partner: null, game: null, ...freshFields(0) };
    secret = {};
    peer = null;
    save();
  }

  const timer = setInterval(() => {
    if (now() - sentAt >= HEARTBEAT - 100) send();
    emit(); // the peer may have gone quiet
  }, 1000);
  globalThis.document?.addEventListener('visibilitychange', onVisible);
  globalThis.window?.addEventListener('storage', onStorage);

  (async () => connect({ key, onDoc: receive, onStatus }))().then(
    n => { if (destroyed) n.close(); else { net = n; send(); } },
    () => onStatus('offline'));

  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    view, setName, start, lock, judge, next,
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
