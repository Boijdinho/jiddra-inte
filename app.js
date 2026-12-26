import { createRoomKey, connect } from './net.js';
import { createSession, loadSaved } from './game.js';
import { PACKS } from './questions.js';

const $ = (id) => document.getElementById(id);
const screenEl = $('screen');
const stageEl = $('stage');
const noticeEl = $('notice');
const liveEl = $('live');
const leaveButton = $('leave');
const leaveDialog = $('leave-dialog');

const KEY = /^[A-Za-z0-9_-]{22}$/;
const MAX_NAME = 24;
const MAX_TEXT = 200;
const MAX_QUESTION = 160;

let session = null;
let unsubscribe = null;
let roomKey = null;
let current = { key: null, patch: null }; // the screen on display
let picking = false; // host is choosing a pack for a rematch
let shownAt = 0;
let busy = false;
let noticeTimer = 0;
let spoken = {}; // what the live region last described
let wasOnline = false;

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
const colour = (role) => (role === 'host' ? 'coral' : 'cobalt');
const other = (role) => (role === 'host' ? 'guest' : 'host');
const peerName = (view) => view.peer?.name || 'the other player';
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const points = (n) => (n === 1 ? '1 point' : `${n} points`);

// One tap, one action. Also ignores a second tap that lands on a screen that just appeared.
function act(fn) {
  if (busy || performance.now() - shownAt < 350) return;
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

function questionText(question, subject, view) {
  if (!question) return '';
  if (typeof question === 'string') return question;
  if (subject === 'me') return question.you || question.q;
  return question.q.replaceAll('{name}', () => peerName(view));
}

function answerText(value, options) {
  if (typeof value === 'number') return options?.[value] ?? '';
  return value === null || value === undefined ? '' : String(value);
}

/* ---------- the two circles ---------- */

// Distance between two unit-diameter circles that share `share` of their area.
function distanceFor(share) {
  let near = 0;
  let far = 1;
  for (let i = 0; i < 30; i += 1) {
    const d = (near + far) / 2;
    const overlap = (2 / Math.PI) * (Math.acos(d) - d * Math.sqrt(1 - d * d));
    if (overlap > share) near = d; else far = d;
  }
  return near;
}

function paintDisc(role, { who = '', score = '', state = '', full = false, absent = false }) {
  const disc = $(`disc-${role}`);
  disc.classList.toggle('full', full);
  disc.classList.toggle('absent', absent);
  setText(disc.querySelector('.who'), who);
  setText(disc.querySelector('.score'), score);
  setText(disc.querySelector('.state'), state);
}

function paintStage(mode, discs, gain = '') {
  if (stageEl.dataset.mode !== mode) stageEl.dataset.mode = mode;
  paintDisc('host', discs.host);
  paintDisc('guest', discs.guest);
  setText($('gain'), gain);
  const decorative = mode === 'logo' || mode === 'result';
  if (decorative) stageEl.setAttribute('aria-hidden', 'true');
  else stageEl.removeAttribute('aria-hidden');
}

const paintLogo = () => paintStage('logo', { host: { who: 'Spot', full: true }, guest: { who: 'On', full: true } });

function playState(view, mine) {
  const { round, peer } = view;
  const locked = mine
    ? round.stage !== 'answer'
    : round.peerLocked || round.stage === 'judge' || round.stage === 'reveal';
  const isSubject = (round.subject === 'me') === mine;
  let state = '';
  if (round.stage === 'judge') state = isSubject ? 'Judging' : 'Guessed';
  else if (round.stage === 'reveal') state = '';
  else if (locked) state = 'Locked in';
  else if (!mine && !peer?.online) state = 'Away';
  else if (round.kind === 'own' && isSubject) state = 'Writing';
  else if (round.kind === 'own' && !round.question) state = 'Waiting';
  else state = isSubject ? 'Answering' : 'Guessing';
  return { full: locked, state };
}

function updateStage(view) {
  const mine = view.me.role;
  const theirs = other(mine);
  const { phase, round, peer } = view;

  if (phase === 'name') return paintLogo();
  if (phase === 'full') {
    return paintStage('near', { host: { who: 'Taken', full: true }, guest: { who: 'Taken', full: true } });
  }
  if (phase === 'result') {
    const share = Math.min(0.93, Math.max(0, view.result.percent / 100));
    stageEl.style.setProperty('--apart', String(distanceFor(share) / 2));
    return paintStage('result', { host: { full: true }, guest: { full: true } });
  }
  if (phase === 'waiting') {
    return paintStage('apart', {
      [mine]: { who: 'You', full: true },
      [theirs]: { who: peer?.name || 'Not here yet', absent: true },
    });
  }
  if (phase === 'lobby') {
    return paintStage('apart', {
      [mine]: { who: 'You', full: true },
      [theirs]: { who: peerName(view), full: true },
    });
  }
  const mode = { judge: 'near', reveal: round.match ? 'match' : 'miss' }[round.stage] || 'apart';
  return paintStage(mode, {
    [mine]: { who: 'You', score: String(view.me.score), ...playState(view, true) },
    [theirs]: { who: peerName(view), score: String(peer?.score ?? 0), ...playState(view, false) },
  }, round.stage === 'reveal' && round.match ? `+${round.points}` : '');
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
    nodes: [h('div', { class: 'start' },
      h('h1', { class: 'sr', tabindex: '-1' }, 'Spot On'),
      h('p', { class: 'lede' }, 'A game for two. One of you answers a question truthfully, the other guesses what they said.'),
      h('form', { onsubmit: create, novalidate: true },
        name.label, nameError,
        h('button', { type: 'submit', class: 'primary' }, 'Create a game')),
      h('form', { class: 'join', onsubmit: join, novalidate: true },
        h('div', { class: 'inline' },
          h('label', { class: 'field' }, h('span', {}, 'Got an invite link?'), link),
          h('button', { type: 'submit', class: 'secondary' }, 'Join')),
        linkError))],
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
    nodes: [h('div', { class: 'start' },
      h('div', { class: 'stack' },
        h('h2', { tabindex: '-1' }, guest ? 'You are invited to play' : 'Who is playing?'),
        h('p', { class: 'lede' }, 'One of you answers a question truthfully, the other guesses what they said. You take turns for 10 rounds.')),
      h('form', { onsubmit: submit, novalidate: true },
        name.label, error,
        h('button', { type: 'submit', class: 'primary' }, guest ? 'Join' : 'Continue')))],
  };
}

function waitingScreen(view) {
  if (view.me.role === 'guest') {
    return {
      nodes: [h('div', { class: 'stack' },
        h('h2', { tabindex: '-1' }, 'Looking for the other player'),
        h('p', { class: 'lede' }, 'Keep this page open. You get in as soon as they have the game open too.'))],
    };
  }
  const url = `${location.origin}${location.pathname}#${roomKey}`;
  const link = h('input', { type: 'text', class: 'link', readonly: true, onfocus: () => link.select() });
  link.value = url;
  const copy = h('button', { type: 'button', class: 'primary' }, 'Copy link');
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
  const share = typeof navigator.share === 'function' && h('button', {
    type: 'button',
    class: 'secondary',
    onclick: () => navigator.share({ title: 'Spot On', text: 'How well do you know me?', url }).catch(() => {}),
  }, 'Share');
  return {
    nodes: [h('div', { class: 'start' },
      h('div', { class: 'stack' },
        h('h2', { tabindex: '-1' }, 'Invite the other player'),
        h('p', { class: 'lede' }, 'Send them this link. They open it on their own phone or computer, and you each play on your own screen.')),
      h('label', { class: 'field' }, h('span', {}, 'Invite link'), link),
      h('div', { class: 'actions' }, copy, share),
      h('p', { class: 'soft small' }, 'Only send it to one person. The game has room for two.'))],
  };
}

function packPicker(title, intro, startLabel, onBack) {
  const list = h('fieldset', { class: 'choices' },
    h('legend', { class: 'sr' }, 'Question packs'),
    ...PACKS.map((pack, i) => {
      const input = h('input', { type: 'radio', name: 'pack', value: pack.id });
      input.checked = i === 0;
      return h('label', { class: 'choice' }, input,
        h('span', {}, h('b', {}, pack.name), h('i', {}, pack.blurb)));
    }));
  const start = button(startLabel, () => {
    const id = list.querySelector('input:checked')?.value;
    if (!id) return;
    picking = false;
    session.start(id);
    render(session.view());
  });
  return [
    h('div', { class: 'stack' }, h('h2', { tabindex: '-1' }, title), intro),
    list,
    h('div', { class: 'dock' }, h('div', { class: 'actions' },
      onBack && button('Back to result', onBack, 'secondary'), start)),
  ];
}

function lobbyScreen(view) {
  if (view.me.role === 'host') {
    const intro = h('p', { class: 'lede' });
    const patch = (v) => setText(intro, `${upper(peerName(v))} is here. You play 8 questions from the pack, then write one each.`);
    patch(view);
    return { nodes: packPicker('Pick a question pack', intro, 'Start game'), patch };
  }
  const title = h('h2', { tabindex: '-1' });
  const patch = (v) => setText(title, `${upper(peerName(v))} is choosing the questions`);
  patch(view);
  return {
    nodes: [h('div', { class: 'stack' }, title,
      h('p', { class: 'lede' }, 'You play 8 questions from a pack, then write one each. Rounds 5 and 6 count double.'))],
    patch,
  };
}

function roundHead(view) {
  const { round } = view;
  const subjectRole = round.subject === 'me' ? view.me.role : other(view.me.role);
  let task;
  if (round.stage === 'judge' || round.stage === 'reveal') {
    task = round.subject === 'me' ? 'This one was about you' : `This one was about ${peerName(view)}`;
  } else if (round.stage === 'locked') {
    task = round.subject === 'me' ? 'This one is about you' : `This one is about ${peerName(view)}`;
  } else if (round.subject === 'me') {
    task = 'This one is about you. Answer truthfully.';
  } else {
    task = `This one is about ${peerName(view)}. Guess their answer.`;
  }
  return [
    h('div', { class: 'meta' },
      h('span', {}, `Round ${round.index + 1} of ${round.total}`),
      round.points > 1 && h('span', { class: 'double' }, 'Double points')),
    h('p', { class: `task ${colour(subjectRole)}` }, task),
  ];
}

const questionHeading = (view) =>
  h('h2', { tabindex: '-1', id: 'question' }, questionText(view.round.question, view.round.subject, view));

function answerScreen(view) {
  const { round } = view;
  const mine = round.subject === 'me';

  if (round.kind === 'own' && mine) return writeOwnScreen(view);
  if (round.kind === 'own' && !round.question) {
    return {
      nodes: [...roundHead(view), h('div', { class: 'stack' },
        h('h2', { tabindex: '-1' }, `${upper(peerName(view))} is writing a question for you`),
        h('p', { class: 'lede' }, 'It is about them, and only they know the answer. You guess when it arrives.'))],
    };
  }

  const error = errorLine();
  let body;
  let read;
  if (round.kind === 'choice') {
    body = h('fieldset', { class: 'choices', 'aria-labelledby': 'question' },
      ...round.question.options.map((option, i) =>
        h('label', { class: 'choice' },
          h('input', { type: 'radio', name: 'answer', value: i }), h('span', {}, option))));
    read = () => {
      const picked = body.querySelector('input:checked');
      return picked ? Number(picked.value) : null;
    };
  } else {
    const input = h('input', { type: 'text', maxlength: MAX_TEXT, autocomplete: 'off', enterkeyhint: 'done', 'aria-describedby': 'question' });
    body = h('div', { class: 'choices' },
      h('label', { class: 'field' }, h('span', {}, mine ? 'Your answer' : `What would ${peerName(view)} say?`), input,
        h('small', {}, mine
          ? `You decide afterwards if ${peerName(view)} was close enough.`
          : `${upper(peerName(view))} decides if you were close enough.`)));
    read = () => clean(input.value, MAX_TEXT) || null;
  }
  const lock = h('button', { type: 'submit', class: 'primary' }, mine ? 'Lock in my answer' : 'Lock in my guess');
  const form = h('form', {
    novalidate: true,
    class: 'round',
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
  }, body, h('div', { class: 'dock' }, error, lock));
  form.addEventListener('input', () => { error.textContent = ''; });
  const patch = (v) => { lock.disabled = v.round.canLock === false; };
  patch(view);
  return { nodes: [...roundHead(view), questionHeading(view), form], patch };
}

function writeOwnScreen(view) {
  const question = h('textarea', { rows: 2, maxlength: MAX_QUESTION, enterkeyhint: 'next', placeholder: 'What did I want to be when I was seven?' });
  const answer = h('input', { type: 'text', maxlength: MAX_TEXT, autocomplete: 'off', enterkeyhint: 'done' });
  const error = errorLine();
  question.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      answer.focus();
    }
  });
  const send = h('button', { type: 'submit', class: 'primary' }, `Send question to ${peerName(view)}`);
  const form = h('form', {
    novalidate: true,
    class: 'round',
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
  h('div', { class: 'choices' },
    h('label', { class: 'field' }, h('span', {}, 'Your question'), question),
    h('label', { class: 'field' }, h('span', {}, 'The true answer'), answer,
      h('small', {}, `${upper(peerName(view))} sees the question now and the answer after guessing.`))),
  h('div', { class: 'dock' }, error, send));
  return { nodes: [...roundHead(view), h('h2', { tabindex: '-1' }, 'Write a question about yourself'), form] };
}

function lockedScreen(view) {
  const { round } = view;
  const mine = round.subject === 'me';
  const line = h('p', { class: 'lede' });
  const patch = (v) => {
    const name = upper(peerName(v));
    if (!v.peer?.online) setText(line, `${name} is away. Your answer is saved.`);
    else setText(line, mine ? `Waiting for ${peerName(v)} to guess.` : `Waiting for ${peerName(v)} to answer.`);
  };
  patch(view);
  return {
    nodes: [...roundHead(view), questionHeading(view),
      h('dl', { class: 'answers' },
        said(view.me.role, mine ? 'Your answer' : 'Your guess', answerText(round.myValue, round.question?.options))),
      h('div', { class: 'dock' }, line)],
    patch,
  };
}

const said = (role, label, text) =>
  h('div', { class: `said ${colour(role)}` }, h('dt', {}, label), h('dd', {}, text));

function bothAnswers(view) {
  const { round } = view;
  const options = round.question?.options;
  const mine = round.subject === 'me';
  const my = said(view.me.role, mine ? 'Your answer' : 'Your guess', answerText(round.myValue, options));
  const theirs = said(other(view.me.role), mine ? `${upper(peerName(view))} guessed` : `${upper(peerName(view))} answered`,
    answerText(round.peerValue, options));
  return h('dl', { class: 'answers' }, ...(mine ? [my, theirs] : [theirs, my]));
}

function judgeScreen(view) {
  const mine = view.round.subject === 'me';
  return {
    nodes: [...roundHead(view),
      h('h2', { tabindex: '-1' }, mine ? `Is ${peerName(view)} close enough?` : `${upper(peerName(view))} is judging your guess`),
      h('p', { class: 'asked' }, questionText(view.round.question, view.round.subject, view)),
      bothAnswers(view),
      mine && h('div', { class: 'dock' }, h('div', { class: 'actions' },
        button('Not quite', () => session.judge(false), 'secondary'),
        button('Count it', () => session.judge(true))))],
  };
}

function revealScreen(view) {
  const { round } = view;
  const mine = round.subject === 'me';
  const name = peerName(view);
  let outcome;
  if (round.match) outcome = mine ? `${upper(name)} knew that about you and gets ${points(round.points)}.` : `You get ${points(round.points)}.`;
  else outcome = mine ? `${upper(name)} guessed something else.` : `${upper(name)} had another answer.`;
  const last = round.index + 1 >= round.total;
  return {
    nodes: [...roundHead(view),
      h('h2', { class: 'verdict', tabindex: '-1' }, round.match ? 'Spot on' : 'Not this time'),
      h('p', { class: 'lede' }, outcome),
      h('p', { class: 'asked' }, questionText(round.question, round.subject, view)),
      bothAnswers(view),
      h('div', { class: 'dock' },
        h('p', { class: 'small' }, `You or ${name} can move on for both.`),
        button(last ? 'See the result' : 'Next round', () => session.next()))],
  };
}

function headline(percent) {
  if (percent >= 90) return 'You could answer for each other';
  if (percent >= 65) return 'You know each other well';
  if (percent >= 35) return 'You know a lot, with a few surprises';
  return 'You have plenty left to find out';
}

function recapRow(item, view) {
  const mine = item.subject === 'me';
  const name = upper(peerName(view));
  const options = item.question?.options || item.options;
  return h('li', {},
    h('span', { class: item.match ? 'mark hit' : 'mark' }, h('i', { 'aria-hidden': 'true' }),
      h('span', { class: 'sr' }, item.match ? 'Match' : 'Miss')),
    h('div', {},
      h('h4', {}, questionText(item.question, item.subject, view)),
      h('p', {}, `${mine ? 'You' : name} answered: ${answerText(item.truth, options)}`),
      h('p', {}, `${mine ? name : 'You'} guessed: ${answerText(item.guess, options)}`),
      h('p', { class: 'soft' }, item.match ? points(item.points) : 'No points')));
}

function resultScreen(view) {
  const { result, me } = view;
  const host = me.role === 'host';
  if (host && picking) {
    return {
      nodes: packPicker('Pick a pack for the rematch', h('p', { class: 'lede' }, 'Both scores start again from zero.'), 'Start rematch',
        () => { picking = false; render(session.view()); }),
    };
  }
  const name = peerName(view);
  return {
    nodes: [
      h('div', { class: 'stack' },
        h('p', { class: 'percent' }, `${result.percent}%`),
        h('h2', { tabindex: '-1' }, headline(result.percent)),
        result.packName && h('p', { class: 'soft' }, `Question pack: ${result.packName}`)),
      h('ul', { class: 'tally' },
        h('li', { class: colour(me.role) }, h('span', {}, `You about ${name}`), h('b', {}, `${result.me} of ${result.max}`)),
        h('li', { class: colour(other(me.role)) }, h('span', {}, `${upper(name)} about you`), h('b', {}, `${result.peer} of ${result.max}`))),
      h('div', { class: 'dock still' }, host
        ? button('Play a rematch', () => { picking = true; render(session.view()); })
        : h('p', {}, `${upper(name)} can start a rematch.`)),
      h('h3', {}, 'Round by round'),
      h('ol', { class: 'recap' }, ...result.rounds.map((item) => recapRow(item, view))),
    ],
  };
}

function fullScreen() {
  return {
    nodes: [h('div', { class: 'stack' },
      h('h2', { tabindex: '-1' }, 'This game already has two players'),
      h('p', { class: 'lede' }, 'Ask for a new link, or start a game of your own.'),
      button('Go to start', leaveRoom))],
  };
}

const playScreens = { answer: answerScreen, locked: lockedScreen, judge: judgeScreen, reveal: revealScreen };
const phaseScreens = { name: nameScreen, waiting: waitingScreen, lobby: lobbyScreen, result: resultScreen, full: fullScreen };

/* ---------- rendering ---------- */

// Heartbeats bring a new view every few seconds. Only a changed key replaces the screen.
function screenKey(view) {
  if (view.phase === 'play') {
    const { round } = view;
    return ['play', round.index, round.stage, round.kind, round.subject, Boolean(round.question), round.match].join('|');
  }
  return [view.phase, view.phase === 'result' && picking].join('|');
}

function show(key, screen) {
  const first = current.key === null;
  current = { key, patch: screen.patch || null };
  shownAt = first ? -Infinity : performance.now();
  screenEl.replaceChildren(...screen.nodes.filter(Boolean));
  if (first) return;
  window.scrollTo(0, 0);
  screenEl.querySelector('[tabindex="-1"]')?.focus({ preventScroll: true });
}

function render(view) {
  if (!session) return;
  if (view.phase !== 'result') picking = false;
  updateStage(view);
  updateNotice(view);
  const key = screenKey(view);
  if (key !== current.key) {
    const build = view.phase === 'play' ? playScreens[view.round.stage] : phaseScreens[view.phase];
    if (build) show(key, build(view));
  } else if (current.patch) {
    current.patch(view);
  }
  announce(view);
}

function announce(view) {
  const { round, phase } = view;
  const now = {
    where: `${phase}|${round?.index}`,
    peerLocked: phase === 'play' && round.peerLocked,
    stage: phase === 'play' ? round.stage : '',
  };
  const same = now.where === spoken.where;
  if (phase === 'play' && now.stage === 'reveal' && !(same && spoken.stage === 'reveal')) {
    say(round.match ? `Spot on. ${points(round.points)}.` : 'Not this time. No points.');
  } else if (same && now.peerLocked && !spoken.peerLocked && now.stage === 'answer') {
    say(`${upper(peerName(view))} has locked in.`);
  } else if (same && now.stage === 'locked' && spoken.stage === 'answer') {
    say('You have locked in.');
  } else if (phase === 'lobby' && spoken.where && !same) {
    say(`${upper(peerName(view))} is here.`);
  } else if (phase === 'result' && !same) {
    say(`Result: ${view.result.percent} percent.`);
  }
  spoken = now;
}

function updateNotice(view) {
  let text = '';
  if (view.status === 'online') wasOnline = true;
  if (view.status !== 'online') text = wasOnline ? 'Reconnecting. Your game is saved.' : 'Connecting';
  else if (view.peer && !view.peer.online && ['lobby', 'play', 'result'].includes(view.phase)) {
    text = `${upper(peerName(view))} is away. The game waits for them.`;
  }
  if (view.phase === 'full') text = '';
  if (text === noticeEl.dataset.next) return;
  noticeEl.dataset.next = text;
  clearTimeout(noticeTimer);
  // Short dropouts are not worth mentioning.
  if (text) noticeTimer = setTimeout(() => setText(noticeEl, text), 1200);
  else setText(noticeEl, '');
}

/* ---------- rooms ---------- */

function closeRoom() {
  unsubscribe?.();
  session?.destroy();
  unsubscribe = null;
  session = null;
  roomKey = null;
  picking = false;
  spoken = {};
  wasOnline = false;
  clearTimeout(noticeTimer);
  noticeEl.dataset.next = '';
  noticeEl.textContent = '';
  if (leaveDialog.open) leaveDialog.close();
}

function openStart() {
  closeRoom();
  document.body.dataset.role = 'host';
  leaveButton.hidden = true;
  $('wordmark').hidden = true;
  paintLogo();
  show('start', startScreen());
}

function openRoom(key, role, name) {
  closeRoom();
  let saved = null;
  try { saved = loadSaved(key); } catch { /* storage is blocked, play without resume */ }
  const myRole = saved?.role || role || 'guest';
  roomKey = key;
  document.body.dataset.role = myRole;
  leaveButton.hidden = false;
  $('wordmark').hidden = false;
  session = createSession({ key, role: myRole, connect });
  if (name && !saved?.name) session.setName(name);
  unsubscribe = session.subscribe(render);
  render(session.view());
}

function leaveRoom() {
  // The room stays in history, so Back returns to it.
  history.pushState(null, '', location.pathname);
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

leaveButton.addEventListener('click', () => leaveDialog.showModal());
$('leave-stay').addEventListener('click', () => leaveDialog.close());
$('leave-go').addEventListener('click', leaveRoom);
window.addEventListener('hashchange', route);
route();
