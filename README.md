# PokéGuessr

Name the Pokémon from its silhouette, or from a pie chart of its colours.
Pick a difficulty, how many Pokémon and which types, play alone or with
others on the same network, watch the whole game back as an instant replay,
and share it as a link. Every game has a seed that can be copied and played
again, and games on a seed the server picked can go on a leaderboard.

Live at <https://pokeguessr.uwuapps.org>. A PWA: once opened, it plays
offline, every Pokémon's artwork included.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `pokeguess_*` tables | The shared uwuapps Supabase project |
| Games with others | Browser to browser over WebRTC. PeerJS's public broker introduces the devices. If a guest's direct link fails, it retries through Cloudflare's TURN relay with credentials from `/api/turn` (encrypted end to end) |

There is nothing on the VPS.

## Layout

```text
README.md
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks, tests, and the data vendoring script
docs/            the specs this is built to
main-site/       the site Vercel deploys, including api/
```

The `uwuapps-*.md`, `update-bar-spec.md`, `edge-tray-spec.md`,
`STUN-p2p-spec.md` and `CFTURN-p2p-spec.md` files in `docs/` are the specs
this is built to.
`main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project. Each is safe to run again. **Never
   edit one that has been run**; a change is a new numbered file.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`.
3. For the relay fallback, set `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`
   (see `main-site/.env.example`), and add a Firewall rule: Request Path
   equals `/api/turn`, Rate Limit by IP, 30 requests per 60 seconds, Deny
   (429). Without the variables pairing stays STUN only. Emergency stop and
   costs: `docs/CFTURN-p2p-spec.md`.
4. Add the domain `pokeguessr.uwuapps.org` to the Vercel project.
5. Deploy.

Without the variables the site still works in full; the API answers
`not_configured`, every game says it is not scored, and Share replay gives
the long link.

## Online matches

"Find a match" (beside Host and Join) pairs a player with strangers who are
searching too, then plays over the usual peer to peer pairing (STUN, then the
Cloudflare TURN relay).

- The player picks a match size, 2 to 8 (Head to head is always 2). Only
  players who picked the same size are matched. A search polls
  `POST /api/match` about every two seconds; one queue is shared by every
  uwugames app (`migrations/002_uwugames_matchmaking.sql`, already applied,
  safe to run again).
- Skill first, then anyone: a browser's skill is the percentile of its best
  leaderboard score among every name's best, worked out on the server from
  the games that browser started (`migrations/003_pokeguess_match_skill.sql`,
  `api/_lib/skill.js`). No ranked games means unrated, treated as 0.5. The
  window starts at plus or minus 0.1 and widens until, after 30 seconds,
  anyone matches. If the function in 003 is not applied, searches still work
  unrated.
- The longest waiting player hosts, under the code and with the options they
  searched with; the others join that code. The host starts the game once
  everyone is in, or after 30 seconds with at least two. Games are ranked
  the same way as any hosted game.
- A reload does not lose the match for 15 minutes: the tab remembers it
  (`sessionStorage`, `js/resume.js`) and reopens it as an ordinary party. The
  host hosts the same code again with the same options and starts it by hand;
  a guest rejoins that code, retrying while the host comes back. It never
  starts a new search, and leaving or being removed forgets it.
- Add a Vercel Firewall rule by hand: path `/api/match`, keyed by IP, 120
  requests per 60 seconds, action Deny.

## Live chat

Every game with others (a hosted game, a joined game, an online match) has a
chat button, in the lobby and during play.

- Peer to peer only: text travels over the game's own connection, relayed by
  the host, and is never sent to or stored on a server. It is gone when the
  game ends.
- Free text up to 140 characters, cleaned by the host with the GFTV word
  filter (`js/chat-core.js`, the same lists as links.gftv.asia; bad words are
  masked with asterisks and links become "[link]"), plus one-tap quick
  reactions. A guest's text is cleaned again by the host, so a modified client
  cannot skip the filter for anybody else.
- Kicks also use a hidden random per-browser id, so a reload doesn't get round them. The id isn't the leaderboard key and never leaves the game connection.
- The host allows 3 messages per 5 seconds per player and answers a faster
  sender with "Slow down a little."
- Mute a player (this device only), turn chat off (Settings, or the link in
  the panel; the host still relays for the others), and the host can remove a
  player, who is then refused for the rest of that game.
- Messages are drawn as text, never markup. The message types are `chat`,
  `chatSlow` and `kicked`; builds that do not know them ignore them, so the
  protocol version is unchanged.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads, every artwork, works offline
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/test-quiz.mjs         # data, seeds, games, typed answers, logs, scoring
node scripts/test-verify.mjs       # the API's check on a finished game, without a database
node scripts/test-match.mjs        # /api/match's input checks, with a stub database
```

**If you change `js/pokemon.js`, `js/rules.js`, `js/seed.js`, `js/quiz.js`,
`js/log.js` or `js/score.js`,** seeds and replay links from before the change
may play a different game, and games played on the old build stop verifying:
the API rebuilds every game with the code it has now. Deploy such changes
when a few failed submissions from open tabs are acceptable.

## The data

`scripts/vendor-pokemon.mjs` builds everything the game knows from PokeAPI,
once, by hand, never on deploy:

- `main-site/js/pokemon.js`: every species and the forms that look like
  themselves, with the facts the hints use
- `main-site/art/<id>.webp`: each one's official artwork at 320 px, about
  20 MB in all, plus `art/list.json` for the service worker
- `main-site/js/colors.js`: each artwork's colours and their shares, for
  Expert's pie charts

```text
npm install --no-save --no-package-lock sharp
node scripts/vendor-pokemon.mjs
```

Read its header first: the order of the list is part of every seed, and which
forms are left out (totems, costumes, colour-only and gender variants) is set
there. Bump `VERSION` in `main-site/sw.js` afterwards, and `ART_VERSION` too
if any artwork changed.

The original game asked PokeAPI for every species, one request each, every
time it opened, which is why it took so long to load and why one throttled
request broke it.
