# Jiddra inte: contract between modules (v2, replaces Spot On)

Two-player game "how well do you know me" for a couple or close friends, each on their own device, plus a solo test mode on one screen. Static site, ES modules, no build, relative URLs only. The name stays "Jiddra inte"; ALL OTHER UI and content is in natural, warm, everyday English. All questions, names, art and design are original: never copy from another product.

## Rules
- 8 rounds: 6 from the pack, then 2 "write your own". Subject alternates, host first (even rounds host, odd rounds guest).
- ONE PERSON WRITES AT A TIME. First the SUBJECT answers about themself and locks. Only then can the GUESSER lock a guess. Then both answers open together.
- text: free text, the SUBJECT judges the guess. choice: 2-4 options, automatic match.
- own (rounds 6, 7): the subject writes a question about themself and the true answer; the guesser then guesses; the subject judges.
- Rounds 2 and 3 are worth 2 points, others 1. Points go to the guesser. Max per player 5, total 10.
- Either player's Next advances both. Only the host picks pack / starts / rematches.

## questions.js
    export const PACKS = [{ id, name, blurb, icon /* = id */, adult?: true, questions: [{ id, q, you, options? }] }]
- `q` is read by the guesser: {name} = the subject; the guesser is "you" ("What does {name} like most about you?").
- `you` is read by the subject: the subject is "you"; {other} = the guesser ("What do you like most about {other}?").
- In options, {name} and {other} are those same two people; the UI shows "Me" for whichever is the viewer and the name for the other.
- Genitive is written "{name}'s" / "{other}'s"; the UI just replaces the token.
- The special pack id "blandat" is NOT in PACKS: exported as MIXED = { id:'blandat', name, blurb, icon:'blandat' }. It draws from all packs without `adult`.
- Per pack game: 5 text + 1 choice, each player being subject of 3; the choice is about either player; unseen first; fall back gracefully.

## Sync (net.js, game.js)
As before: each player broadcasts one document; state is derived from (mine, peer's). A subject's value for round r still enters the broadcast only once BOTH have locked r. Protocol version v:2, topic prefix "jiddrainte/", storage prefix "jiddrainte:", so old rooms never mix with new ones. A guesser's lock that arrives without the subject's lock is ignored.

view is as in v1 (phase, status, me, peer, round, result) with:
    round.total = 8
    round.stage: 'wait'   /* I am the guesser and the subject has not locked. question is shown for pack rounds, null for own rounds */
               | 'answer' /* my turn */ | 'locked' /* I locked, waiting for the guess */ | 'judge' | 'reveal'
    round.question.options has 2-4 strings, tokens unreplaced; result.rounds[].question/truth/guess: keep q, you, options and raw values so the UI can replace tokens:
        { kind, subject:'me'|'peer', question:{q,you,options?}, truth, guess /* index or text */, match, points }
    result.max = 5, percent = (me+peer)/10

### Solo test mode, in game.js
    createSolo({ names:[string,string], onChange }) -> { host, guest /* ordinary sessions on an in-memory transport, nothing sent anywhere, nothing saved except used question ids */, active() /* the session whose turn it is */, destroy() }
active(): lobby and result: host. Play: the one with stage 'answer'; in 'judge' the subject; in 'reveal' stay with whoever was active just before. Both sessions are named and in the lobby right after creation.

# Addition: second game mode "talk" (open questions)
Two modes. 'guess' is everything above. 'talk' has no guessing, no judging and no points: both answer the same question, then open the answers one at a time and talk about them.

## Rules (talk)
- 8 rounds, all from the pack, all free text. No own-question rounds.
- Both write at the same time, in private. Each locks.
- When both have locked, the players choose together whose answer opens first: EITHER may open their own at any time. It shows on both screens and they talk, then the other opens. After both are open, either presses Next for both.
- Either player may skip at any time until BOTH answers are open (also after locking, and after the other has opened). It moves both on and counts as skipped. An answer that was not opened by then is never sent; one already opened stays visible in the recap (mine/theirs, otherwise null).
- PRIVACY: an answer goes into the broadcast only when its owner opens it (never at lock).

## talks.js (content)
    export const TALKS = [{ id, name, blurb, icon /* = id */, adult?: true, questions: [{ id, q }] }]
    export const TALK_MIX = { id:'talkmix', name, blurb, icon:'talkmix', adult:true }   // draws from all TALKS
One text `q` shown to both; {other} = the other player's name, "you" = the reader: "What was the first thing you thought when you saw {other}?"
Pack ids: firstmet, simplehard, awkward, wowshit, hottakes, weird, spicy (adult), afterhours (adult).

## game.js
- game gains mode:'guess'|'talk' (qs has 8 ids in talk, 6 in guess). session.start(packId) infers the mode from the pack id; ids are unique across PACKS and TALKS.
- Doc gains opened:{[r]:true} and skip:{[r]:true}. New: session.open(), session.skip().
- view.mode: 'guess'|'talk'|null. In talk, round = { index, total:8, kind:'talk', question:{q},
      stage:'answer' | 'locked' /* peer still writing */ | 'open' /* both locked; myOpen, peerOpen, canOpen tell the rest */,
      peerLocked, canLock, canSkip, myOpen, peerOpen, canOpen, canNext, myValue, peerValue /* null until peerOpen */ }
- me.score/peer.score are 0 in talk. result in talk = { mode:'talk', packName, rounds:[{ question:{q}, mine, theirs, skipped }] } (in guess, result.mode = 'guess').
- createSolo active() in talk: host answers, then guest, then whoever has canOpen, otherwise stay.

# Addition: third game mode "match" (Secret yes) and the book
- 12 wishes from the pack (`matches.js`, ids unique across all packs; `MATCH_MIX` draws from packs without `adult`). Same `q` for both, {other} = the other player. Everyone goes at their own pace: pick(0 no | 1 maybe | 2 yes), undo(), then finish(), which is final.
- Doc gains done:bool and picks:null|number[12]. PRIVACY: picks enter the broadcast only when both docs are done. From then on the other DEVICE holds all picks; the UI only shows wishes without a no, and never who said maybe.
- round = { kind:'match', index, total:12, question, stage:'answer'|'review'|'locked', peerLocked, canUndo }. result = { mode:'match', packName, total, rounds:[{ question, both /* two yeses, else a maybe is involved */ }] }.
- session.story() = { id, mode, packName, rounds } with only what both can see so far. app.js turns it into finished text and book.js keeps it in localStorage `jiddrainte:book`. Sealed or skipped unopened answers are not in it.
