# Spot On

A two-player "how well do you know each other" game. Each player uses their own phone or computer. No accounts, no server, no build step.

## Run it here
    python3 -m http.server 8791 --bind 127.0.0.1
Then open http://127.0.0.1:8791. An invite link made this way only works on this computer; host the folder on any static HTTPS site (for example GitHub Pages) to play with someone else.

## Change the questions
Edit `questions.js`. `q` is what the guesser sees (`{name}` becomes the other player's name), `you` is what the person it is about sees. Leave out `options` for a typed answer. Each pack needs at least 8 questions.

## Test
    npm test                # rules and sync
    node tests/live.js      # over the real relays

## How players connect
The devices exchange AES-GCM encrypted messages through two free public MQTT relays (EMQX and HiveMQ), listed in `net.js` and in the Content-Security-Policy in `index.html`. The key is the part of the invite link after `#`, which browsers do not send to any server. The relays can see IP addresses and timing, not names or answers. They come with no uptime guarantee.

`CONTRACT.md` describes the rules and the sync model.
