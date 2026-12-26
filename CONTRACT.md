# Spot On: contract between modules

Two-player "how well do you know me" quiz. Each player is on their own device. Static site, no build step, no server, no accounts.
Plain ES modules, relative URLs only (it will be hosted under a sub-path). All content is original: do not copy questions, wording, art or design from any existing quiz product.

    index.html, style.css, app.js   UI (agent UI)
    net.js, game.js, tests/         sync + rules (agent CORE)
    questions.js                    content (agent CONTENT)
    vendor/mqtt.min.js              UMD, global `mqtt` (load with a classic <script> before app.js)
    vendor/bricolage.woff2          variable font, weight 200-800, latin

## Rules
- A game is 10 rounds: 8 from a pack, then 2 "write your own". The subject alternates each round, starting with the host (round 0,2,4.. host; 1,3,5.. guest).
- The SUBJECT answers truthfully about themself; the GUESSER predicts it. Both lock privately; both answers open at the same time.
- choice: 4 options, match when the index is equal. text: free text, the SUBJECT judges the guess (Count it / Not quite).
- own (rounds 8, 9): the subject writes a question about themself AND the true answer; then the guesser sees the question and types a guess; the subject judges.
- Round 4 and 5 are worth 2 points, others 1. Points go to the guesser. Max per player 6 (rounds: 4 single + 1 double).
- After the verdict either player can press Next and it advances both. After round 9 comes the result screen.
- Only the host picks a pack and starts, or starts a rematch.

## questions.js
    export const PACKS = [{ id, name, blurb, questions: [{ id, q, options?: [4 strings] }] }]
No `options` means a text question. `q` is written about the subject with the token {name}, e.g. "What does {name} order at a bakery?". Must read well both as "{name}" = a name; the UI shows the subject the same sentence in second person using a `you` field: { id, q, you, options }. So every question has `q` AND `you` ("What do you order at a bakery?").
Question ids are unique across all packs (e.g. "food-03").

## Sync model (net.js + game.js)
No authoritative server. Each player owns ONE document, and broadcasts it whole on every change plus every 4 s. Shared state is derived purely from (myDoc, peerDoc), so refreshes, duplicates and reordering are harmless.

    Doc = { v:1, id, role:'host'|'guest', n /* increasing revision */, name,
            partner /* host only: id of the accepted guest, or null */,
            game /* host only: { no, packId, qs:[8 question ids] } or null */,
            g /* game number the fields below belong to */,
            locks:{[r]:true}, vals:{[r]:value}, own:{[r]:questionText}, verdicts:{[r]:bool}, next /* furthest round index this player advanced to, 0..10 */ }

- PRIVACY OF ANSWERS: a player's value for round r is put in the broadcast `vals` only once BOTH have locked r. Until then only `locks[r]` goes out. The unsent value is kept locally.
- own[r] (question text) goes out with the subject's lock. In own rounds the guesser cannot lock before it has arrived.
- Current round = max(my.next, peer.next). When host.game.no changes, both reset their per-game fields.
- vals of all past rounds stay in the doc so a lagging player can catch up.

### net.js
    createRoomKey() -> string            // 16 random bytes, base64url
    connect({ key, onDoc(doc), onStatus('connecting'|'online'|'offline') }) -> { send(doc), close() }   // async ok
Connects at once to wss://broker.emqx.io:8084/mqtt and wss://broker.hivemq.com:8884/mqtt (global `mqtt`), online if at least one is up, auto reconnect. Topic = "spoton/" + SHA-256-derived hash of the key. Payload AES-GCM encrypted with a key derived (HKDF) from the room key, fresh random IV each message, topic as additional data. The brokers must never see the key or plaintext. Undecryptable, oversized (>64 KB) or malformed messages are dropped silently. QoS 0, no retain.

### game.js
    createSession({ key, role, connect /* injectable for tests */, storage /* default localStorage */, now, setInterval.. as needed }) -> session
    session.subscribe(fn)  // called with view on every change; returns unsubscribe
    session.view()         // see below
    session.setName(name); session.start(packId) /* host, also rematch */; session.lock(value, ownQuestion?); session.judge(bool); session.next(); session.destroy()
    loadSaved(key) -> {role,name}|null
Persists the doc and unsent values under "spoton:<key>" so refresh or reopening the link resumes the same player and role. Remembers used question ids per device ("spoton:used") and prefers unseen ones when picking. Peer docs are untrusted: validate and clamp every field (name 24 chars, text 200, question 160), ignore stale n.
A guest whose id is not host.partner (someone else took the seat) gets phase 'full'. The host accepts the first guest that has a non-empty name.
On visibilitychange to visible and on reconnect, resend at once; when a peer comes back or is new, reply at once (no reply storms).

    view = {
      phase: 'name' | 'waiting' /* no peer yet, or guest waiting for acceptance */ | 'lobby' /* both named; host picks pack */ | 'play' | 'result' | 'full',
      status, me:{name,role,score}, peer:{name,online,score}|null,       // online = heard within 12 s
      round:{ index, total:10, points, kind:'choice'|'text'|'own', subject:'me'|'peer',
              question:{q,you,options?}|null,      // own: q = you = the written text, null until it arrives
              stage:'answer' | 'locked' /* I locked, peer has not */ | 'judge' /* both open, text/own, no verdict */ | 'reveal',
              peerLocked, canLock, myValue, peerValue /* null until both open */, match /* bool|null */ },
      result:{ me, peer, max:6, percent /* (me+peer)/12 rounded */, packName, rounds:[{question text, subject, truth, guess, match, points}] } | null
    }
Role comes from the caller: the page creator is host; anyone opening a link with #<key> is guest unless loadSaved says otherwise.
