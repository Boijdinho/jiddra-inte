# Jiddra inte

A question game for two, each on their own phone or computer. No accounts, no server, no build step.

- **Guess me**: one answers about themself, the other guesses. 8 rounds, points for every match. Topics in `questions.js`.
- **Spill it**: both answer the same open question, then open the answers one at a time. No points. Topics in `talks.js`.
- **Secret yes**: both answer yes, maybe or no to 12 things in secret. Only what nobody said no to is shown. Packs in `matches.js`.
- **Our book**: every opened answer is saved on each player's own device (`book.js`). Solo games are not saved.
- **Try it solo**: play both parts on one screen.

## Run it here
    python3 -m http.server 8791 --bind 127.0.0.1
Then open http://127.0.0.1:8791. Invite links made this way only work on this computer.

## Change the questions
In `questions.js`, `q` is what the guesser sees ({name} is the other player) and `you` is what the person it is about sees ({other} is the guesser). Most answers are written; add `options` to make a question multiple choice. A game uses at most one of those. In `talks.js` both players see the same `q`, and {other} is the other player. New topics need an icon with the same id in `icons.svg`.

## Test
    npm test                # rules and sync
    node tests/live.js      # over the real relays

## How players connect
The devices exchange AES-GCM encrypted messages through two free public MQTT relays (EMQX and HiveMQ). The key is the part of the invite link after `#`, which browsers do not send to any server. The relays can see IP addresses and timing, not names or answers. They come with no uptime guarantee.

`CONTRACT.md` describes the rules and the sync model.
