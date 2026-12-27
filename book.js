// Our book: every answer that has been opened, kept on this device after the game is gone.
// A game is { id, at, kind, pack, names: [me, peer], rounds: [{ q, lines: [{ role, who, text }], tag, hit }] }, with finished texts.
const KEY = 'jiddrainte:book';
const browserStorage = () => { try { return globalThis.localStorage; } catch { return null; } };

const isText = (x) => typeof x === 'string';
const isGame = (g) => isText(g?.id) && isText(g.kind) && isText(g.pack) && Array.isArray(g.names) && g.names.every(isText)
  && Array.isArray(g.rounds) && g.rounds.every((r) => isText(r?.q) && Array.isArray(r.lines) && r.lines.every((l) => isText(l?.who) && isText(l.text)));

function load(storage) {
  let raw = null;
  try { raw = JSON.parse(storage.getItem(KEY)); } catch { /* blocked or broken: an empty book */ }
  const list = (x, ok) => (Array.isArray(x) ? x.filter(ok) : []);
  return { games: list(raw?.games, isGame), removed: list(raw?.removed, isText), imported: raw?.imported === true };
}

function store(storage, book) {
  try { storage.setItem(KEY, JSON.stringify(book)); return true; } catch { return false; }
}

/** Newest first. Games from before the book existed have no date and come last. */
export const readBook = (storage = browserStorage()) => load(storage).games.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

/** Adds a game or updates it as more answers open. A removed game stays removed. Returns false if the device could not save it. */
export function keepGame(game, at = Date.now(), storage = browserStorage()) {
  const book = load(storage);
  if (!game?.rounds.length || book.removed.includes(game.id)) return true;
  const i = book.games.findIndex((g) => g.id === game.id);
  const next = { ...game, at: i < 0 ? at : book.games[i].at };
  if (i < 0) book.games.push(next);
  else if (JSON.stringify({ ...book.games[i], at: 0 }) === JSON.stringify({ ...next, at: 0 })) return true;
  else book.games[i] = next;
  return store(storage, book);
}

export function removeGame(id, storage = browserStorage()) {
  const book = load(storage);
  return store(storage, { ...book, games: book.games.filter((g) => g.id !== id), removed: [...book.removed, id] });
}

/** Once: the last game of every room this device still remembers. `toGame` turns a room key into a game, or null. */
export function importRooms(toGame, storage = browserStorage()) {
  try {
    if (load(storage).imported) return;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
    for (const key of keys) {
      const room = key.match(/^jiddrainte:([A-Za-z0-9_-]{22})$/)?.[1];
      try { if (room) keepGame(toGame(room), null, storage); } catch { /* one odd room must not stop the others */ }
    }
    store(storage, { ...load(storage), imported: true });
  } catch { /* blocked storage: nothing to import */ }
}

const dateOf = (at) => (at ? new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'Earlier');
export const titleOf = (game) => `${dateOf(game.at)}, ${game.names.join(' and ')}`;

export const bookText = (games) => ['Jiddra inte: our book', ...games.map((game) => [
  `${titleOf(game)}\n${game.pack}`,
  ...game.rounds.map((r) => [r.q, ...r.lines.map((l) => `  ${l.who}: ${l.text}`), r.tag && `  (${r.tag})`].filter(Boolean).join('\n')),
].join('\n\n'))].join('\n\n----------\n\n') + '\n';
