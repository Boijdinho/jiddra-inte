import { createRoomKey, connect } from './net.js';
import { bookText, importRooms, keepGame, readBook, removeGame, titleOf } from './book.js';
import { createSession, createSolo, loadSaved, peekRoom } from './game.js';
import { MATCHES, MATCH_MIX } from './matches.js';
import { PACKS, MIXED } from './questions.js';
import { TALKS, TALK_MIX } from './talks.js';

const $ = (id) => document.getElementById(id);
const screenEl = $('screen');
const stageEl = $('stage');
const noticeEl = $('notice');
const bannerEl = $('banner');
const liveEl = $('live');
const leaveButton = $('leave');
const leaveDialog = $('leave-dialog');
const calm = matchMedia('(prefers-reduced-motion: reduce)');

const KEY = /^[A-Za-z0-9_-]{22}$/;
const MAX_NAME = 24;
const MAX_TEXT = 200;
const MAX_TALK = 600;
const MAX_QUESTION = 160;
const HANDOVER = 1300;
const BOOK_FULL = 'This device is out of space, so new answers are not saved in the book.';
const OUTDATED = 'You two have different versions of the game. Update on both phones.';

let session = null; // in solo mode: the player whose turn it is
let solo = null;
let unsubscribe = null;
let roomKey = null;
let current = { key: null, patch: null }; // the screen on display
let picking = false; // host is choosing a pack for a rematch
let reading = false; // the book is open on top of the result
let gameKind = null; // what the host picked in the lobby: a key of KINDS, or not yet
let readyAt = 0; // taps before this are ignored
let busy = false;
let noticeTimer = 0;
let spoken = {}; // what the live region last described
let opened = new Set(); // letters that have already played their opening
let wasOnline = false;
let bookFull = false;

/* ---------- helpers ---------- */

// Everything a peer sent reaches the page through here, as text nodes only.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') el.className = value;
    else if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
    else el.setAttribute(name, value === true ? '' : value);
  }
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

const clean = (value, max) => value.replace(/\s+/g, ' ').trim().slice(0, max);
const other = (role) => (role === 'host' ? 'guest' : 'host');
const peerName = (view) => view.peer?.name || 'The other player';
const points = (n) => (n === 1 ? '1 point' : `${n} points`);

const SVG = 'http://www.w3.org/2000/svg';
function svg(viewBox, ...shapes) {
  const el = document.createElementNS(SVG, 'svg');
  el.setAttribute('viewBox', viewBox);
  el.setAttribute('aria-hidden', 'true');
  for (const [tag, props] of shapes) {
    const shape = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(props)) shape.setAttribute(name, value);
    el.append(shape);
  }
  return el;
}
const drawnIcons = fetch('icons.svg')
  .then((file) => file.text())
  .then((text) => new Set(Array.from(text.matchAll(/<symbol id="([^"]+)"/g), (match) => match[1])))
  .catch(() => null);
function packIcon(id) {
  const icon = svg('0 0 64 64', ['use', { href: `icons.svg#${id}` }]);
  drawnIcons.then((ids) => {
    if (ids?.size && !ids.has(id)) icon.firstChild.setAttribute('href', 'icons.svg#fallback');
  });
  return icon;
}
const heartIcon = () => svg('0 0 24 24', ['path', { d: 'M12 21C-2 11 4 2 8 3c2 0 4 2 4 4 0-2 2-4 4-4 4-1 10 8-4 18Z', fill: '#FFF1DC' }]);

/* The two circles: each player is one, and they meet when the answers do. The guest's has a paper edge. */
function scallop(cx, cy, r, bumps = 22) {
  const at = (i) => {
    const a = (i / bumps) * Math.PI * 2;
    return `${(cx + Math.cos(a) * r).toFixed(1)} ${(cy + Math.sin(a) * r).toFixed(1)}`;
  };
  const b = (r * Math.sin(Math.PI / bumps)).toFixed(1);
  return `M${at(0)}${Array.from({ length: bumps }, (_, i) => `A${b} ${b} 0 0 1 ${at(i + 1)}`).join('')}Z`;
}

/** `gap` is the distance between the centres, up to 176. Below 160 the circles overlap. */
function rings(gap, { kind = '', words = [] } = {}) {
  const r = 80;
  const half = gap / 2;
  const art = svg('0 0 340 180',
    ['circle', { class: 'ring-host', cx: 170 - half, cy: 90, r }],
    ['path', { class: 'ring-guest', d: scallop(170 + half, 90, r) }]);
  art.setAttribute('class', `rings ${kind}`);
  const put = (tag, props, text) => {
    const el = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(props)) el.setAttribute(name, value);
    if (text) el.textContent = text;
    art.append(el);
  };
  if (gap < 2 * r) {
    const y = Math.sqrt(r * r - half * half);
    put('path', { class: 'ring-both', d: `M170 ${90 - y}A${r} ${r} 0 0 1 170 ${90 + y}A${r} ${r} 0 0 1 170 ${90 - y}Z` });
    const size = Math.min(2.6, (r - half) / 14);
    if (size > 0.6) put('path', { class: 'ring-heart', d: 'M0 9C-13 0-11-9-5-9-2-9 0-6 0-4 0-6 2-9 5-9 11-9 13 0 0 9Z', transform: `translate(170 90) scale(${size.toFixed(2)})` });
  }
  words.forEach((word, i) => put('text', { class: 'ring-word', x: 170 + (i ? 1 : -1) * (half + 22), y: 98, 'text-anchor': 'middle' }, word));
  return art;
}

const underline = () => {
  const line = svg('0 0 200 12', ['path', { d: 'M3 8C50 2 130 1 197 5', fill: 'none', stroke: 'currentColor', 'stroke-width': 4, 'stroke-linecap': 'round' }]);
  line.setAttribute('preserveAspectRatio', 'none');
  return line;
};
const pencilIcon = () => svg('0 0 40 40',
  ['path', { d: 'M4 35h30', stroke: '#B98C7C', 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-dasharray': '1 6' }],
  ['path', { class: 'tip', d: 'M4 31l2-8L19 6l6 5-13 17Z', fill: '#D2321F', stroke: '#D2321F', 'stroke-width': 2, 'stroke-linejoin': 'round' }]);

/** Swaps {name}/{other} for real names, in one pass so a name can never act as a token. */
const fill = (text, names) => String(text).replace(/\{(name|other)\}/g, (_, who) => names[who]);

function namesFor(view, subject, viewer = view.me.name) {
  // {name} is the subject and {other} the guesser.
  return subject === 'me' ? { name: viewer, other: peerName(view) } : { name: peerName(view), other: viewer };
}

function questionText({ kind, question, subject }, view) {
  if (!question) return '';
  if (kind === 'own') return question.q;
  if (kind === 'talk' || kind === 'match') return fill(question.q, { name: view.me.name, other: peerName(view) });
  return fill(subject === 'me' ? question.you : question.q, namesFor(view, subject));
}

/** `viewer` is what to call the person looking at the screen: "Me" when choosing, their name once answers are shown. */
function optionText(option, subject, view, viewer) {
  const names = namesFor(view, subject, viewer);
  const real = namesFor(view, subject);
  // "Me's" is no word, so a genitive keeps the real name.
  return String(option).replace(/\{(name|other)\}('s)?/g, (_, who, s) => (s ? `${real[who]}'s` : names[who]));
}

function answerText(value, round, view, byMe) {
  if (typeof value === 'number') {
    const option = round.question?.options?.[value];
    return option === undefined ? '' : optionText(option, round.subject, view, view.me.name);
  }
  return value === null || value === undefined ? '' : String(value);
}

// One tap, one action. Also ignores a second tap that lands on a screen that just appeared.
function act(fn) {
  if (busy || performance.now() < readyAt) return;
  busy = true;
  setTimeout(() => { busy = false; }, 400);
  fn();
}

const button = (label, onclick, kind = 'primary') =>
  h('button', { type: 'button', class: kind, onclick: () => act(onclick) }, label);

function say(text) {
  // Clear first so the same sentence is read again in a later round.
  liveEl.textContent = '';
  setTimeout(() => { liveEl.textContent = text; }, 60);
}

function nameField(value = '') {
  const input = h('input', {
    type: 'text', id: 'name', name: 'name', maxlength: MAX_NAME, autocomplete: 'given-name',
    autocapitalize: 'words', spellcheck: 'false', enterkeyhint: 'go',
  });
  input.value = value;
  return { input, label: h('label', { class: 'field' }, h('span', {}, 'Your name'), input) };
}

const errorLine = () => h('p', { class: 'error', role: 'alert' });
const card = (...nodes) => h('section', { class: 'card' }, ...nodes);

/* ---------- the players at the top ---------- */

const EMPTY = Array(8).fill(null);
const initial = (name) => (Array.from(name)[0] || '').toUpperCase();

function paintPlayer(role, { who, mark, state = '', absent = false }) {
  const plate = $(`plate-${role}`);
  setText(plate.querySelector('.who'), who);
  setText(plate.querySelector('.state'), state);
  setText(plate.querySelector('.mark'), mark);
  plate.classList.toggle('absent', absent);
}

function playState(view, mine) {
  const { round, peer } = view;
  if (round.kind === 'talk') return talkState(view, mine);
  if (round.kind === 'match') return matchState(view, mine);
  const isSubject = (round.subject === 'me') === mine;
  const { stage } = round;
  if (stage === 'judge') return { state: isSubject ? 'Judging' : 'Locked in' };
  if (stage === 'reveal') return {};
  const subjectLocked = stage === 'locked' || (stage === 'answer' && round.subject === 'peer');
  if (isSubject && subjectLocked) return { state: 'Locked in' };
  if (!mine && !solo && !peer?.online) return { state: 'Away' };
  if (isSubject) return { state: 'Answering' };
  return { state: subjectLocked ? 'Guessing' : 'Waiting' };
}

function talkState(view, mine) {
  const { round, peer } = view;
  if (round.stage === 'open') return { state: (mine ? round.myOpen : round.peerOpen) ? 'Opened' : 'Sealed' };
  if (mine ? round.stage === 'locked' : round.peerLocked) return { state: 'Locked in' };
  return { state: !mine && !solo && !peer?.online ? 'Away' : 'Writing' };
}

function matchState({ round, peer }, mine) {
  if (mine ? round.stage === 'locked' : round.peerLocked) return { state: 'Locked in' };
  return { state: !mine && !solo && !peer?.online ? 'Away' : 'Choosing' };
}

function updatePlayers(view) {
  const { phase, round, peer, me } = view;
  const mine = me.role;
  const theirs = other(mine);
  const invited = phase === 'name' || phase === 'full';
  $('plates').hidden = invited;
  stageEl.hidden = !invited;
  if (invited) return;
  const absent = phase === 'waiting';
  const name = absent ? peer?.name || 'Not here yet' : peerName(view);
  const guessing = phase === 'play' && view.mode === 'guess';
  paintPlayer(mine, {
    who: solo ? me.name : 'You',
    mark: guessing ? String(me.score) : initial(me.name || 'You'),
    ...(phase === 'play' && playState(view, true)),
  });
  paintPlayer(theirs, {
    who: name,
    mark: guessing ? String(peer?.score ?? 0) : absent ? '?' : initial(name),
    ...(phase === 'play' && playState(view, false)),
    absent,
  });
}

/* ---------- screens ---------- */
// Each returns { nodes, patch? }. patch runs on later views without touching fields.

function startScreen() {
  const name = nameField();
  const nameError = errorLine();
  const link = h('input', { type: 'text', id: 'invite', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', enterkeyhint: 'go' });
  const linkError = errorLine();

  const create = (event) => {
    event.preventDefault();
    const value = clean(name.input.value, MAX_NAME);
    if (!value) {
      nameError.textContent = 'Write your name first.';
      name.input.focus();
      return;
    }
    act(() => {
      const key = createRoomKey();
      history.pushState(null, '', `#${key}`);
      openRoom(key, 'host', value);
    });
  };
  const join = (event) => {
    event.preventDefault();
    const text = link.value.trim();
    const key = KEY.test(text) ? text : text.match(/#([A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/)?.[1];
    if (!key) {
      linkError.textContent = 'That is not a full invite link. Copy it again and paste all of it.';
      link.focus();
      return;
    }
    act(() => {
      history.pushState(null, '', `#${key}`);
      openRoom(key, null, clean(name.input.value, MAX_NAME));
    });
  };

  return {
    nodes: [h('div', { class: 'hero' },
      h('p', { class: 'label' }, 'A question game for two'),
      h('h1', { tabindex: '-1' }, 'So you think you ', h('span', { class: 'marked' }, 'know me?', underline())),
      h('p', { class: 'lede' }, 'Answer in secret, then find out. Guess what the other one said, or open up one answer at a time.'),
      h('form', { onsubmit: create, novalidate: true },
        name.label, nameError,
        h('div', { class: 'actions' },
          h('button', { type: 'submit', class: 'primary' }, 'Start a game'),
          button('Try it solo', () => openSolo(clean(name.input.value, MAX_NAME)), 'secondary'))),
      h('p', { class: 'note' }, 'solo = you play both parts, right here'),
      h('form', { class: 'join', onsubmit: join, novalidate: true },
        h('div', { class: 'inline' },
          h('label', { class: 'field' }, h('span', {}, 'Got an invite link?'), link),
          h('button', { type: 'submit', class: 'secondary' }, 'Join')),
        linkError),
      readBook().length > 0 && h('button', { type: 'button', class: 'quiet', onclick: () => act(() => show('book', bookScreen(openStart), 'result')) }, 'Open our book'))],
  };
}

function nameScreen(view) {
  const name = nameField(view.me.name || '');
  const error = errorLine();
  const guest = view.me.role === 'guest';
  const submit = (event) => {
    event.preventDefault();
    const value = clean(name.input.value, MAX_NAME);
    if (!value) {
      error.textContent = 'Write your name first.';
      name.input.focus();
      return;
    }
    act(() => session.setName(value));
  };
  return {
    nodes: [card(
      h('h2', { tabindex: '-1' }, guest ? 'You are invited to play' : 'Who is playing?'),
      h('p', { class: 'lede' }, '8 questions, each on your own screen. Answer in secret, then find out what the other one said.'),
      h('form', { onsubmit: submit, novalidate: true },
        name.label, error,
        h('button', { type: 'submit', class: 'primary wide' }, guest ? 'Join the game' : 'Continue')))],
  };
}

function waitingScreen(view) {
  if (view.me.role === 'guest') {
    return {
      nodes: [card(
        h('h2', { tabindex: '-1' }, 'Looking for the other player'),
        h('p', { class: 'lede' }, 'Keep this page open. You get in as soon as they have the game open too.'))],
    };
  }
  const url = `${location.origin}${location.pathname}#${roomKey}`;
  const link = h('input', { type: 'text', class: 'link', readonly: true, onfocus: () => link.select() });
  link.value = url;
  const canShare = typeof navigator.share === 'function';
  const copy = h('button', { type: 'button', class: canShare ? 'secondary' : 'primary' }, 'Copy link');
  let resetTimer = 0;
  copy.addEventListener('click', async () => {
    let done = false;
    try {
      await navigator.clipboard.writeText(url);
      done = true;
    } catch {
      link.focus();
      link.select();
      try { done = document.execCommand('copy'); } catch { /* the link stays selected to copy by hand */ }
    }
    copy.textContent = done ? 'Link copied' : 'Copy the selected link';
    say(copy.textContent);
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => { copy.textContent = 'Copy link'; }, 2500);
  });
  // Opens the phone's own share menu. Closing it without sending is not an error.
  const share = canShare && h('button', {
    type: 'button',
    class: 'primary',
    onclick: () => navigator.share({ title: 'Jiddra inte', text: `${view.me.name} dares you to a game of Jiddra inte. Think you know me?`, url }).catch(() => {}),
  }, 'Send invite');
  return {
    nodes: [card(
      h('h2', { tabindex: '-1' }, 'Invite your other half'),
      h('p', { class: 'lede' }, 'Send them this link. They open it on their own phone or computer, and you each play on your own screen.'),
      h('label', { class: 'field' }, h('span', {}, 'Invite link'), link),
      h('div', { class: 'actions' }, share, copy),
      h('p', { class: 'soft small' }, 'Only send it to one person. The game only has room for two.'))],
  };
}

const KINDS = {
  guess: {
    name: 'Guess me',
    blurb: 'One of you answers, the other guesses. Points for every match.',
    intro: '6 questions from the pack, then you each write your own.',
    icon: 'mode-guess',
    strip: 'tomato',
    mix: MIXED,
    packs: PACKS,
    moods: [
      { name: 'Easy does it', strip: 'green', ids: ['vemavoss', 'trams', 'asikter', 'mat', 'film'] },
      { name: 'You and me', strip: 'blush', ids: ['vartforsta', 'nostalgi', 'framtid', 'aventyr', 'distans'] },
      { name: 'Later that night', strip: 'plum', ids: ['djupt', 'tankom', 'hemligheter', 'rodaflaggor', 'nattlampan'] },
    ],
  },
  talk: {
    name: 'Spill it',
    blurb: 'You both answer the same question, then open up one at a time.',
    intro: '8 open questions. No points, just the two of you.',
    icon: 'mode-talk',
    strip: 'plum',
    mix: TALK_MIX,
    packs: TALKS,
    moods: [
      { name: 'Our moments', strip: 'tomato', ids: ['remember', 'places', 'people', 'embarrassing'] },
      { name: 'About us', strip: 'blush', ids: ['firstmet', 'momentknew', 'youreyes', 'ushonestly'] },
      { name: 'Easy to start', strip: 'green', ids: ['simplehard', 'weird', 'hottakes'] },
      { name: 'Say it out loud', strip: 'blush', ids: ['awkward', 'wowshit'] },
      { name: 'After dark, 18+', strip: 'plum', ids: [], adult: true },
    ],
  },
  match: {
    name: 'Secret yes',
    blurb: 'Yes, no or maybe, in secret. You only see what neither of you said no to.',
    intro: '12 things you could do together. A no from either of you stays hidden.',
    icon: 'mode-match',
    strip: 'green',
    mix: MATCH_MIX,
    packs: MATCHES,
    moods: [
      { name: 'The two of you', strip: 'green', ids: [] },
      { name: 'After dark, 18+', strip: 'plum', ids: [], adult: true },
    ],
  },
};

function kindPicker(title, intro, onBack) {
  return [
    h('div', { class: 'intro' }, h('h2', { tabindex: '-1' }, title), intro,
      onBack && h('button', { type: 'button', class: 'quiet', onclick: () => act(onBack) }, 'Back to the result')),
    h('div', { class: 'kinds' }, ...Object.entries(KINDS).map(([id, kind]) =>
      h('button', { type: 'button', class: `kind ${kind.strip}`, onclick: () => act(() => { gameKind = id; render(session.view()); }) },
        h('span', { class: 'art' }, packIcon(kind.icon)),
        h('span', { class: 'words' }, h('b', {}, kind.name), h('i', {}, kind.blurb))))),
  ];
}

function packPicker() {
  const kind = KINDS[gameKind];
  const start = button('', () => {
    const id = list.querySelector('input:checked')?.value;
    if (!id) return;
    picking = false;
    session.start(id);
    if (session) render(session.view());
  });
  start.classList.add('wide');
  const label = (pack) => setText(start, `Start with ${pack.name}`);
  const tile = (pack, strip) => {
    const input = h('input', { type: 'radio', name: 'pack', value: pack.id, onchange: () => label(pack) });
    input.checked = pack === kind.mix;
    return h('label', { class: `pack ${strip}${pack === kind.mix ? ' mixed' : ''}` }, input,
      h('span', { class: 'face' },
        h('span', { class: 'art' }, packIcon(pack.icon || pack.id)),
        h('span', { class: 'words' }, h('b', {}, pack.name), h('i', {}, pack.blurb)),
        pack.adult && h('small', { class: 'adult' }, '18+')));
  };
  // Adult packs go to the adult group if there is one, unknown packs to the last ordinary group.
  const dark = kind.moods.find((mood) => mood.adult);
  const moodOf = (pack) => (pack.adult && dark)
    || kind.moods.find((mood) => mood.ids.includes(pack.id))
    || kind.moods.findLast((mood) => !mood.adult);
  const groups = kind.moods
    .map((mood) => ({ ...mood, packs: kind.packs.filter((pack) => moodOf(pack) === mood) }))
    .filter((mood) => mood.packs.length);
  const list = h('fieldset', { class: 'moods' },
    h('legend', { class: 'sr' }, 'Question packs'),
    h('div', { class: 'packs' }, tile(kind.mix, kind.strip)),
    ...groups.map((mood) => h('div', { role: 'group', 'aria-label': mood.name },
      h('h3', {}, mood.name),
      h('div', { class: 'packs' }, ...mood.packs.map((pack) => tile(pack, mood.strip))))));
  label(kind.mix);
  return [
    h('div', { class: 'intro' }, h('h2', { tabindex: '-1' }, kind.name), h('p', { class: 'lede' }, kind.intro),
      h('button', { type: 'button', class: 'quiet', onclick: () => act(() => { gameKind = null; render(session.view()); }) }, 'Switch game')),
    list,
    h('div', { class: 'dock' }, start),
  ];
}

function lobbyScreen(view) {
  if (view.me.role === 'host') {
    if (gameKind) return { nodes: packPicker() };
    const intro = h('p', { class: 'lede' });
    const patch = (v) => setText(intro, solo ? 'You play both parts, one at a time.' : `${peerName(v)} is here.`);
    patch(view);
    return { nodes: kindPicker('What are you two playing?', intro), patch };
  }
  const title = h('h2', { tabindex: '-1' });
  const patch = (v) => setText(title, `${peerName(v)} is picking tonight's game`);
  patch(view);
  return {
    nodes: [card(title,
      h('p', { class: 'lede' }, 'Guess each other\'s answers, open up about the same question, or find out what you both want. No rush.'))],
    patch,
  };
}

function roundHead(view) {
  const { round } = view;
  const name = peerName(view);
  const mine = round.subject === 'me';
  const turn = {
    answer: mine ? 'Your turn: answer about yourself' : `Guess what ${name} answered`,
    wait: `${name}'s turn`,
    locked: `${name} is guessing`,
    judge: mine ? 'You decide' : `${name} decides`,
    reveal: mine ? 'This one was about you' : `This one was about ${name}`,
  }[round.stage];
  const role = mine ? view.me.role : other(view.me.role);
  // Colour follows whoever is up: the subject, except while someone is guessing.
  const up = round.stage === 'locked' ? other(view.me.role) : round.stage === 'answer' ? view.me.role : role;
  return [
    h('div', { class: 'meta' },
      h('span', { class: 'dots', 'aria-hidden': 'true' }, ...EMPTY.map((_, i) => h('i', { class: i < round.index ? 'done' : i === round.index ? 'now' : '' }))),
      h('span', {}, `Round ${round.index + 1} of ${round.total}`),
      round.points > 1 && h('span', { class: 'double' }, 'Counts double')),
    h('p', { class: `turn ${up}` }, turn),
  ];
}

const questionHeading = (view) => h('h2', { tabindex: '-1', id: 'question' }, questionText(view.round, view));

const pencilLine = (text) => h('p', { class: 'pencil' }, pencilIcon(), text);

function waitScreen(view) {
  const { round } = view;
  const own = round.kind === 'own';
  const line = h('span');
  const patch = (v) => {
    const name = peerName(v);
    if (!v.peer?.online) setText(line, `${name} is away for a moment. The game waits.`);
    else if (own) setText(line, `${name} is writing a question for you`);
    else setText(line, round.kind === 'choice' ? `${name} is picking an answer` : `${name} is writing an answer`);
  };
  patch(view);
  return {
    nodes: [card(...roundHead(view),
      round.question ? questionHeading(view) : h('h2', { tabindex: '-1' }, 'A question of their own is on its way'),
      pencilLine(line),
      h('p', { class: 'soft' }, 'Then it is your turn to guess.'))],
    patch,
  };
}

// Enter moves on instead of locking, so nothing is sent by accident.
function enterMovesTo(field, next) {
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      next.focus();
    }
  });
}

function answerScreen(view) {
  const { round } = view;
  const mine = round.subject === 'me';
  if (round.kind === 'own' && mine) return writeOwnScreen(view);

  const name = peerName(view);
  const error = errorLine();
  const lock = h('button', { type: 'submit', class: 'primary wide' }, mine ? 'Lock my answer' : 'Lock my guess');
  let body;
  let read;
  if (round.kind === 'choice') {
    body = h('fieldset', { class: 'choices', 'aria-labelledby': 'question' },
      ...round.question.options.map((option, i) =>
        h('label', { class: 'choice' },
          h('input', { type: 'radio', name: 'answer', value: i }),
          h('span', {}, optionText(option, round.subject, view, 'Me')))));
    read = () => {
      const picked = body.querySelector('input:checked');
      return picked ? Number(picked.value) : null;
    };
  } else {
    const input = h('textarea', { rows: 3, maxlength: MAX_TEXT, enterkeyhint: 'done', 'aria-describedby': 'question' });
    enterMovesTo(input, lock);
    body = h('label', { class: 'field' }, h('span', {}, mine ? 'Your answer' : 'Your guess'), input,
      h('small', {}, mine ? `${name} guesses once you have locked it.` : `${name} decides if you were close enough.`));
    read = () => clean(input.value, MAX_TEXT) || null;
  }
  const form = h('form', {
    novalidate: true,
    oninput: () => { error.textContent = ''; },
    onsubmit: (event) => {
      event.preventDefault();
      if (lock.disabled) return;
      const value = read();
      if (value === null) {
        error.textContent = round.kind === 'choice' ? 'Pick one first.' : 'Write something first.';
        return;
      }
      act(() => session.lock(value));
    },
  }, body, error, lock);
  const patch = (v) => { lock.disabled = v.round.canLock === false; };
  patch(view);
  return { nodes: [card(...roundHead(view), questionHeading(view), form)], patch };
}

function writeOwnScreen(view) {
  const name = peerName(view);
  const question = h('textarea', { class: 'short', rows: 2, maxlength: MAX_QUESTION, enterkeyhint: 'next', placeholder: 'What did I want to be when I was seven?' });
  const answer = h('input', { type: 'text', maxlength: MAX_TEXT, autocomplete: 'off', enterkeyhint: 'done' });
  const error = errorLine();
  const lock = h('button', { type: 'submit', class: 'primary wide' }, 'Lock question and answer');
  enterMovesTo(question, answer);
  enterMovesTo(answer, lock);
  const form = h('form', {
    novalidate: true,
    oninput: () => { error.textContent = ''; },
    onsubmit: (event) => {
      event.preventDefault();
      const q = clean(question.value, MAX_QUESTION);
      const a = clean(answer.value, MAX_TEXT);
      if (!q || !a) {
        error.textContent = q ? 'Write the true answer too.' : 'Write a question first.';
        (q ? answer : question).focus();
        return;
      }
      act(() => session.lock(a, q));
    },
  },
  h('label', { class: 'field' }, h('span', {}, 'Your question'), question),
  h('label', { class: 'field' }, h('span', {}, 'The true answer'), answer,
    h('small', {}, `${name} sees the question now, and the answer after guessing.`)),
  error, lock);
  return { nodes: [card(...roundHead(view), h('h2', { tabindex: '-1' }, 'Write a question about yourself'), form)] };
}

function letter(role, label, text) {
  return h('div', { class: `letter ${role}` }, h('dt', {}, label), h('dd', {}, text),
    h('span', { class: 'flap', 'aria-hidden': 'true' }, heartIcon()));
}

function lockedScreen(view) {
  const line = h('span');
  const patch = (v) => setText(line, v.peer?.online
    ? `${peerName(v)} is guessing what you said`
    : `${peerName(v)} is away for a moment. Your answer is saved.`);
  patch(view);
  return {
    nodes: [card(...roundHead(view), questionHeading(view),
      h('dl', { class: 'letters' }, letter(view.me.role, 'You answered', answerText(view.round.myValue, view.round, view, true))),
      pencilLine(line))],
    patch,
  };
}

function bothLetters(view) {
  const { round } = view;
  const mine = round.subject === 'me';
  const name = peerName(view);
  const my = letter(view.me.role, mine ? 'You answered' : 'You guessed', answerText(round.myValue, round, view, true));
  const theirs = letter(other(view.me.role), mine ? `${name} guessed` : `${name} answered`, answerText(round.peerValue, round, view, false));
  // Text rounds open at judging, choice rounds at the reveal. Only the first time.
  const fresh = !opened.has(round.index);
  opened.add(round.index);
  return h('dl', { class: fresh ? 'letters fresh' : 'letters' }, ...(mine ? [my, theirs] : [theirs, my]));
}

function judgeScreen(view) {
  const mine = view.round.subject === 'me';
  const name = peerName(view);
  return {
    nodes: [card(...roundHead(view), questionHeading(view), bothLetters(view),
      mine
        ? h('div', { class: 'actions' },
          button('Count it', () => session.judge(true)),
          button('Nope, jiddra inte', () => session.judge(false), 'secondary'))
        : pencilLine(`${name} is judging your guess`))],
  };
}

function revealScreen(view) {
  const { round } = view;
  const mine = round.subject === 'me';
  const name = peerName(view);
  let title;
  let outcome;
  if (round.match) {
    title = mine ? `${name} knows you` : 'You got it!';
    outcome = `${points(round.points)} to ${mine ? name : 'you'}.`;
  } else {
    title = mine ? 'Not this time' : 'Jiddra inte!';
    outcome = `No points${mine ? ` for ${name}` : ''} this round.`;
  }
  const last = round.index + 1 >= round.total;
  return {
    nodes: [card(...roundHead(view),
      rings(round.match ? 84 : 172, { kind: round.match ? 'meet' : 'miss' }),
      h('h2', { class: 'verdict', tabindex: '-1' }, title),
      h('p', { class: 'lede' }, outcome),
      h('h3', {}, questionText(round, view)),
      bothLetters(view),
      button(last ? 'See the result' : 'Next round', () => session.next(), 'primary wide'),
      !solo && h('p', { class: 'soft small' }, `You or ${name} can move on for both.`))],
  };
}

function headline(percent) {
  if (percent >= 90) return 'You two share a brain';
  if (percent >= 65) return 'You know each other well';
  if (percent >= 35) return 'Not bad, with a few surprises';
  return 'Jiddra inte, you need more date nights';
}

function recapRow(item, view) {
  const mine = item.subject === 'me';
  const name = peerName(view);
  return h('li', {},
    h('h4', {}, questionText(item, view)),
    h('p', {}, `${mine ? 'You' : name} answered: ${answerText(item.truth, item, view, mine)}`),
    h('p', {}, `${mine ? name : 'You'} guessed: ${answerText(item.guess, item, view, !mine)}`),
    h('span', { class: item.match ? 'tag hit' : 'tag' }, item.match ? `Match, ${points(item.points)}` : 'Miss'));
}

function resultScreen(view) {
  const { result, me } = view;
  const host = me.role === 'host';
  if (host && picking) {
    if (gameKind) return { nodes: packPicker() };
    return {
      nodes: kindPicker('What are you playing now?', h('p', { class: 'lede' }, 'Same two people, new questions.'),
        () => { picking = false; render(session.view()); }),
    };
  }
  if (reading) return bookScreen(() => { reading = false; render(session.view()); });
  if (result.mode === 'talk') return talkResult(view);
  if (result.mode === 'match') return matchResult(view);
  const name = peerName(view);
  return {
    nodes: [
      card(
        rings(172 - result.percent * 1.3, { kind: 'meet' }), // the more they matched, the closer they get
        h('p', { class: 'percent' }, `${result.percent}%`),
        h('h2', { tabindex: '-1' }, headline(result.percent)),
        h('ul', { class: 'tally' },
          h('li', { class: me.role }, h('span', {}, `You about ${name}`), h('b', {}, `${result.me} of ${result.max}`)),
          h('li', { class: other(me.role) }, h('span', {}, `${name} about you`), h('b', {}, `${result.peer} of ${result.max}`))),
        result.packName && h('p', { class: 'soft' }, `Question pack: ${result.packName}`),
        host
          ? button('Play again', () => { picking = true; gameKind = null; render(session.view()); }, 'primary wide')
          : h('p', {}, `${name} can start a new game.`),
        bookButton()),
      card(h('h3', {}, 'Round by round'),
        h('ol', { class: 'recap' }, ...result.rounds.map((item) => recapRow(item, view)))),
    ],
  };
}

function fullScreen() {
  return {
    nodes: [card(
      h('h2', { tabindex: '-1' }, 'This game already has two players'),
      h('p', { class: 'lede' }, 'Ask for a new link, or start a game of your own.'),
      button('Go to start', leaveRoom, 'primary wide'))],
  };
}

/* ---------- talk: both answer, then open up one at a time ---------- */

/** Skipping is always fine until both answers are open. It skips for both, so it asks once more. */
function skipButton(label = 'Skip this one') {
  let armed = false;
  const skip = h('button', { type: 'button', class: 'quiet skip' }, label);
  skip.addEventListener('click', () => act(() => {
    if (armed) { session.skip(); return; }
    armed = true;
    skip.textContent = 'Tap again to skip it for both';
    setTimeout(() => { armed = false; skip.textContent = label; }, 3500);
  }));
  return skip;
}

function talkHead(view, label, role) {
  const { round } = view;
  return [
    h('div', { class: 'meta' },
      h('span', { class: 'dots', 'aria-hidden': 'true' }, ...EMPTY.map((_, i) => h('i', { class: i < round.index ? 'done' : i === round.index ? 'now' : '' }))),
      h('span', {}, `Round ${round.index + 1} of ${round.total}`)),
    h('p', { class: `turn ${role}` }, label),
  ];
}

function talkAnswer(view) {
  const name = peerName(view);
  const error = errorLine();
  const lock = h('button', { type: 'submit', class: 'primary wide' }, 'Lock it in');
  const input = h('textarea', { class: 'long', rows: 5, maxlength: MAX_TALK, enterkeyhint: 'done', 'aria-describedby': 'question' });
  enterMovesTo(input, lock);
  const hint = h('small');
  const room = h('small', { hidden: true });
  const skip = skipButton();
  const form = h('form', {
    novalidate: true,
    oninput: () => {
      error.textContent = '';
      const left = MAX_TALK - input.value.length;
      room.hidden = left > 80;
      setText(room, `${left} characters left`);
    },
    onsubmit: (event) => {
      event.preventDefault();
      const value = clean(input.value, MAX_TALK);
      if (!value) {
        error.textContent = 'Write something first, or skip it.';
        return;
      }
      act(() => session.lock(value));
    },
  }, h('label', { class: 'field' }, h('span', {}, 'Your answer'), input, room, hint), error, lock, skip);
  const patch = (v) => {
    lock.disabled = v.round.canLock === false;
    skip.hidden = v.round.canSkip === false;
    setText(hint, v.round.peerLocked && !solo
      ? `${name} is done. Take your time.`
      : `Sealed until you open it. ${name} answers the same question.`);
  };
  patch(view);
  return { nodes: [card(...talkHead(view, 'Both of you answer', view.me.role), questionHeading(view), form)], patch };
}

function envelope(view, role, owner, text, open) {
  const id = `${view.round.index}|${role}`;
  const fresh = open && !opened.has(id);
  if (open) opened.add(id);
  return h('div', { class: `envelope ${role} ${open ? 'open' : 'shut'}${fresh ? ' unseal' : ''}` },
    h('dt', {}, owner), h('dd', { class: text.length > 110 ? 'long' : '' }, open ? text : h('span', { class: 'sr' }, 'Sealed')),
    (!open || fresh) && h('span', { class: 'sealed', 'aria-hidden': 'true' },
      h('span', { class: 'pocket' }), h('span', { class: 'lid' }), h('span', { class: 'wax' }, heartIcon())));
}

function talkLocked(view) {
  const line = h('span');
  const skip = skipButton();
  const patch = (v) => {
    setText(line, v.peer?.online ? `${peerName(v)} is still writing` : `${peerName(v)} is away for a moment. Your answer is saved.`);
    skip.hidden = v.round.canSkip === false;
  };
  patch(view);
  return {
    nodes: [card(...talkHead(view, 'Yours is sealed', view.me.role), questionHeading(view),
      h('dl', { class: 'envelopes' }, envelope(view, view.me.role, 'You', '', false)),
      pencilLine(line), skip)],
    patch,
  };
}

function talkOpen(view) {
  const { round, me } = view;
  const name = peerName(view);
  const theirs = other(me.role);
  const both = round.myOpen && round.peerOpen;
  let label = 'Both sealed';
  let note = 'Who goes first? You decide.';
  if (both) {
    label = 'Both open';
    note = 'Talk it out. Move on when you both feel done.';
  } else if (round.peerOpen) {
    label = `${name} opened up`;
    note = "Talk about it. Open yours when you're ready.";
  } else if (round.myOpen) {
    label = 'You opened up';
    note = `Talk about it. ${name} opens when you're ready.`;
  }
  // The host always sits on the left, so both screens look the same.
  const cards = {
    [me.role]: envelope(view, me.role, 'You', answerText(round.myValue, round, view, true), round.myOpen),
    [theirs]: envelope(view, theirs, name, answerText(round.peerValue, round, view, false), round.peerOpen),
  };
  return {
    nodes: [card(...talkHead(view, label, round.peerOpen && !both ? theirs : me.role), questionHeading(view),
      h('dl', { class: `envelopes${round.myOpen || round.peerOpen ? '' : ' pair'}` }, cards.host, cards.guest),
      h('p', { class: 'note' }, note),
      round.canOpen && button('Open mine', () => session.open(), 'primary wide'),
      // Alone at one screen you hold both cards.
      solo && !round.myOpen && !round.peerOpen && button(`Open ${name}'s`, () => solo[theirs].open(), 'secondary wide'),
      round.canNext && button(round.index + 1 >= round.total ? 'See what you said' : 'Next question', () => session.next(), 'primary wide'),
      round.canSkip && skipButton(round.myOpen ? 'Skip this one' : 'Keep mine closed'))],
  };
}

function talkResult(view) {
  const { result, me } = view;
  const name = peerName(view);
  const spilled = result.rounds.filter((r) => !r.skipped).length;
  return {
    nodes: [
      card(
        rings(172 - spilled * 13, { kind: 'meet' }),
        h('h2', { class: 'verdict', tabindex: '-1' }, spilled ? 'Well, that got honest' : 'Lips sealed, then'),
        h('p', { class: 'lede' }, spilled
          ? `You opened up about ${spilled === 8 ? 'all 8 questions' : spilled === 1 ? '1 question' : `${spilled} questions`}. Everything you said is below.`
          : 'You skipped every question. Some nights are like that.'),
        result.packName && h('p', { class: 'soft' }, `Question pack: ${result.packName}`),
        me.role === 'host'
          ? button('Play again', () => { picking = true; gameKind = null; render(session.view()); }, 'primary wide')
          : h('p', {}, `${name} can start a new game.`),
        bookButton()),
      card(h('h3', {}, 'What you said'),
        h('ol', { class: 'recap' }, ...result.rounds.map((item) => h('li', {},
          h('h4', {}, questionText({ ...item, kind: 'talk' }, view)),
          // An answer opened before the skip is still here.
          h('dl', { class: 'quotes' },
            item.mine && h('div', { class: me.role }, h('dt', {}, 'You'), h('dd', {}, item.mine)),
            item.theirs && h('div', { class: other(me.role) }, h('dt', {}, name), h('dd', {}, item.theirs))),
          item.skipped && h('span', { class: 'tag' }, 'Skipped'))))),
    ],
  };
}

/* ---------- match: yes, maybe or no in secret, then only what you share ---------- */

function matchHead(view, label) {
  const { round } = view;
  return [
    h('div', { class: 'meta' },
      h('span', { class: 'dots', 'aria-hidden': 'true' }, ...Array.from({ length: round.total }, (_, i) => h('i', { class: i < round.index ? 'done' : i === round.index ? 'now' : '' }))),
      round.stage === 'answer' && h('span', {}, `${round.index + 1} of ${round.total}`)),
    h('p', { class: `turn ${view.me.role}` }, label),
  ];
}

const undoButton = (view) => view.round.canUndo
  && h('button', { type: 'button', class: 'quiet skip', onclick: () => act(() => session.undo()) }, 'Change my last answer');

function matchAnswer(view) {
  return {
    nodes: [card(...matchHead(view, 'Would you like to...'), questionHeading(view),
      h('div', { class: 'picks', role: 'group', 'aria-labelledby': 'question' },
        ...[['Yes', 2], ['Maybe', 1], ['No', 0]].map(([label, value]) => button(label, () => session.pick(value), `secondary pick-${value}`))),
      h('p', { class: 'soft small' }, 'Two yeses is a match. A maybe shows up as something to talk about, unless one of you said no. A no is never shown.'),
      undoButton(view))],
  };
}

function matchReview(view) {
  return {
    nodes: [card(...matchHead(view, 'All answered'),
      h('h2', { tabindex: '-1' }, 'Ready to find out?'),
      h('p', { class: 'lede' }, `Once you lock, you can't change your answers. Nothing is shown until ${peerName(view)} has locked too.`),
      button('Lock my answers', () => session.finish(), 'primary wide'),
      undoButton(view))],
  };
}

function matchLocked(view) {
  const line = h('span');
  const patch = (v) => setText(line, v.peer?.online ? `${peerName(v)} is still choosing` : `${peerName(v)} is away for a moment. Your answers are saved.`);
  patch(view);
  return { nodes: [card(...matchHead(view, 'Yours are locked'), h('h2', { tabindex: '-1' }, 'Now we wait'), pencilLine(line))], patch };
}

function matchResult(view) {
  const { result, me } = view;
  const both = result.rounds.filter((item) => item.both);
  const maybe = result.rounds.filter((item) => !item.both);
  const list = (items) => h('ul', { class: 'recap' }, ...items.map((item) => h('li', {}, h('h4', {}, questionText({ ...item, kind: 'match' }, view)))));
  return {
    nodes: [
      card(
        rings(172 - both.length * 11, { kind: 'meet' }),
        h('h2', { class: 'verdict', tabindex: '-1' }, both.length ? `${both.length} shared ${both.length === 1 ? 'yes' : 'yeses'}` : 'No shared yes this time'),
        h('p', { class: 'lede' }, both.length ? 'You both want this. No more hinting.' : maybe.length ? 'But there is something to talk about below.' : 'Different moods tonight. Try another pack.'),
        both.length > 0 && list(both),
        result.packName && h('p', { class: 'soft' }, `Pack: ${result.packName}`),
        me.role === 'host'
          ? button('Play again', () => { picking = true; gameKind = null; render(session.view()); }, 'primary wide')
          : h('p', {}, `${peerName(view)} can start a new game.`),
        bookButton()),
      maybe.length > 0 && card(h('h3', {}, 'Worth talking about'),
        h('p', { class: 'soft' }, 'At least one of you said maybe, and nobody said no.'), list(maybe)),
    ],
  };
}

/* ---------- our book ---------- */

/** The open answers of the current game as finished texts, so later changes to questions or names leave the book alone. */
function bookEntry(room) {
  const story = room.story();
  if (!story?.rounds.length) return null;
  const view = room.view();
  const name = peerName(view);
  const mine = view.me.role;
  const line = (byMe, verb, text) => ({ role: byMe ? mine : other(mine), who: `${byMe ? view.me.name : name}${verb}`, text });
  const toRound = {
    guess: (item) => {
      const about = item.subject === 'me';
      return {
        q: questionText(item, view),
        lines: [line(about, ' answered', answerText(item.truth, item, view)), line(!about, ' guessed', answerText(item.guess, item, view))],
        tag: item.match ? 'Match' : 'Miss', hit: item.match,
      };
    },
    talk: (item) => ({
      q: questionText({ ...item, kind: 'talk' }, view),
      lines: [[true, item.mine], [false, item.theirs]].filter(([, text]) => text !== null).map(([byMe, text]) => line(byMe, '', text)),
      tag: item.skipped ? 'Skipped' : '', hit: false,
    }),
    match: (item) => ({ q: questionText({ ...item, kind: 'match' }, view), lines: [], tag: item.both ? 'You both said yes' : 'Worth talking about', hit: item.both }),
  }[story.mode];
  return { id: story.id, kind: KINDS[story.mode].name, pack: story.packName, names: [view.me.name, name], rounds: story.rounds.map(toRound) };
}

const bookButton = () => !solo && h('button', { type: 'button', class: 'quiet skip', onclick: () => act(() => { reading = true; render(session.view()); }) }, 'Open our book');

async function saveCopy() {
  const file = new File([bookText(readBook())], 'jiddra-inte-our-book.txt', { type: 'text/plain' });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] }).catch(() => {});
    return;
  }
  const url = URL.createObjectURL(file);
  h('a', { href: url, download: file.name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function bookGame(game) {
  const item = h('details', { class: 'card game' });
  let armed = false;
  const remove = h('button', { type: 'button', class: 'quiet skip' }, 'Remove from the book');
  remove.addEventListener('click', () => act(() => {
    if (armed) { removeGame(game.id); item.remove(); return; }
    armed = true;
    remove.textContent = 'Tap again to remove it for good';
    setTimeout(() => { armed = false; remove.textContent = 'Remove from the book'; }, 3500);
  }));
  item.append(
    h('summary', {}, h('b', {}, game.pack), h('span', { class: 'soft small' }, `${titleOf(game)}. ${game.kind}, ${game.rounds.length} saved`)),
    h('ol', { class: 'recap' }, ...game.rounds.map((round) => h('li', {},
      h('h4', {}, round.q),
      round.lines.length > 0 && h('dl', { class: 'quotes' }, ...round.lines.map((l) =>
        h('div', { class: l.role === 'guest' ? 'guest' : 'host' }, h('dt', {}, l.who), h('dd', {}, l.text)))),
      round.tag && h('span', { class: round.hit ? 'tag hit' : 'tag' }, round.tag)))),
    remove);
  return item;
}

function bookScreen(onBack) {
  const games = readBook();
  return {
    nodes: [
      h('div', { class: 'intro book' }, h('h2', { tabindex: '-1' }, 'Our book'),
        h('p', { class: 'lede' }, games.length ? 'Everything you two have opened, saved on this device.' : 'Empty so far. Answers land here as soon as you both can see them.'),
        h('div', { class: 'actions' },
          button('Close the book', onBack, 'secondary'),
          games.length > 0 && button('Save a copy', saveCopy, 'secondary')),
        games.length > 0 && h('p', { class: 'small' }, 'A phone can clear what a website has saved. Save a copy now and then.')),
      ...games.map(bookGame),
    ],
  };
}

const matchScreens = { answer: matchAnswer, review: matchReview, locked: matchLocked };
const talkScreens = { answer: talkAnswer, locked: talkLocked, open: talkOpen };
const playScreens = { wait: waitScreen, answer: answerScreen, locked: lockedScreen, judge: judgeScreen, reveal: revealScreen };
const phaseScreens = { name: nameScreen, waiting: waitingScreen, lobby: lobbyScreen, result: resultScreen, full: fullScreen };

/* ---------- rendering ---------- */

// Heartbeats bring a new view every few seconds. Only a changed key replaces the screen.
function screenKey(view) {
  if (view.phase === 'play') {
    const { round } = view;
    return ['play', view.me.role, round.index, round.stage, round.kind, Boolean(round.question), round.match, round.myOpen, round.peerOpen].join('|');
  }
  return [view.phase, picking, gameKind, reading].join('|');
}

function show(key, screen, layout) {
  const first = current.key === null;
  current = { key, patch: screen.patch || null };
  readyAt = first ? 0 : performance.now() + 350;
  document.body.dataset.screen = layout;
  screenEl.replaceChildren(...screen.nodes.filter(Boolean));
  if (first) return;
  window.scrollTo(0, 0);
  screenEl.querySelector('[tabindex="-1"]')?.focus({ preventScroll: true });
}

function render(view) {
  if (!session) return;
  if (view.phase !== 'result') picking = reading = false;
  if (!solo && !keepGame(bookEntry(session))) bookFull = true;
  if (view.phase === 'play') {
    gameKind = null;
    if (view.round.index === 0 && ['answer', 'wait'].includes(view.round.stage)) opened.clear();
  }
  updateIfOutdated(view);
  updateNotice(view);
  const key = screenKey(view);
  if (key !== current.key) {
    const build = view.phase === 'play' ? ({ talk: talkScreens, match: matchScreens }[view.round.kind] ?? playScreens)[view.round.stage] : phaseScreens[view.phase];
    const wide = (view.phase === 'lobby' && view.me.role === 'host') || picking;
    const layout = wide ? 'lobby' : ['play', 'result'].includes(view.phase) ? view.phase : 'room';
    if (build) show(key, build(view), layout);
  } else if (current.patch) {
    current.patch(view);
  }
  updatePlayers(view);
  announce(view);
}

function talkNews(view) {
  const { round } = view;
  const name = peerName(view);
  if (round.stage === 'answer') return 'New question. Both of you answer.';
  if (round.stage === 'locked') return `Your answer is sealed. ${name} is still writing.`;
  if (round.myOpen && round.peerOpen) return 'Both answers are open.';
  if (round.peerOpen) return `${name} opened: ${round.peerValue}`;
  if (round.myOpen) return `Yours is open. ${name} opens next.`;
  return 'Both answers are sealed. Decide who opens first.';
}

function matchNews({ round }) {
  if (round.stage === 'locked') return 'Your answers are locked.';
  return round.stage === 'review' ? 'That was the last one. Lock your answers.' : '';
}

function announce(view) {
  const { round, phase } = view;
  const now = { where: `${phase}|${round?.index}`, stage: `${round?.stage ?? ''}${round?.myOpen ? 'm' : ''}${round?.peerOpen ? 'p' : ''}` };
  const same = now.where === spoken.where;
  const name = peerName(view);
  if (phase === 'play' && round.kind === 'talk') {
    if (!(same && now.stage === spoken.stage)) say(talkNews(view));
  } else if (phase === 'play' && round.kind === 'match') {
    if (!(same && now.stage === spoken.stage) && matchNews(view)) say(matchNews(view));
  } else if (phase === 'play' && !(same && now.stage === spoken.stage)) {
    const mine = round.subject === 'me';
    say({
      wait: `It is ${name}'s turn to answer.`,
      answer: mine ? 'Your turn to answer.' : `${name} has locked an answer. Your turn to guess.`,
      locked: `Your answer is locked. ${name} is guessing.`,
      judge: mine ? `${name} has guessed. You decide if it counts.` : 'Your guess is locked. Both answers are open.',
      reveal: round.match ? `Match. ${points(round.points)}.` : 'Miss. No points.',
    }[round.stage]);
  } else if (phase === 'lobby' && spoken.where && !same) {
    say(`${name} is here.`);
  } else if (phase === 'result' && !same) {
    say(view.result.mode !== 'guess' ? 'That was the last one.' : `Result: ${view.result.percent} percent.`);
  }
  spoken = now;
}

// A phone can keep older question files for a few minutes. Fetching them again replaces the kept copies.
const FILES = ['./', 'app.js', 'game.js', 'net.js', 'questions.js', 'talks.js', 'matches.js', 'book.js', 'style.css', 'icons.svg'];
async function updateGame() {
  await Promise.allSettled(FILES.map((file) => fetch(file, { cache: 'reload' })));
  location.reload();
}

/** Before a game there is nothing to lose, so update without asking. Once per visit, in case it does not help. */
function updateIfOutdated(view) {
  if (!view.outdated || solo || ['play', 'result'].includes(view.phase)) return;
  try {
    if (sessionStorage.getItem('jiddrainte:updated')) return;
    sessionStorage.setItem('jiddrainte:updated', '1');
  } catch { return; }
  updateGame();
}

function updateNotice(view) {
  let text = '';
  if (view.status === 'online') wasOnline = true;
  if (view.status !== 'online') text = wasOnline ? 'Reconnecting. Your game is saved.' : 'Connecting';
  else if (view.peer && !view.peer.online && ['lobby', 'play', 'result'].includes(view.phase)) {
    text = `${peerName(view)} is away for a moment. The game waits.`;
  } else if (view.outdated) text = OUTDATED;
  else if (bookFull && view.phase === 'result') text = BOOK_FULL;
  if (solo || view.phase === 'full') text = '';
  if (text === noticeEl.dataset.next) return;
  noticeEl.dataset.next = text;
  clearTimeout(noticeTimer);
  // Short dropouts are not worth mentioning.
  if (text) noticeTimer = setTimeout(() => {
    setText(noticeEl, text);
    if (text === OUTDATED) noticeEl.append(' ', button('Update', updateGame, 'quiet'));
  }, 1200);
  else setText(noticeEl, '');
}

/* ---------- solo ---------- */

// Both players change on every move, so wait until they agree before drawing.
let soloQueued = false;
function soloChanged() {
  if (soloQueued) return;
  soloQueued = true;
  setTimeout(() => { soloQueued = false; renderSolo(); });
}

function renderSolo() {
  if (!solo) return;
  const next = solo.active();
  if (next.view().phase === 'waiting') return;
  const swapped = session && session !== next;
  session = next;
  const view = session.view();
  setText(bannerEl, `Test mode: now playing as ${view.me.name}`);
  render(view);
  if (!swapped || view.phase !== 'play' || calm.matches) return;
  if (view.round.myOpen || view.round.peerOpen) return; // the opened letter is the moment, do not cover it
  const target = screenEl.querySelector('.card');
  if (!target) return;
  target.querySelector('.handover')?.remove();
  const cover = h('p', { class: `handover ${view.me.role}`, 'aria-hidden': 'true' }, h('span', { class: 'mark' }, initial(view.me.name)), `Now you are ${view.me.name}`);
  target.append(cover);
  target.querySelector('.fresh')?.classList.add('late'); // open the letters once the cover has lifted
  readyAt = performance.now() + HANDOVER;
  setTimeout(() => cover.remove(), HANDOVER + 300);
}

function openSolo(name) {
  closeRoom();
  leaveButton.hidden = false;
  bannerEl.hidden = false;
  solo = createSolo({ names: [name || 'Alex', /^sam$/i.test(name) ? 'Alex' : 'Sam'], onChange: soloChanged });
  soloChanged();
}

/* ---------- rooms ---------- */

function closeRoom() {
  unsubscribe?.();
  if (solo) solo.destroy();
  else session?.destroy();
  unsubscribe = null;
  solo = null;
  session = null;
  roomKey = null;
  picking = false;
  reading = false;
  spoken = {};
  opened = new Set();
  gameKind = null;
  wasOnline = false;
  clearTimeout(noticeTimer);
  noticeEl.dataset.next = '';
  noticeEl.textContent = '';
  bannerEl.hidden = true;
  if (leaveDialog.open) leaveDialog.close();
}

function openStart() {
  closeRoom();
  leaveButton.hidden = true;
  $('plates').hidden = true;
  stageEl.hidden = false;
  show('start', startScreen(), 'start');
}

function openRoom(key, role, name) {
  closeRoom();
  let saved = null;
  try { saved = loadSaved(key); } catch { /* storage is blocked, play without resume */ }
  roomKey = key;
  leaveButton.hidden = false;
  session = createSession({ key, role: saved?.role || role || 'guest', connect });
  if (name && !saved?.name) session.setName(name);
  unsubscribe = session.subscribe(render);
  render(session.view());
}

function leaveRoom() {
  // The room stays in history, so Back returns to it.
  if (roomKey) history.pushState(null, '', location.pathname);
  openStart();
}

function route() {
  const key = location.hash.slice(1);
  if (KEY.test(key)) {
    if (key !== roomKey) openRoom(key, null, '');
  } else if (roomKey || !current.key) {
    openStart();
  }
}

leaveButton.addEventListener('click', () => {
  setText($('leave-text'), solo
    ? 'The test game is not saved.'
    : 'Your place is kept on this device. Open the invite link again to come back.');
  leaveDialog.showModal();
});
$('leave-stay').addEventListener('click', () => leaveDialog.close());
$('leave-go').addEventListener('click', leaveRoom);
window.addEventListener('hashchange', route);
importRooms((key) => peekRoom(key, bookEntry));
navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear the book; it may say no
stageEl.append(rings(96, { kind: 'meet', words: ['me', 'you'] }));
route();
