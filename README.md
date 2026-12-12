# Taco Music

An installable web player (PWA) for the Taco Music live stream.

- **Stream:** `https://icecast.tacogroup.uk/stream` (128 kbps), and `/stream-low` (64 kbps) for the data saver
- **Now playing feed:** `https://icecast.tacogroup.uk/nowplaying/nowplaying.json`

- **Lyrics:** shown in the Lyrics tab and in a full-screen view (opened from the line shown under
  the song title on phones, or the expand button on the tab), with the cover blurred behind them.
  The line being sung sits a third of the way down and the others fade with distance; backing
  vocals in brackets are set smaller; instrumental breaks and intros of 5 s or more show three dots
  that fill in until singing resumes. Lyrics come from [SyncLRC](https://synclrc.dev)
  (`SYNCLRC_API`): word-by-word (karaoke) timings where it has them, with background vocals as their
  own smaller lines, otherwise line-by-line timings or just the words. Timings are only used for a
  recording within `SYNC_TOLERANCE` seconds of the length the feed gives for the playing file; for
  another version, the words show without following along.
- **Only what's sung:** some lyrics include who sings next ("Bruno Mars/B.o.B:") or credits
  ("Written by: ..."), timed like sung lines, which made the words light up late at each new verse.
  The app leaves those out (a short line ending in a colon with every word capitalised, or a credit).
- **Fitted to the station's files:** SyncLRC keeps one version of each song's lyrics, timed for
  whichever recording it met first, and different copies of a song can be timed a second or more
  apart. So the app also asks SyncLRC for every version it knows, with each one's length, and uses
  the line timings of the version made for a recording as long as the station's file (where several
  copies are that long, the timing most of them agree on, so one badly timed copy can't win). Word
  timings are checked against that version, by the first words of each of its lines (word-by-word
  lyrics are often split into lines differently), and moved to match it if they're out by
  `SHIFT_MIN` seconds or more. Lyrics are only remembered on the device once they've been fitted.
- **Held words glow:** as on Apple Music, a word sung for a second or more (`LONG_WORD`) lights up
  letter by letter, each letter lifting a little, with a soft glow in the cover's colour that builds
  while it's held and fades over `GLOW_FADE` seconds after. Not for listeners who ask for reduced
  motion.
- **Staying within SyncLRC's limit:** SyncLRC allows each listener 30 requests a minute, so the app
  keeps under `SYNCLRC_LIMIT` (25), queueing anything over it until there's room. A song takes at
  most four requests: its lyrics and its versions, once more without notes like "(Remastered 2011)"
  if the title found nothing, and once more after `KARAOKE_RETRY_MS` if the word timings weren't
  ready (asking can set SyncLRC fetching them). The admin page's upload check takes one. What it finds is remembered on the device for a week (songs it
  has nothing for, for 6 hours), so a song that comes round again isn't asked about. If SyncLRC
  answers "too many requests", the app leaves it alone for `SYNCLRC_PAUSE_MS`.

- **Song requests:** the Request tab searches `https://icecast.tacogroup.uk/nowplaying/library.json`
  and sends requests to `https://icecast.tacogroup.uk/requests`, which queues them in the AutoDJ.
  Upcoming requests come back in the feed's `requests` list. The server enforces the rules
  (a wait between requests per listener, no duplicates, nothing played in the last 30 minutes,
  and a maximum queue length).

- **Likes:** the heart beside the song title likes the playing song (`/requests/like`). Each
  device sends an anonymous random id so its like counts once; counts arrive live with the
  timing updates. The **Top** tab shows the most liked, played and requested songs
  (`/requests/charts`).
- **Your request is playing:** the app remembers which songs this listener requested and shows a
  message when one starts, and a notification if the app is in the background and the listener
  allowed it.
- **Sleep timer:** 15, 30 or 60 minutes; then it fades out over 8 seconds and stops.
- **Share:** the share sheet (or a copied link) with the playing song and the station's address.
- **Data saver:** automatic (the 64 kbps stream on mobile data or with the browser's data saver
  on), always on, or off. Changing it while playing switches streams straight away. If the server
  doesn't have the small stream, the normal one is used.
- **Layout:** laid out like an app, with five views: Playing, Lyrics, Request, Top and Recent. On
  phones they're in a tab bar along the bottom; on wide screens, in a sidebar with the brand at the
  top and the live status, listener count and ⋯ menu at its foot. The sidebar collapses to a rail of
  icons (the button beside the brand), remembered on the device. Playing is the big
  player (the cover above the song on phones, beside it on wide screens). On the other views the
  player shrinks to a bar (above the tab bar on phones, along the bottom on wide screens), and tapping
  it opens Playing again. Only the view in the middle scrolls, and the app opens on Playing.
- **Moving background:** the cover, blurred, painted several times over and slowly turning, as in
  Apple Music. Where the app can hear the music (the same browsers as the visualiser), each beat of
  the bass swells and brightens it for a moment and nudges the cover. On iPhones and iPads it turns
  without the beat. It also shows behind the full-screen lyrics, and stays still for listeners who
  ask for reduced motion.
- **Visualiser:** bars on the cover, in its colour, where the app plays the stream through Media
  Source (but never on iPhones and iPads, where routing audio through Web Audio would stop background
  playback), and not for listeners who ask for reduced motion.
- **Live DJs and jingles:** a live DJ shows with a badge and no progress bar, and their songs' lyrics
  as words only (a DJ's song can start anywhere); a station ident shows as the station.
- **Station admin** (`admin.js`, loaded only when opened from the ⋯ menu or at `#admin`): sign in
  with the admin password set on the server, then skip the song or end a DJ's set, reorder,
  remove or add requests, see who's listening, upload songs and jingles, and see stats: totals, the
  most listeners at once each hour for the last week, daily peaks and top songs.
  - A row of shortcuts to each section stays at the top, with a live/stale indicator and a refresh button.
  - **On air** shows the song's progress and the last 10 songs played, each quick to queue again.
  - **Up next** shows when each request should start and the queue's total length; any song can be
    moved straight to the top, and the queue shuffled or cleared. The quick search shows the best
    few matches and a link to all of them in the library.
  - **Library** lists every song (not only search results): search by title, artist or album; sort
    by artist ("The" and "A" ignored), title, album, plays or length, with a heading and an A–Z
    jump for each letter; filter to queued, played lately or not played lately. Each song shows
    whether it's on air, queued or played lately, and can be played next or added to the queue.
    "Surprise me" queues a random song that hasn't played lately. The library reloads after uploads
    and can be exported as CSV, as can the stats. Press `/` to search it.
  - **Listeners** are listed longest-listening first, with counts by quality and device. Uploads take any
  number of files (or a whole folder), three at a time, in pieces of 4 MB (under 1 MB if a proxy
  turns big pieces away); the server turns away duplicates. Each added song is then checked on
  SyncLRC from the admin's browser, within the same limit as the lyrics, so a big batch is checked
  over a few minutes; each row says what was found, and the summary counts songs without timed lyrics.
- **On-demand library player** (`ondemand.js`, for admins signed in on the device): the whole library
  to play like a music app, opened from **Library player** in the ⋯ menu, the button on the admin
  page, or `#library`. Home (shuffle everything, recently played, albums and artists to explore),
  Songs (sort and search, which also finds artists and albums), Artists and Albums pages, and a
  Queue. Shuffle, repeat (all or one), play next, add to queue, seek, volume, media keys and the
  lock screen, and a download button for each song. **Lyrics** (the microphone button) are the live
  player's: SyncLRC, word by word where it has them, fitted to the station's recording, with the
  held-word glow and the waiting dots, following the song's own clock, so seeking and pausing just
  work; tap a line to jump there. It remembers the queue and where it was. Playing
  something pauses the live radio, and starting the radio pauses it; closed, it keeps playing in a
  small player in the corner. Escape clears the search, then closes; space plays and pauses; `/`
  searches.
  - **The server has to send the songs:** `GET /requests/admin/song/<id>`, with the same
    `Authorization: Bearer <token>` as the other admin calls, answering with the audio file itself
    (`Content-Type: audio/mpeg` and so on; `id` is the one in `library.json`). Anything else gets
    401 for a bad sign-in, or 404 with `{"ok": false, "error": "..."}` for an unknown song. The
    player downloads each song whole (and the next one ahead of time) because a browser can't add
    the sign-in to a plain audio link, so very big files (FLAC, WAV) are slow to start; sending MP3
    or AAC, transcoding if needed, keeps it quick. Until the server has this, the player says so
    and the library can still be browsed.
    `server/add-song-endpoint.sh` adds it to the now-playing service on the server
    (`~/autodj/nowplaying/nowplaying.py`): it backs the file up, adds the endpoint (admins only,
    with seeking, and only files from the music folder), rebuilds the container and tests it.
- **Get music** (in the library player): search Deezer, hear a 30-second preview, and add songs the
  station doesn't have, downloaded by the station's deemix. Songs already in the library are marked
  (ignoring labels like "Remastered" or "Single Version"), downloads show their progress, and a
  library search that finds nothing offers to look on Deezer instead. It goes through the **Deezer
  bridge** (`server/deezer-bridge.js`, `DEEZER_BRIDGE` at the top of `app.js`; empty hides the page),
  because deemix can't be called from the website (no CORS) and shouldn't be open to everyone.
  The bridge only lets in admins (it checks their sign-in with the request service) and only
  searches, adds single tracks (at most 30 a minute) and reads the download list.
  Downloads are followed while the player is open: progress, then "Adding to library…" until the
  song is in `library.json`, then a note and a Play button. For that to take seconds rather than a
  restart, run `server/auto-rescan.sh` on the server once: it adds a watcher to the now-playing
  service that rescans soon after anything in the music folder changes and has Liquidsoap reload
  its `music` playlist, and makes `music/Deezer` readable by the service. Give the deemix service
  `UMASK_SET=022` in `docker-compose.yml` so new downloads stay readable.
  - **Running it:** deemix and the bridge run with the AutoDJ, as two services in
    `~/autodj/docker-compose.yml` on its Docker network (the bridge reaches deemix as
    `http://deemix:6595`). Both are published on 127.0.0.1 only; the web server sends
    `https://a.tacogroup.uk/bridge/` to `127.0.0.1:6596`, or to `deezer-bridge:6596` from a proxy
    container on the same network. `deezer-bridge.js` is copied from `server/` here into `~/autodj/`.
    ```yaml
    deemix:
      image: registry.gitlab.com/bockiii/deemix-docker:latest
      container_name: deemix
      environment:
        - PUID=1000
        - PGID=1000
        - UMASK_SET=022
        - DEEMIX_SINGLE_USER=true
      ports:
        - "127.0.0.1:6595:6595"
      volumes:
        - ./deemix:/config            # deemix's settings and Deezer login
        - ./music/Deezer:/downloads   # downloads go straight into the station's music
      networks:
        media-network:
      restart: unless-stopped

    deezer-bridge:
      image: public.ecr.aws/docker/library/node:20-alpine   # Docker's official Node image, from AWS's copy
      container_name: deezer-bridge
      user: "65534:65534"
      command: ["node", "/app/bridge.js"]
      environment:
        - HOST=0.0.0.0
        - PORT=6596
        - DEEMIX_URL=http://deemix:6595
        - REQUEST_API=https://icecast.tacogroup.uk/requests
        - ALLOW_ORIGIN=https://music.tacogroup.uk
        - DEEZER_ARL=${DEEZER_ARL}   # from ~/autodj/.env
      ports:
        - "127.0.0.1:6596:6596"
      volumes:
        - ./deezer-bridge.js:/app/bridge.js:ro
      depends_on:
        - deemix
      networks:
        media-network:
      restart: unless-stopped
    ```
  - **The Deezer login:** deemix keeps its login per session, so the bridge logs its own session in
    with the account's ARL (the `arl` cookie from deezer.com: signed in there, the browser's
    developer tools → Application/Storage → Cookies). Put `DEEZER_ARL=...` in `~/autodj/.env`, never
    in the compose file. ARLs last a few months; when one runs out, "Add" says so and a fresh one
    goes in `.env` (then `docker compose up -d deezer-bridge`).
  - **Where downloads go:** deemix saves to `/downloads/` inside its container. Map that folder
    into the station's music, beside the admin page's uploads (`music/Uploads`):
    `- /root/autodj/music/Deezer:/downloads` in deemix's `volumes`. New songs then land in
    `~/autodj/music/Deezer/` (the `./music/Deezer:/downloads` volume above), which the AutoDJ
    (`/music`), the now-playing service (`library.json`) and the announcer all already read. deemix's quality is
    set to 128 kbps MP3 (`maxBitrate` 1); 3 is 320 kbps.
  - **Keep deemix private:** it has no password of its own, so anyone who reaches it can use the
    station's Deezer account or change its settings. The services above publish it on 127.0.0.1
    only; put a password on `a.tacogroup.uk` for everything but `/bridge/`.
- **Look:** a quiet, neutral dark layout (solid surfaces, thin borders, no glass), set in Inter, with
  one stroked icon set ([Lucide](https://lucide.dev), ISC licence) drawn once as a sprite at the top
  of `index.html` and reused everywhere, the admin page included. The accent comes from the playing
  song's cover; with no cover, the station's aqua (`BRAND_THEME`). The blurred cover shows clearly
  behind Playing and the full-screen lyrics, and is dimmed right down (and drawn at 15 frames a
  second) behind the other views. The data saver and the admin page sit in the ⋯ menu.

These are set at the top of `app.js`.

**Keeping lyrics and the progress bar in time:** the feed gives each song's exact start time
and the server's clock, and the app works out how far behind the broadcast the listener is hearing.

- **Playback:** where the browser supports Media Source Extensions for MP3 (Chrome, Edge and
  Android do), the app downloads the stream itself and feeds it to the player. Playback starts within
  about a second, instead of the 7 to 8 seconds Chrome otherwise collects first. Because the app
  knows when each piece of the stream arrived, it knows exactly which moment of the broadcast is
  playing, including after network stalls.
- **iPhone and iPad** (iOS 17.1 and later) do the same through Apple's ManagedMediaSource. If that
  stalls or is paused by iOS while the phone is locked or the app is in the background, the app
  switches to the plain player for the rest of the visit, which always plays on in the background.
  Older iPhones use the plain player throughout. There the app times how long the player took to
  start (less the connection time, measured from the feed requests), adds the burst (as last
  measured on the device, else `BURST_SECONDS`) and any time spent waiting for data since.
- **Phones and computers tuned separately** (`PROFILES`): Icecast's burst (4 s) lets players start at
  once, but leaves them that far behind live. Where the app downloads the stream itself, it skips
  most of the burst and keeps only `buffer` seconds in hand: 1.5 s on computers, 3 s on phones,
  4.5 s on mobile data, so phones ride out a weak signal. If playback falls behind after a stall,
  it plays 4% faster (same pitch) to catch up, or skips ahead if it's far behind. Each profile also
  sets how soon to reconnect after a drop (sooner on phones, growing if it keeps failing), and the
  app reconnects the moment the device is back online. Moving between Wi-Fi and mobile data
  switches profile as it plays. Phones draw the moving background at 30 frames a second.
- **Not listening:** the elapsed time, song changes and lyrics assume a typical listener on this kind
  of device (each profile's `delayGuess`), so they keep in time with the radio playing on another
  device nearby. While listening, they follow what this listener hears.
- **Crossfades:** the feed stamps each song's start late, around the end of the AutoDJ's crossfade.
  The app allows for 1.25 s (`SONG_START_EARLY`), tuned by listening: with none, lyrics ran a
  little behind; with 2.75 s, 1 to 2 s ahead. Stamping the start where the song
  really begins, on the server, would make this exact.
- **Clock:** the device's clock is lined up with the server's from the quickest of the last 30
  live updates, or without them the freshest of the last 20 feed readings.
- **Live updates:** the request service streams the playing song's elapsed and remaining time with
  the server's clock every second (`/requests/live`, server-sent events), and pushes song changes
  and new requests the moment they happen. The app keeps its clock in line with each update.
  Without it, the app checks the feed every 2 seconds (`POLL_MS`), and twice a second around the
  end of a song.

Measured against a test stream with beeps at known moments, the lyrics clock is within about
0.15 s of what's heard, on both kinds of player and after network stalls. `STREAM_LATENCY` is
the measured time for audio to get from the AutoDJ to listeners; each profile's `delayGuess` is
used while connecting.

## Files

| File | Purpose |
|---|---|
| `index.html`, `styles.css`, `app.js` | The player |
| `admin.js` | The station admin page, loaded when it's opened |
| `ondemand.js` | The on-demand library player for admins, loaded when it's opened |
| `server/deezer-bridge.js` | Runs on the server: lets the library player search Deezer and add songs through deemix |
| `manifest.webmanifest` | App name, colours and icons for installing |
| `sw.js` | Service worker: always loads the latest app, and keeps a copy so it opens offline |
| `fonts/` | Inter, the app's font, bundled so it works offline (SIL Open Font License, see `fonts/OFL.txt`) |
| `icons/` | `logo.svg` is the Taco logo; `icon.svg` and `icon-maskable.svg` put it on the aqua-to-iris gradient, and the PNGs are rendered from those |

## Hosting

Any static web host works, as long as it serves the site over **HTTPS**, which browsers
require before they offer "Install app". Serve the files as they are; no build step is needed.

After changing the app files, bump `CACHE` in `sw.js` (for example `taco-music-v2`) so
installed copies pick up the new version.
