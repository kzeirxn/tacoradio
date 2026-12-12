'use strict';

// On-demand player, for signed-in admins: the station's whole library to play like a music app
// (home, songs, artists, albums, a queue, shuffle and repeat, downloads). Loaded by app.js only when
// it's opened. Each song comes from the request service at GET /requests/admin/song/<id>, sent with
// the admin sign-in, so only admins can play or download them. "Get music" searches Deezer and adds
// songs to the station through deemix, via the Deezer bridge (server/deezer-bridge.js).
(() => {
  const TOKEN_KEY = 'taco-admin-token';
  const STATE_KEY = 'taco-od';
  const CACHE_SONGS = 4; // downloaded songs kept in memory: the one playing, the next, and a couple back
  const RECENT_MAX = 30;

  const view = document.getElementById('od-view');
  let app = null; // helpers from app.js
  let isOpen = false;
  let built = false;
  let focusBefore = null;
  let library = [];
  let byId = new Map();
  let route = { name: 'home' };
  let search = '';
  let sort = 'artist';
  let serverNote = '';

  const audio = new Audio();
  audio.preload = 'auto';

  // Play state, kept on the device so reopening carries on where it left off
  const state = {
    queue: [], // song ids in play order
    index: -1,
    added: 0, // songs the admin added after the current one ("Play next" / "Add to queue")
    original: null, // the order before shuffling, to go back to
    shuffle: false,
    repeat: 'off', // off, all or one
    volume: 1,
    time: 0,
    recent: [], // song ids played lately, newest first
  };
  let loadSeq = 0;
  let loading = false;
  let wanted = false; // the admin pressed play (it may still be downloading)

  try { Object.assign(state, JSON.parse(localStorage.getItem(STATE_KEY) || '{}')); } catch { /* none saved */ }
  audio.volume = state.volume;

  function save() {
    state.time = audio.currentTime || state.time;
    try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* storage unavailable */ }
  }

  const token = () => {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
  };

  // ---- Small helpers ----

  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.append(use);
    return svg;
  }

  function setIcon(button, name) {
    button.querySelector('use').setAttribute('href', `#i-${name}`);
  }

  const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  const sortName = (s) => (s || '').replace(/^(the|a)\s+/i, '').toLowerCase();

  function totalTime(songs) {
    const seconds = songs.reduce((n, s) => n + (s.duration || 0), 0);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.round((seconds % 3600) / 60);
    return hours ? `${hours} hr ${minutes} min` : `${minutes} min`;
  }

  function cover(src, cls = '') {
    const img = app.makeThumb(src);
    img.className = `od-cover ${cls}`.trim();
    return img;
  }

  // ---- The library, grouped into artists and albums ----

  let artists = [];
  let albums = [];

  function index(songs) {
    library = songs.filter((s) => s && s.id);
    byId = new Map(library.map((s) => [s.id, s]));
    const artistMap = new Map();
    const albumMap = new Map();
    for (const s of library) {
      const artist = s.artist || 'Unknown artist';
      if (!artistMap.has(artist)) artistMap.set(artist, { name: artist, songs: [], cover: s.cover });
      artistMap.get(artist).songs.push(s);
      const albumName = s.album || 'Singles';
      const key = `${albumName.toLowerCase()}␟${artist.toLowerCase()}`;
      if (!albumMap.has(key)) albumMap.set(key, { key, name: albumName, artist, songs: [], cover: s.cover });
      const album = albumMap.get(key);
      album.songs.push(s);
      if (!album.cover && s.cover) album.cover = s.cover;
    }
    ownedSongs = new Map(library.map((x) => [songKey(x.artist, x.title), x]));
    owned = new Set(ownedSongs.keys());
    artists = [...artistMap.values()].sort((a, b) => sortName(a.name).localeCompare(sortName(b.name)));
    albums = [...albumMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    // Forget queued songs that have left the library
    const kept = state.queue.filter((id) => byId.has(id));
    if (kept.length !== state.queue.length) {
      const current = state.queue[state.index];
      state.queue = kept;
      state.index = Math.max(-1, kept.indexOf(current));
      state.added = 0;
    }
  }

  function sorted(songs, by = sort) {
    const list = [...songs];
    const key = {
      artist: (s) => `${sortName(s.artist)}\u0000${(s.album || '').toLowerCase()}\u0000${(s.title || '').toLowerCase()}`,
      title: (s) => (s.title || '').toLowerCase(),
      album: (s) => `${(s.album || '').toLowerCase()}\u0000${(s.title || '').toLowerCase()}`,
    }[by];
    if (by === 'duration') list.sort((a, b) => (a.duration || 0) - (b.duration || 0));
    else list.sort((a, b) => key(a).localeCompare(key(b)));
    return list;
  }

  function matches(s, q) {
    return `${s.title} ${s.artist} ${s.album}`.toLowerCase().includes(q);
  }

  // ---- Fetching songs (with the admin sign-in, so they can't go in a plain <audio src>) ----

  const cache = new Map(); // id -> { promise, url, used }

  class SongError extends Error {
    constructor(kind, message) {
      super(message);
      this.kind = kind;
    }
  }

  function fetchSong(id) {
    const hit = cache.get(id);
    if (hit) {
      hit.used = performance.now();
      return hit.promise;
    }
    const entry = { url: '', used: performance.now() };
    entry.promise = fetch(`${app.api}/admin/song/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${token()}` },
    }).then(async (res) => {
      if (res.status === 401) throw new SongError('auth', 'Your sign-in has run out. Sign in again on the admin page.');
      const type = res.headers.get('Content-Type') || '';
      if (!res.ok || /json|html|text/.test(type)) {
        const reply = await res.json().catch(() => null);
        if (res.status === 404 && reply && reply.error) throw new SongError('song', reply.error);
        throw new SongError('server', res.status === 404 || res.status === 405 || res.status === 501
          ? 'The server doesn’t send songs yet: it needs GET /requests/admin/song/<id> (see the README).'
          : `The server answered ${res.status}.`);
      }
      const blob = await res.blob();
      entry.url = URL.createObjectURL(blob);
      entry.type = blob.type;
      return entry;
    }).catch((err) => {
      cache.delete(id);
      throw err instanceof SongError ? err : new SongError('network', 'Couldn’t reach the server. Check your connection.');
    });
    cache.set(id, entry);
    prune();
    return entry.promise;
  }

  // Keep the few most recently used, always including the song playing and the next one
  function prune() {
    const keep = new Set([state.queue[state.index], state.queue[nextIndex()]]);
    const others = [...cache.entries()].filter(([id]) => !keep.has(id)).sort((a, b) => b[1].used - a[1].used);
    for (const [id, entry] of others.slice(Math.max(0, CACHE_SONGS - keep.size))) {
      if (!entry.url) continue; // still downloading
      URL.revokeObjectURL(entry.url);
      cache.delete(id);
    }
  }

  function fileName(song, type) {
    const ext = /mpeg|mp3/.test(type) ? 'mp3' : /mp4|m4a|aac/.test(type) ? 'm4a' : /flac/.test(type) ? 'flac'
      : /ogg|opus/.test(type) ? 'ogg' : /wav/.test(type) ? 'wav' : 'mp3';
    return `${[song.artist, song.title].filter(Boolean).join(' - ')}.${ext}`.replace(/[\\/:*?"<>|]+/g, '_');
  }

  async function download(id) {
    const song = byId.get(id);
    if (!song) return;
    app.toast(`Downloading “${song.title}”…`, { ms: 2500 });
    try {
      const entry = await fetchSong(id);
      const a = h('a', { href: entry.url, download: fileName(song, entry.type) });
      document.body.append(a);
      a.click();
      a.remove();
    } catch (err) {
      failed(err);
    }
  }

  function failed(err) {
    if (err.kind === 'server') serverNote = err.message;
    app.toast(err.message);
    if (err.kind === 'auth') {
      close();
      app.openAdmin();
    }
    if (built) renderNote();
  }

  // ---- Playing ----

  const current = () => byId.get(state.queue[state.index]);

  function nextIndex() {
    if (!state.queue.length) return -1;
    if (state.index + 1 < state.queue.length) return state.index + 1;
    return state.repeat === 'all' ? 0 : -1;
  }

  async function playAt(i, { at = 0, autoplay = true } = {}) {
    if (i < 0 || i >= state.queue.length) return;
    if (i !== state.index) state.added = i > state.index ? Math.max(0, state.added - (i - state.index)) : 0;
    state.index = i;
    state.time = at;
    const song = current();
    const seq = ++loadSeq;
    wanted = autoplay;
    loading = true;
    if (autoplay) app.stopLive();
    audio.pause();
    renderNow();
    renderQueueIfShown();
    try {
      const entry = await fetchSong(song.id);
      if (seq !== loadSeq) return;
      audio.src = entry.url;
      if (at) audio.currentTime = at;
      loading = false;
      if (autoplay) {
        await audio.play();
        remember(song.id);
      }
      prefetch();
    } catch (err) {
      if (seq !== loadSeq) return;
      loading = false;
      wanted = false;
      if (err.name === 'NotAllowedError') return; // the browser wants a tap first
      failed(err);
    } finally {
      if (seq === loadSeq) {
        renderNow();
        save();
      }
    }
  }

  function prefetch() {
    const next = state.queue[nextIndex()];
    if (next && next !== state.queue[state.index]) fetchSong(next).catch(() => { /* tried again when it's due */ });
  }

  function remember(id) {
    state.recent = [id, ...state.recent.filter((x) => x !== id)].slice(0, RECENT_MAX);
  }

  // Play a list (an album, an artist, search results...) starting from one of its songs
  function playList(songs, start = 0, { shuffle = state.shuffle } = {}) {
    if (!songs.length) return;
    const ids = songs.map((s) => s.id);
    state.shuffle = shuffle;
    if (shuffle) {
      const first = ids.splice(start, 1)[0];
      state.original = [first, ...ids];
      state.queue = [first, ...shuffled(ids)];
    } else {
      state.original = null;
      state.queue = ids;
    }
    state.index = -1;
    state.added = 0;
    playAt(shuffle ? 0 : start);
  }

  function shuffled(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function toggle() {
    if (!current()) {
      if (library.length) playList(sorted(library), 0, { shuffle: true });
      return;
    }
    if (loading) return;
    if (audio.paused) {
      if (!audio.src) {
        playAt(state.index, { at: state.time });
        return;
      }
      app.stopLive();
      wanted = true;
      audio.play().catch(() => {});
    } else {
      wanted = false;
      audio.pause();
    }
  }

  function next(auto = false) {
    if (auto && state.repeat === 'one') {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    const i = nextIndex();
    if (i < 0) {
      wanted = false;
      audio.pause();
      audio.currentTime = 0;
      renderNow();
      return;
    }
    playAt(i);
  }

  function previous() {
    if (audio.currentTime > 3 || state.index <= 0) {
      audio.currentTime = 0;
      return;
    }
    playAt(state.index - 1);
  }

  function setShuffle(on) {
    const id = state.queue[state.index];
    if (on && !state.shuffle) {
      state.original = [...state.queue];
      const rest = state.queue.filter((_, i) => i !== state.index);
      state.queue = id ? [id, ...shuffled(rest)] : shuffled(rest);
      state.index = id ? 0 : -1;
    } else if (!on && state.shuffle && state.original) {
      const inQueue = new Set(state.queue);
      state.queue = state.original.filter((x) => inQueue.has(x));
      for (const x of inQueue) if (!state.queue.includes(x)) state.queue.push(x);
      state.index = id ? state.queue.indexOf(id) : -1;
      state.original = null;
    }
    state.shuffle = on;
    state.added = 0;
    renderNow();
    renderQueueIfShown();
    prefetch();
    save();
  }

  function cycleRepeat() {
    state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat];
    renderNow();
    save();
  }

  function playNext(id) {
    insertAfterCurrent(id, 0);
    app.toast(`“${byId.get(id).title}” plays next`, { ms: 2200 });
  }

  function addToQueue(id) {
    insertAfterCurrent(id, state.added);
    app.toast(`Added “${byId.get(id).title}” to the queue`, { ms: 2200 });
  }

  function insertAfterCurrent(id, offset) {
    if (state.index < 0) {
      state.queue = [id];
      state.index = -1;
      playAt(0, { autoplay: false });
      return;
    }
    state.queue.splice(state.index + 1 + offset, 0, id);
    if (state.original) state.original.push(id);
    state.added += 1;
    renderQueueIfShown();
    prefetch();
    save();
  }

  function removeAt(i) {
    if (i === state.index) return;
    state.queue.splice(i, 1);
    if (i < state.index) state.index -= 1;
    else if (i <= state.index + state.added) state.added = Math.max(0, state.added - 1);
    renderQueueIfShown();
    save();
  }

  function moveAt(i, to) {
    if (i === state.index || to <= state.index || to >= state.queue.length) return;
    const [id] = state.queue.splice(i, 1);
    state.queue.splice(to, 0, id);
    renderQueueIfShown();
    prefetch();
    save();
  }

  function clearUpNext() {
    state.queue = state.index >= 0 ? [state.queue[state.index]] : [];
    state.index = state.queue.length ? 0 : -1;
    state.added = 0;
    state.original = null;
    renderQueueIfShown();
    save();
  }

  audio.addEventListener('ended', () => next(true));
  audio.addEventListener('play', () => { wanted = true; renderNow(); claimMedia(); });
  audio.addEventListener('pause', () => renderNow());
  audio.addEventListener('waiting', () => renderNow());
  audio.addEventListener('playing', () => renderNow());
  audio.addEventListener('loadedmetadata', renderTime);
  let savedAt = 0;
  audio.addEventListener('timeupdate', () => {
    renderTime();
    const now = performance.now();
    if (now - savedAt > 5000) {
      savedAt = now;
      save();
    }
  });
  window.addEventListener('pagehide', save);

  // ---- Lock screen and media keys ----

  function claimMedia() {
    if (!('mediaSession' in navigator)) return;
    const song = current();
    if (song && typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: song.title || 'Unknown', artist: song.artist || '', album: song.album || '',
        artwork: song.cover ? [{ src: song.cover }] : [],
      });
    }
    const handlers = {
      play: () => { if (audio.paused) toggle(); },
      pause: () => { if (!audio.paused) toggle(); },
      stop: () => { wanted = false; audio.pause(); },
      nexttrack: () => next(),
      previoustrack: previous,
      seekto: (d) => { audio.currentTime = d.seekTime; },
      seekbackward: (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); },
      seekforward: (d) => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 10)); },
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* not supported */ }
    }
    navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
  }

  // The live radio is starting: step aside
  function pause() {
    wanted = false;
    loadSeq += 1;
    loading = false;
    audio.pause();
    if (built) renderNow();
  }

  // ---- Layout ----

  const parts = {};

  function build() {
    built = true;
    const nav = (name, label, iconName) => h('button', {
      class: 'od-nav', type: 'button', 'data-route': name, onclick: () => go({ name }),
    }, icon(iconName), h('span', { text: label }));

    parts.search = h('input', {
      type: 'search', placeholder: 'Search songs, artists and albums', autocomplete: 'off', enterkeyhint: 'search',
      oninput: () => {
        if (route.name === 'get') {
          dzSearchSoon(parts.search.value);
          return;
        }
        search = parts.search.value.trim().toLowerCase();
        if (search && route.name !== 'songs') go({ name: 'songs' }, true);
        else renderMain();
      },
    });
    parts.back = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back', title: 'Back', onclick: back }, icon('chevron-left'));
    parts.note = h('p', { class: 'od-note', role: 'status' });
    parts.main = h('div', { class: 'od-main', tabindex: '-1' });

    // The player bar
    parts.nowCover = cover('', 'od-now-cover');
    parts.nowTitle = h('button', { class: 'od-now-title', type: 'button', onclick: () => { const s = current(); if (s) go({ name: 'album', key: albumKey(s) }); } });
    parts.nowArtist = h('button', { class: 'od-now-artist', type: 'button', onclick: () => { const s = current(); if (s) go({ name: 'artist', artist: s.artist || 'Unknown artist' }); } });
    parts.shuffle = h('button', { class: 'icon-btn od-toggle', type: 'button', 'aria-label': 'Shuffle', title: 'Shuffle', onclick: () => setShuffle(!state.shuffle) }, icon('shuffle'));
    parts.prev = h('button', { class: 'icon-btn od-skip', type: 'button', 'aria-label': 'Previous', title: 'Previous', onclick: previous }, icon('skip-back'));
    parts.play = h('button', { class: 'play od-play', type: 'button', 'aria-label': 'Play', onclick: toggle },
      icon('play'), h('span', { class: 'spinner', 'aria-hidden': 'true' }));
    parts.next = h('button', { class: 'icon-btn od-skip', type: 'button', 'aria-label': 'Next', title: 'Next', onclick: () => next() }, icon('skip-forward'));
    parts.repeat = h('button', { class: 'icon-btn od-toggle', type: 'button', 'aria-label': 'Repeat', title: 'Repeat', onclick: cycleRepeat }, icon('repeat'));
    parts.elapsed = h('span', { text: '0:00' });
    parts.duration = h('span', { text: '0:00' });
    parts.seek = h('input', {
      type: 'range', class: 'od-seek', min: '0', max: '1000', step: '1', value: '0', 'aria-label': 'Seek',
      oninput: () => {
        seeking = true;
        const d = audio.duration || (current() && current().duration) || 0;
        parts.elapsed.textContent = app.formatTime((parts.seek.value / 1000) * d);
        parts.seek.style.setProperty('--pos', `${parts.seek.value / 10}%`);
      },
      onchange: () => {
        seeking = false;
        if (audio.duration) audio.currentTime = (parts.seek.value / 1000) * audio.duration;
      },
    });
    parts.lyricsBtn = h('button', { class: 'icon-btn od-toggle od-lyrics-btn', type: 'button', 'aria-label': 'Lyrics', title: 'Lyrics', onclick: () => (route.name === 'lyrics' ? back() : go({ name: 'lyrics' })) }, icon('mic'));
    parts.queueBtn = h('button', { class: 'icon-btn od-toggle', type: 'button', 'aria-label': 'Queue', title: 'Queue', onclick: () => (route.name === 'queue' ? back() : go({ name: 'queue' })) }, icon('list-music'));
    parts.download = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Download this song', title: 'Download', onclick: () => { const s = current(); if (s) download(s.id); } }, icon('download'));
    parts.volume = h('input', {
      type: 'range', min: '0', max: '1', step: '0.01', value: String(state.volume), 'aria-label': 'Volume',
      oninput: () => {
        audio.volume = Number(parts.volume.value);
        state.volume = audio.volume;
        parts.volume.style.setProperty('--vol', `${state.volume * 100}%`);
      },
      onchange: save,
    });
    parts.volume.style.setProperty('--vol', `${state.volume * 100}%`);

    view.replaceChildren(
      h('aside', { class: 'od-side' },
        h('div', { class: 'od-brand' },
          h('img', { src: 'icons/icon.svg', alt: '', width: '26', height: '26' }),
          h('span', { text: 'Library' }),
          h('button', { class: 'icon-btn od-close', type: 'button', 'aria-label': 'Close the library', title: 'Close (Esc)', onclick: close }, icon('x'))),
        h('nav', { class: 'od-navs', 'aria-label': 'Library' },
          nav('home', 'Home', 'home'),
          nav('songs', 'Songs', 'music'),
          nav('artists', 'Artists', 'user'),
          nav('albums', 'Albums', 'disc'),
          nav('queue', 'Queue', 'list-music'),
          app.bridge ? nav('get', 'Get music', 'cloud-download') : null),
        h('button', { class: 'od-live', type: 'button', onclick: () => { pause(); close(); app.playLive(); } },
          icon('radio'), h('span', { text: 'Back to live radio' }))),
      h('section', { class: 'od-content' },
        h('header', { class: 'od-top' },
          parts.back,
          h('label', { class: 'search od-search' }, icon('search'), h('span', { class: 'visually-hidden', text: 'Search the library' }), parts.search)),
        parts.note,
        parts.main),
      h('footer', { class: 'od-bar' },
        h('div', { class: 'od-now' }, parts.nowCover, h('div', { class: 'od-now-text' }, parts.nowTitle, parts.nowArtist)),
        h('div', { class: 'od-controls' },
          h('div', { class: 'od-buttons' }, parts.shuffle, parts.prev, parts.play, parts.next, parts.repeat),
          h('div', { class: 'od-time' }, parts.elapsed, parts.seek, parts.duration)),
        h('div', { class: 'od-extra' }, parts.lyricsBtn, parts.queueBtn, parts.download,
          h('label', { class: 'volume od-volume' }, icon('volume-high'), parts.volume))),
    );
  }

  const albumKey = (s) => `${(s.album || 'Singles').toLowerCase()}␟${(s.artist || 'Unknown artist').toLowerCase()}`;

  // ---- Routes ----

  const history = [];

  function go(next, replace = false) {
    if (!replace && (next.name !== route.name || next.key !== route.key || next.artist !== route.artist)) history.push(route);
    const leaving = route.name;
    route = next;
    if (route.name === 'get') {
      // Carry what was typed over to a Deezer search
      search = '';
      if (next.q !== undefined) parts.search.value = next.q;
      else if (leaving !== 'get') parts.search.value = dz.q;
      if (parts.search.value.trim() !== dz.q) dzSearch(parts.search.value);
    } else if (route.name !== 'songs' && (search || leaving === 'get')) {
      search = '';
      parts.search.value = '';
    }
    if (route.name !== 'get' && previewing) stopPreview();
    if (route.name !== 'lyrics') stopLyricsClock();
    renderMain();
    parts.main.scrollTop = 0;
  }

  function back() {
    if (search || route.name === 'get') {
      search = '';
      parts.search.value = '';
    }
    route = history.pop() || { name: 'home' };
    if (route.name !== 'lyrics') stopLyricsClock();
    renderMain();
  }

  function renderNote() {
    parts.note.textContent = serverNote;
    parts.note.hidden = !serverNote;
  }

  function renderMain() {
    for (const b of view.querySelectorAll('.od-nav')) {
      const on = b.dataset.route === route.name
        || (b.dataset.route === 'artists' && route.name === 'artist')
        || (b.dataset.route === 'albums' && route.name === 'album');
      b.setAttribute('aria-current', on ? 'page' : 'false');
    }
    parts.back.hidden = !history.length && !search;
    parts.search.placeholder = route.name === 'get' ? 'Search Deezer for songs to add' : 'Search songs, artists and albums';
    parts.queueBtn.classList.toggle('on', route.name === 'queue');
    parts.lyricsBtn.classList.toggle('on', route.name === 'lyrics');
    parts.lyricsBtn.setAttribute('aria-pressed', String(route.name === 'lyrics'));
    parts.main.classList.toggle('od-main-lyrics', route.name === 'lyrics');
    renderNote();
    if (!library.length) {
      parts.main.replaceChildren(h('p', { class: 'empty', text: loadingLibrary ? 'Loading the library…' : 'The library is empty.' }));
      return;
    }
    const render = { home: renderHome, songs: renderSongs, artists: renderArtists, artist: renderArtist, albums: renderAlbums, album: renderAlbum, queue: renderQueue, get: renderGet, lyrics: renderLyricsView }[route.name] || renderHome;
    parts.main.replaceChildren(...render());
    markPlaying();
  }

  function renderQueueIfShown() {
    if (built && isOpen && route.name === 'queue') renderMain();
    else if (built) markPlaying();
  }

  function heading(title, sub, ...actions) {
    return h('header', { class: 'od-head' },
      h('div', {}, h('h2', { class: 'view-title', text: title }), sub ? h('p', { class: 'view-sub', text: sub }) : null),
      actions.length ? h('div', { class: 'od-head-actions' }, actions) : null);
  }

  function playButtons(songs) {
    return [
      h('button', { class: 'request-btn od-btn', type: 'button', onclick: () => playList(songs, 0, { shuffle: false }) }, icon('play'), 'Play'),
      h('button', { class: 'request-btn od-btn od-btn-quiet', type: 'button', onclick: () => playList(songs, Math.floor(Math.random() * songs.length), { shuffle: true }) }, icon('shuffle'), 'Shuffle'),
    ];
  }

  function shelf(title, items, more) {
    if (!items.length) return null;
    return h('section', { class: 'od-shelf' },
      h('div', { class: 'od-shelf-head' }, h('h3', { class: 'section-title', text: title }),
        more ? h('button', { class: 'link-btn', type: 'button', text: 'Show all', onclick: more }) : null),
      h('div', { class: 'od-grid od-grid-row' }, items));
  }

  function albumCard(album) {
    return h('button', { class: 'od-card', type: 'button', onclick: () => go({ name: 'album', key: album.key }) },
      h('span', { class: 'od-card-art' }, cover(album.cover),
        h('span', { class: 'od-card-play', role: 'presentation', onclick: (event) => { event.stopPropagation(); playList(album.songs, 0, { shuffle: false }); } }, icon('play'))),
      h('span', { class: 'od-card-title', text: album.name }),
      h('span', { class: 'od-card-sub', text: album.artist }));
  }

  function artistCard(artist) {
    return h('button', { class: 'od-card od-card-artist', type: 'button', onclick: () => go({ name: 'artist', artist: artist.name }) },
      h('span', { class: 'od-card-art' }, cover(artist.cover)),
      h('span', { class: 'od-card-title', text: artist.name }),
      h('span', { class: 'od-card-sub', text: plural(artist.songs.length, 'song', 'songs') }));
  }

  // Shelves on the home page change once a day, not on every visit
  function daily(list, n, salt) {
    const day = Math.floor(Date.now() / 86400000);
    let seed = day * 31 + salt;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const a = [...list];
    for (let i = a.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, n);
  }

  function renderHome() {
    const hour = new Date().getHours();
    const greeting = hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    const recent = state.recent.map((id) => byId.get(id)).filter(Boolean);
    const quick = [
      { label: 'Shuffle everything', sub: plural(library.length, 'song', 'songs'), iconName: 'shuffle', run: () => playList(library, Math.floor(Math.random() * library.length), { shuffle: true }) },
      recent.length ? { label: 'Recently played', sub: plural(recent.length, 'song', 'songs'), iconName: 'history', run: () => playList(recent, 0, { shuffle: false }) } : null,
      { label: 'All songs', sub: totalTime(library), iconName: 'music', run: () => go({ name: 'songs' }) },
      { label: 'Artists', sub: plural(artists.length, 'artist', 'artists'), iconName: 'user', run: () => go({ name: 'artists' }) },
    ].filter(Boolean);
    return [
      heading(greeting, `${plural(library.length, 'song', 'songs')} · ${plural(artists.length, 'artist', 'artists')} · ${plural(albums.length, 'album', 'albums')}`),
      h('div', { class: 'od-quick' }, quick.map((q) => h('button', { class: 'od-quick-item', type: 'button', onclick: q.run },
        h('span', { class: 'od-quick-icon' }, icon(q.iconName)),
        h('span', { class: 'od-quick-text' }, h('strong', { text: q.label }), h('small', { text: q.sub }))))),
      recent.length ? h('section', { class: 'od-shelf' },
        h('div', { class: 'od-shelf-head' }, h('h3', { class: 'section-title', text: 'Jump back in' })),
        songList(recent.slice(0, 6), { numbered: false })) : null,
      shelf('Albums to explore', daily(albums.filter((a) => a.name !== 'Singles'), 12, 1).map(albumCard), () => go({ name: 'albums' })),
      shelf('Artists', daily(artists, 12, 2).map(artistCard), () => go({ name: 'artists' })),
    ].filter(Boolean);
  }

  function renderSongs() {
    const songs = sorted(search ? library.filter((s) => matches(s, search)) : library);
    const sortSelect = h('select', { 'aria-label': 'Sort by', onchange: (event) => { sort = event.target.value; renderMain(); } },
      [['artist', 'Artist'], ['title', 'Title'], ['album', 'Album'], ['duration', 'Length']].map(([v, label]) => h('option', { value: v, selected: v === sort, text: label })));
    const found = search ? [
      ...artists.filter((a) => a.name.toLowerCase().includes(search)).slice(0, 8).map(artistCard),
      ...albums.filter((a) => a.name.toLowerCase().includes(search)).slice(0, 8).map(albumCard),
    ] : [];
    return [
      heading(search ? `Results for “${parts.search.value.trim()}”` : 'Songs',
        `${plural(songs.length, 'song', 'songs')}${songs.length ? ` · ${totalTime(songs)}` : ''}`,
        ...(songs.length ? playButtons(songs) : []),
        h('label', { class: 'lib-sort' }, 'Sort', sortSelect)),
      found.length ? h('div', { class: 'od-grid od-grid-row od-found' }, found) : null,
      songs.length ? songList(songs) : h('p', { class: 'empty', text: 'Nothing in the library matches that.' }),
      search && app.bridge ? h('button', { class: 'od-find-more', type: 'button', onclick: () => go({ name: 'get', q: parts.search.value.trim() }) },
        icon('cloud-download'), h('span', {}, h('strong', { text: `Not here? Search Deezer for “${parts.search.value.trim()}”` }), h('small', { text: 'Add songs the station doesn’t have yet' }))) : null,
    ].filter(Boolean);
  }

  function renderArtists() {
    return [heading('Artists', plural(artists.length, 'artist', 'artists')), h('div', { class: 'od-grid' }, artists.map(artistCard))];
  }

  function renderArtist() {
    const artist = artists.find((a) => a.name === route.artist);
    if (!artist) return [h('p', { class: 'empty', text: 'This artist isn’t in the library any more.' })];
    const songs = sorted(artist.songs, 'album');
    const theirs = albums.filter((a) => a.artist === artist.name);
    return [
      h('header', { class: 'od-hero od-hero-artist' },
        cover(artist.cover, 'od-hero-art'),
        h('div', { class: 'od-hero-text' },
          h('p', { class: 'eyebrow', text: 'Artist' }),
          h('h2', { class: 'od-hero-title', text: artist.name }),
          h('p', { class: 'view-sub', text: `${plural(songs.length, 'song', 'songs')} · ${totalTime(songs)}` }),
          h('div', { class: 'od-head-actions' }, playButtons(songs)))),
      h('h3', { class: 'section-title', text: 'Songs' }),
      songList(songs),
      theirs.length > 1 || (theirs[0] && theirs[0].name !== 'Singles') ? shelf('Albums', theirs.map(albumCard)) : null,
    ].filter(Boolean);
  }

  function renderAlbums() {
    return [heading('Albums', plural(albums.length, 'album', 'albums')), h('div', { class: 'od-grid' }, albums.map(albumCard))];
  }

  function renderAlbum() {
    const album = albums.find((a) => a.key === route.key);
    if (!album) return [h('p', { class: 'empty', text: 'This album isn’t in the library any more.' })];
    const songs = sorted(album.songs, 'title');
    return [
      h('header', { class: 'od-hero' },
        cover(album.cover, 'od-hero-art'),
        h('div', { class: 'od-hero-text' },
          h('p', { class: 'eyebrow', text: 'Album' }),
          h('h2', { class: 'od-hero-title', text: album.name }),
          h('p', { class: 'view-sub' },
            h('button', { class: 'od-link', type: 'button', text: album.artist, onclick: () => go({ name: 'artist', artist: album.artist }) }),
            ` · ${plural(songs.length, 'song', 'songs')} · ${totalTime(songs)}`),
          h('div', { class: 'od-head-actions' }, playButtons(songs)))),
      songList(songs, { album: false }),
    ];
  }

  function renderQueue() {
    const song = current();
    const upNext = state.queue.slice(state.index + 1).map((id, i) => ({ song: byId.get(id), i: state.index + 1 + i })).filter((x) => x.song);
    const later = state.repeat === 'all' ? state.queue.slice(0, Math.max(0, state.index)) : [];
    return [
      heading('Queue', upNext.length ? `${plural(upNext.length, 'song', 'songs')} up next · ${totalTime(upNext.map((x) => x.song))}` : 'Nothing up next',
        upNext.length ? h('button', { class: 'link-btn danger', type: 'button', onclick: clearUpNext }, icon('x'), 'Clear') : null),
      h('h3', { class: 'section-title', text: 'Now playing' }),
      song ? songList([song], { numbered: false, context: 'queue', indexes: [state.index] }) : h('p', { class: 'empty', text: 'Pick something to play.' }),
      upNext.length ? h('h3', { class: 'section-title', text: state.shuffle ? 'Next up (shuffled)' : 'Next up' }) : null,
      upNext.length ? songList(upNext.map((x) => x.song), { context: 'queue', indexes: upNext.map((x) => x.i) }) : null,
      later.length ? h('p', { class: 'admin-hint', text: `Then, with repeat on, back to the start (${plural(later.length, 'song', 'songs')} before this one).` }) : null,
    ].filter(Boolean);
  }

  // A list of songs: click a row to play the list from there
  function songList(songs, { numbered = true, album = true, context = 'list', indexes = [] } = {}) {
    const list = h('ol', { class: `history od-songs${album ? '' : ' no-album'}${numbered ? '' : ' no-num'}` });
    songs.forEach((s, i) => {
      const acts = context === 'queue'
        ? (indexes[i] === state.index ? [] : [
          h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Move ${s.title} up`, title: 'Move up', 'data-act': 'up', disabled: indexes[i] <= state.index + 1 }, icon('arrow-up')),
          h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Move ${s.title} down`, title: 'Move down', 'data-act': 'down', disabled: indexes[i] >= state.queue.length - 1 }, icon('arrow-down')),
          h('button', { class: 'icon-btn small danger', type: 'button', 'aria-label': `Remove ${s.title}`, title: 'Remove', 'data-act': 'remove' }, icon('x'))])
        : [
          h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Play ${s.title} next`, title: 'Play next', 'data-act': 'next' }, icon('play-next')),
          h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Add ${s.title} to the queue`, title: 'Add to queue', 'data-act': 'queue' }, icon('plus')),
          h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Download ${s.title}`, title: 'Download', 'data-act': 'download' }, icon('download'))];
      list.append(h('li', { 'data-id': s.id, 'data-i': String(i), 'data-q': indexes.length ? String(indexes[i]) : null, tabindex: '0' },
        h('span', { class: 'od-num', text: String(i + 1) }, h('span', { class: 'od-eq', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'))),
        app.makeThumb(s.cover),
        h('div', { class: 'h-text' },
          h('span', { class: 'h-title', text: s.title || 'Unknown' }),
          h('button', { class: 'h-artist od-link', type: 'button', 'data-act': 'artist', text: s.artist || 'Unknown artist' })),
        album ? h('button', { class: 'od-album od-link', type: 'button', 'data-act': 'album', text: s.album || '' }) : null,
        h('span', { class: 'od-acts' }, acts),
        h('span', { class: 'od-len', text: s.duration ? app.formatTime(s.duration) : '' })));
    });
    const activate = (row, act) => {
      const id = row.dataset.id;
      const i = Number(row.dataset.i);
      const q = row.dataset.q ? Number(row.dataset.q) : -1;
      const song = byId.get(id);
      if (act === 'next') playNext(id);
      else if (act === 'queue') addToQueue(id);
      else if (act === 'download') download(id);
      else if (act === 'artist') go({ name: 'artist', artist: song.artist || 'Unknown artist' });
      else if (act === 'album') go({ name: 'album', key: albumKey(song) });
      else if (act === 'up') moveAt(q, q - 1);
      else if (act === 'down') moveAt(q, q + 1);
      else if (act === 'remove') removeAt(q);
      else if (context === 'queue') {
        if (q === state.index) toggle();
        else playAt(q);
      } else if (state.queue[state.index] === id && audio.src) toggle();
      else playList(songs, i, { shuffle: false });
    };
    list.addEventListener('click', (event) => {
      const row = event.target.closest('li');
      if (!row) return;
      const button = event.target.closest('button');
      activate(row, button ? button.dataset.act : '');
    });
    list.addEventListener('keydown', (event) => {
      const row = event.target.closest('li');
      if (!row || event.target !== row) return;
      if (event.key === 'Enter') activate(row, '');
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const to = event.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
        if (to) to.focus();
      }
    });
    return list;
  }

  // Highlight the song playing wherever it's listed
  function markPlaying() {
    const id = state.queue[state.index];
    for (const row of parts.main.querySelectorAll('.od-songs li')) {
      const on = row.dataset.q ? Number(row.dataset.q) === state.index : !!id && row.dataset.id === id;
      row.classList.toggle('od-current', on);
      row.classList.toggle('od-paused', on && audio.paused);
    }
  }

  // ---- Get music: search Deezer and add songs through deemix (the Deezer bridge) ----

  const dz = {
    q: '', // the search shown
    results: [],
    total: 0,
    next: null,
    loading: false,
    error: '',
    downloads: [], // deemix's downloads, newest first
    adding: new Set(), // Deezer ids being sent to deemix
    seq: 0,
    timer: 0,
    watch: 0,
    loaded: false,
    doneAt: new Map(), // download uuid -> when it was first seen finished (0: finished before this visit)
    libraryAt: 0, // when the library was last looked at again, for songs on their way in
    rows: new Map(), // Deezer id -> its status cell, updated in place
  };
  const ARRIVE_MS = 3 * 60 * 1000; // how long to keep looking for a finished download in the library
  let owned = new Set();
  let ownedSongs = new Map(); // songKey -> the library's song
  const preview = new Audio();
  let previewing = '';

  // "Artist - Title" boiled down, so the library's copy and Deezer's match despite small differences
  function songKey(artist, title) {
    const clean = (v) => String(v || '').toLowerCase()
      .replace(/\s*[([][^)\]]*?(remaster|single version|album version|radio edit|mono|stereo|feat|ft\.)[^)\]]*?[)\]]/g, '')
      .replace(/\s+-\s+.*(remaster|single version|album version|radio edit).*$/, '')
      .replace(/\b(feat|ft)\.?\s.*$/, '')
      .replace(/&/g, 'and')
      .replace(/[^a-z0-9]+/g, '');
    return `${clean(artist)}|${clean(title)}`;
  }

  async function bridge(path, options = {}) {
    let res;
    try {
      res = await fetch(`${app.bridge}/${path}`, {
        ...options,
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token()}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
      });
    } catch {
      throw new SongError('bridge', 'Couldn’t reach the Deezer bridge. Is it running? (See the README.)');
    }
    const reply = await res.json().catch(() => null);
    if (res.status === 401) throw new SongError('auth', 'Your sign-in has run out. Sign in again on the admin page.');
    if (!res.ok || !reply) throw new SongError('bridge', (reply && reply.error) || `The Deezer bridge answered ${res.status}.`);
    return reply;
  }

  function dzSearchSoon(text) {
    clearTimeout(dz.timer);
    dz.timer = setTimeout(() => dzSearch(text), 350);
  }

  async function dzSearch(text, more = false) {
    const q = text.trim();
    const seq = ++dz.seq;
    if (!more) {
      dz.q = q;
      dz.results = [];
      dz.next = null;
      dz.total = 0;
      dz.error = '';
    }
    if (!q) {
      dz.loading = false;
      if (route.name === 'get') renderMain();
      return;
    }
    dz.loading = true;
    if (route.name === 'get' && !more) renderMain();
    try {
      const reply = await bridge(`search?q=${encodeURIComponent(q)}&start=${more ? dz.next : 0}`);
      if (seq !== dz.seq) return;
      dz.results = more ? [...dz.results, ...reply.tracks] : reply.tracks;
      dz.total = reply.total;
      dz.next = reply.next;
    } catch (err) {
      if (seq !== dz.seq) return;
      dz.error = err.message;
      if (err.kind === 'auth') failed(err);
    }
    dz.loading = false;
    if (route.name === 'get') renderMain();
  }

  // Where a download is: downloading (or waiting), arriving (finished, the library hasn't listed it
  // yet), library (it's in), downloaded (finished before this visit, not found), failed
  function phase(d) {
    if (d.status === 'inQueue' || d.status === 'downloading') return 'downloading';
    if (d.status === 'failed') return 'failed';
    if (owned.has(songKey(d.artist, d.title))) return 'library';
    const done = dz.doneAt.get(d.uuid);
    return done && Date.now() - done < ARRIVE_MS ? 'arriving' : 'downloaded';
  }

  // Checked every 1.5 seconds while anything is downloading, every 3 while a finished song is on its
  // way into the library (looking at the library again each time), every 15 on this page otherwise
  async function loadDownloads() {
    try {
      const reply = await bridge('queue');
      dz.downloads = reply.downloads || [];
      for (const d of dz.downloads) {
        if ((d.status === 'completed' || d.status === 'withErrors') && !dz.doneAt.has(d.uuid)) dz.doneAt.set(d.uuid, dz.loaded ? Date.now() : 0);
      }
      dz.loaded = true;
    } catch { /* shown on the next search */ }
    const arriving = dz.downloads.filter((d) => phase(d) === 'arriving');
    if (arriving.length && Date.now() - dz.libraryAt > 2500) {
      dz.libraryAt = Date.now();
      await loadLibrary(true);
      const landed = arriving.filter((d) => phase(d) === 'library');
      for (const d of landed) {
        const song = ownedSongs.get(songKey(d.artist, d.title));
        app.toast(`“${d.title}” is in the library`, { sub: d.artist, img: song && song.cover, ms: 3500 });
      }
      if (landed.length && isOpen && ['home', 'songs', 'artists', 'albums'].includes(route.name)) renderMain();
    }
    renderDownloadBits();
    watchDownloads();
  }

  function renderDownloadBits() {
    if (!built) return;
    const busyIds = new Set(dz.adding);
    for (const d of dz.downloads) if (['downloading', 'arriving'].includes(phase(d))) busyIds.add(String(d.id));
    const busy = busyIds.size;
    const nav = view.querySelector('.od-nav[data-route="get"]');
    if (nav) {
      let badge = nav.querySelector('.od-badge');
      if (busy && !badge) nav.append(badge = h('span', { class: 'od-badge', 'aria-label': 'downloading' }));
      if (badge) {
        if (busy) badge.textContent = String(busy);
        else badge.remove();
      }
    }
    if (isOpen && route.name === 'get') {
      renderDownloads();
      for (const [id, cell] of dz.rows) renderStatus(cell, id);
    }
  }

  function watchDownloads() {
    clearTimeout(dz.watch);
    dz.watch = 0;
    if (!isOpen || !app.bridge) return;
    const phases = dz.downloads.map(phase);
    const wait = dz.adding.size || phases.includes('downloading') ? 1500
      : phases.includes('arriving') ? 3000
        : route.name === 'get' ? 15000 : 0;
    if (wait) dz.watch = setTimeout(loadDownloads, wait);
  }

  function stopDownloadsWatch() {
    clearTimeout(dz.watch);
    dz.watch = 0;
    if (previewing) stopPreview();
  }

  async function addSong(track) {
    const id = String(track.id);
    dz.adding.add(id);
    renderStatusFor(id);
    try {
      await bridge('add', { method: 'POST', body: JSON.stringify({ id }) });
      app.toast(`Downloading “${track.title}”`, { sub: 'It joins the library once it’s done.', img: track.cover, ms: 3000 });
      await loadDownloads();
    } catch (err) {
      app.toast(err.message);
      if (err.kind === 'auth') failed(err);
    }
    dz.adding.delete(id);
    renderStatusFor(id);
    watchDownloads();
  }

  function downloadOf(id) {
    return dz.downloads.find((d) => String(d.id) === String(id));
  }

  function renderStatusFor(id) {
    const cell = dz.rows.get(String(id));
    if (cell) renderStatus(cell, String(id));
  }

  function progressBar(d, indeterminate) {
    return h('span', { class: `bar${indeterminate ? ' od-indet' : ''}` },
      h('span', { class: 'fill', style: indeterminate ? '' : `transform: scaleX(${(d.progress || 0) / 100})` }));
  }

  function playButton(song) {
    return h('button', { class: 'request-btn od-btn-quiet od-add', type: 'button', onclick: (event) => {
      event.stopPropagation();
      playList([song], 0, { shuffle: false });
    } }, icon('play'), 'Play');
  }

  function renderStatus(cell, id) {
    const track = dz.results.find((t) => String(t.id) === id);
    const d = downloadOf(id);
    const p = d ? phase(d) : '';
    const inLibrary = track && ownedSongs.get(songKey(track.artist, track.title));
    let content;
    if (dz.adding.has(id)) content = h('span', { class: 'od-dl' }, h('span', { class: 'lib-tag', text: 'Sending…' }), progressBar(null, true));
    else if (p === 'downloading') {
      content = h('span', { class: 'od-dl' },
        h('span', { class: 'lib-tag', 'data-tone': 'queued', text: d.progress ? `Downloading ${Math.round(d.progress)}%` : 'Waiting…' }),
        progressBar(d, !d.progress));
    } else if (p === 'arriving') {
      content = h('span', { class: 'od-dl' }, h('span', { class: 'lib-tag', 'data-tone': 'queued', text: 'Adding to library…' }), progressBar(d, true));
    } else if (inLibrary) content = playButton(inLibrary);
    else if (p === 'library' || p === 'downloaded') content = h('span', { class: 'lib-tag', 'data-tone': 'queued', text: 'Downloaded' });
    else {
      content = h('button', { class: 'request-btn od-add', type: 'button', onclick: (event) => { event.stopPropagation(); addSong(track); } },
        icon('plus'), p === 'failed' ? 'Try again' : 'Add');
    }
    cell.replaceChildren(content);
  }

  function togglePreview(track, button) {
    const id = String(track.id);
    if (previewing === id) {
      stopPreview();
      return;
    }
    if (!track.preview) {
      app.toast('Deezer has no preview of this one.');
      return;
    }
    stopPreview();
    if (!audio.paused) {
      wanted = false;
      audio.pause();
    }
    app.stopLive();
    previewing = id;
    preview.src = track.preview;
    preview.volume = audio.volume;
    preview.play().catch(() => stopPreview());
    button.classList.add('on');
    setIcon(button, 'pause');
  }

  function stopPreview() {
    preview.pause();
    preview.removeAttribute('src');
    previewing = '';
    for (const b of parts.main.querySelectorAll('.od-preview.on')) {
      b.classList.remove('on');
      setIcon(b, 'play');
    }
  }

  preview.addEventListener('ended', stopPreview);
  audio.addEventListener('play', () => { if (previewing) stopPreview(); });

  function renderDownloads() {
    if (!parts.downloads) return;
    const recent = dz.downloads.slice(0, 8);
    parts.downloads.hidden = !recent.length;
    if (!recent.length) return;
    parts.downloads.replaceChildren(
      h('h3', { class: 'section-title', text: 'Downloads' }),
      h('ul', { class: 'uploads od-downloads' }, recent.map((d) => {
        const p = phase(d);
        const song = p === 'library' && ownedSongs.get(songKey(d.artist, d.title));
        const words = {
          downloading: d.progress ? `Downloading · ${Math.round(d.progress)}%` : 'Waiting to download…',
          arriving: 'Downloaded · adding to the library…',
          library: 'In the library',
          downloaded: d.status === 'withErrors' ? 'Downloaded, with problems' : 'Downloaded',
          failed: d.error || 'Failed',
        };
        return h('li', {
          'data-tone': p === 'library' ? 'ok' : p === 'failed' ? 'error' : d.status === 'withErrors' ? 'warn' : '',
          'data-state': p === 'downloading' || p === 'arriving' ? 'sending' : '',
        },
        h('div', { class: 'od-dl-row' },
          h('div', { class: 'upload-name' }, h('span', { text: `${d.artist} – ${d.title}` }), h('small', { text: words[p] })),
          song ? playButton(song) : null),
        progressBar(d, p === 'arriving' || (p === 'downloading' && !d.progress)));
      })),
      h('p', { class: 'admin-hint', text: 'Finished songs are added to the library (and the radio) automatically.' }));
  }

  function renderGet() {
    dz.rows.clear();
    parts.downloads = h('section', { class: 'od-dl-list' });
    renderDownloads();
    if (!dz.watch) {
      dz.watch = -1; // loading
      loadDownloads();
    }
    const list = h('ol', { class: 'history od-songs od-deezer no-num' });
    for (const t of dz.results) {
      const status = h('span', { class: 'od-dz-status' });
      dz.rows.set(String(t.id), status);
      renderStatus(status, String(t.id));
      const previewBtn = h('button', { class: 'icon-btn small od-preview', type: 'button', 'aria-label': `Preview ${t.title}`, title: '30-second preview', disabled: !t.preview, onclick: (event) => { event.stopPropagation(); togglePreview(t, previewBtn); } }, icon(previewing === String(t.id) ? 'pause' : 'play'));
      if (previewing === String(t.id)) previewBtn.classList.add('on');
      list.append(h('li', {},
        h('span', { class: 'od-num' }),
        app.makeThumb(t.cover),
        h('div', { class: 'h-text' }, h('span', { class: 'h-title', text: t.explicit ? `${t.title} 🅴` : t.title }), h('span', { class: 'h-artist', text: t.artist })),
        h('span', { class: 'od-album', text: t.album || '' }),
        h('span', { class: 'od-acts' }, previewBtn),
        h('span', { class: 'od-len', text: t.duration ? app.formatTime(t.duration) : '' }),
        status));
    }
    return [
      heading('Get music', 'Search Deezer and add songs the station doesn’t have yet.'),
      parts.downloads,
      dz.error ? h('p', { class: 'od-note', text: dz.error }) : null,
      dz.q && !dz.error ? h('h3', { class: 'section-title', text: dz.loading && !dz.results.length ? `Searching Deezer for “${dz.q}”…` : `${plural(dz.total, 'result', 'results')} on Deezer for “${dz.q}”` }) : null,
      dz.results.length ? list : null,
      dz.next !== null && dz.results.length ? h('button', { class: 'link-btn od-more', type: 'button', text: dz.loading ? 'Loading…' : 'Show more', onclick: () => dzSearch(dz.q, true) }) : null,
      !dz.q && !dz.error ? h('p', { class: 'empty', text: 'Type in the search box above to find songs on Deezer.' }) : null,
      dz.q && !dz.loading && !dz.results.length && !dz.error ? h('p', { class: 'empty', text: 'Nothing on Deezer matches that.' }) : null,
    ].filter(Boolean);
  }

  // ---- Lyrics: the live player's, following this song's own clock ----

  const ly = {
    token: 0,
    songId: null, // the song the lyrics are for
    result: null, // what readLyrics gave, null for none
    state: 'idle', // idle, loading, ready, none, error
    lines: [],
    words: false,
    active: -1,
    box: null, // the scrolling lyrics
    userUntil: 0, // the admin scrolled the lyrics: don't follow along until then
    frame: 0,
    timer: 0,
  };

  async function loadLyrics(song) {
    const L = app.lyrics;
    const token = ++ly.token;
    const wanted = () => token === ly.token;
    ly.songId = song.id;
    ly.result = null;
    ly.state = 'loading';
    const found = await L.findLyrics(song, wanted).catch(() => ({ failed: true }));
    if (!wanted()) return;
    if (found.failed) {
      ly.state = 'error';
      return drawLyrics();
    }
    ly.result = L.readLyrics(found.data, song.duration);
    ly.state = ly.result ? 'ready' : 'none';
    drawLyrics();
    // Asking can set SyncLRC fetching the word timings: ask once more a little later, as live does
    const data = found.data;
    if (!found.fresh || !data || data.type === 'karaoke' || data.instrumental) return;
    await new Promise((resolve) => { setTimeout(resolve, L.retryMs); });
    if (!wanted()) return;
    const again = await L.synclrc(L.lyricsParams(song, song.title), wanted, true).catch(() => null);
    if (!wanted() || !again || again.type !== 'karaoke') return;
    const fitted = L.fitLyrics(again, found.versions, song.duration);
    if (found.versions !== undefined) L.rememberLyrics(found.key, fitted);
    ly.result = L.readLyrics(fitted, song.duration);
    drawLyrics();
  }

  function renderLyricsView() {
    const song = current();
    ly.box = h('div', { class: 'lyrics od-lyrics-box', 'data-synced': 'false' });
    for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
      ly.box.addEventListener(type, () => { ly.userUntil = Date.now() + 6000; }, { passive: true });
    }
    // Tap a sung line to jump there
    ly.box.addEventListener('click', (event) => {
      const el = event.target.closest('.line');
      const line = el && ly.lines.find((l) => l.el === el);
      if (!line || line.gap || !audio.src) return;
      audio.currentTime = Math.max(0, line.start - 0.15);
      ly.userUntil = 0;
      if (audio.paused) toggle();
      syncOdLyrics(true);
    });
    parts.lyricsStatus = h('div', { class: 'lyrics-status', 'data-kind': '' }, icon('music'), h('p', { role: 'status' }));
    parts.lyricsCredit = h('p', { class: 'credit' });
    parts.lyricsHead = h('header', { class: 'od-lyrics-head' });
    if (song && song.id !== ly.songId) loadLyrics(song);
    if (!song) {
      ly.token += 1;
      ly.songId = null;
      ly.state = 'idle';
    }
    drawLyrics();
    startLyricsClock();
    return [parts.lyricsHead, h('div', { class: 'lyrics-stage od-lyrics-stage' }, parts.lyricsStatus, ly.box), parts.lyricsCredit];
  }

  function lyricsNote(text, kind) {
    parts.lyricsStatus.dataset.kind = text ? kind : '';
    parts.lyricsStatus.querySelector('p').textContent = text;
  }

  function drawLyrics() {
    if (!isOpen || route.name !== 'lyrics' || !ly.box) return;
    const L = app.lyrics;
    const song = current();
    parts.lyricsHead.replaceChildren(...(song ? [
      cover(song.cover, 'od-lyrics-cover'),
      h('div', { class: 'od-lyrics-meta' }, h('strong', { text: song.title }), h('span', { text: song.artist || '' })),
    ] : []));
    ly.lines = [];
    ly.words = false;
    ly.active = -1;
    ly.box.replaceChildren();
    ly.box.dataset.synced = 'false';
    ly.box.scrollTop = 0;
    parts.lyricsCredit.innerHTML = '';
    if (!song) return lyricsNote('Play a song to see its lyrics here.', 'idle');
    if (ly.state === 'loading') return lyricsNote('Finding lyrics…', 'loading');
    if (ly.state === 'error') return lyricsNote('Couldn’t load lyrics right now.', 'error');
    const result = ly.result;
    if (!result) return lyricsNote('No lyrics found for this song.', 'none');
    if (result.instrumental && !result.lines.length && !result.plain) return lyricsNote('Instrumental. Enjoy the music.', 'instrumental');
    lyricsNote(result.otherVersion ? 'Timed lyrics are only available for a different version of this song, so these won’t follow along.' : '', 'note');
    parts.lyricsCredit.innerHTML = `${result.words ? 'Word-by-word lyrics' : 'Lyrics'} from <a href="https://synclrc.dev" target="_blank" rel="noopener">SyncLRC</a>`;
    if (result.lines.length) {
      ly.lines = L.buildLines(result.lines, song.duration);
      ly.words = ly.lines.some((line) => line.words.length);
      ly.box.dataset.synced = 'true';
      ly.box.append(...ly.lines.map((line) => line.el));
      syncOdLyrics(true);
    } else {
      ly.box.append(L.plainLyrics(result.plain));
    }
    startLyricsClock();
  }

  function syncOdLyrics(instant = false) {
    const box = ly.box;
    const timed = ly.lines.length > 0;
    if (!box) return;
    box.classList.toggle('syncing', timed);
    if (!timed) return;
    const L = app.lyrics;
    const t = audio.src ? audio.currentTime : state.time;
    let focus = -1;
    let reached = -1;
    ly.lines.forEach((line, i) => {
      const st = t >= line.end ? 'past' : t >= line.start ? 'active' : '';
      if (st !== line.state) {
        line.state = st;
        line.el.classList.toggle('past', st === 'past');
        line.el.classList.toggle('active', st === 'active');
      }
      if (line.words.length) L.syncWords(line, t);
      if (line.gap && st === 'active') L.syncGap(line, t);
      if (st === 'active' && focus < 0) focus = i;
      if (t >= line.start) reached = i;
    });
    if (focus < 0) focus = reached;
    if (focus === ly.active && !instant) return;
    ly.active = focus;
    ly.lines.forEach((line, i) => {
      const distance = focus < 0 ? Math.min(i + 1, 6) : Math.min(Math.abs(i - focus), 6);
      if (distance !== line.distance) {
        line.distance = distance;
        line.el.style.setProperty('--d', distance);
      }
    });
    const el = ly.lines[focus] && ly.lines[focus].el;
    if (el && Date.now() > ly.userUntil) {
      box.scrollTo({
        top: el.offsetTop + el.offsetHeight / 2 - box.clientHeight * 0.36,
        behavior: instant || L.reduceMotion ? 'auto' : 'smooth',
      });
    }
  }

  // Every frame while word-by-word lyrics play, otherwise 4 times a second; only while they're shown
  function lyricsClock() {
    ly.frame = 0;
    ly.timer = 0;
    if (!isOpen || route.name !== 'lyrics') return;
    syncOdLyrics();
    if (!ly.lines.length) return;
    if (ly.words && !audio.paused && !app.lyrics.reduceMotion) ly.frame = requestAnimationFrame(lyricsClock);
    else ly.timer = setTimeout(lyricsClock, 250);
  }

  function startLyricsClock() {
    if (ly.frame || ly.timer) {
      // already going: a frame loop that should now be slower (or faster) settles on its next turn
      if (!(ly.timer && ly.words && !audio.paused)) return;
      clearTimeout(ly.timer);
      ly.timer = 0;
    }
    lyricsClock();
  }

  function stopLyricsClock() {
    cancelAnimationFrame(ly.frame);
    clearTimeout(ly.timer);
    ly.frame = 0;
    ly.timer = 0;
  }

  audio.addEventListener('seeked', () => {
    if (isOpen && route.name === 'lyrics') {
      ly.userUntil = 0;
      syncOdLyrics(true);
    }
  });

  // ---- The player bar ----

  let seeking = false;

  function renderNow() {
    if (!built) return;
    const song = current();
    if (isOpen && route.name === 'lyrics' && (song ? song.id : null) !== ly.songId) renderMain();
    if (route.name === 'lyrics') startLyricsClock();
    view.dataset.empty = String(!song);
    const playing = !audio.paused || (loading && wanted);
    parts.play.dataset.state = loading && wanted ? 'loading' : playing ? 'playing' : 'idle';
    parts.play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    setIcon(parts.play, playing ? 'pause' : 'play');
    parts.nowTitle.textContent = song ? song.title : 'Nothing playing';
    parts.nowArtist.textContent = song ? (song.artist || '') : 'Pick a song from the library';
    const src = (song && song.cover) || 'icons/icon-maskable-512.png';
    if (parts.nowCover.getAttribute('src') !== src) parts.nowCover.src = src;
    parts.shuffle.classList.toggle('on', state.shuffle);
    parts.shuffle.setAttribute('aria-pressed', String(state.shuffle));
    parts.repeat.classList.toggle('on', state.repeat !== 'off');
    parts.repeat.setAttribute('aria-label', { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: this song' }[state.repeat]);
    parts.repeat.title = parts.repeat.getAttribute('aria-label');
    setIcon(parts.repeat, state.repeat === 'one' ? 'repeat-1' : 'repeat');
    parts.download.disabled = !song;
    parts.next.disabled = nextIndex() < 0;
    renderTime();
    markPlaying();
    if ('mediaSession' in navigator && wanted) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing';
    renderMini();
  }

  function renderTime() {
    if (!built || seeking) return;
    const song = current();
    const d = audio.duration || (song && song.duration) || 0;
    const t = audio.src ? audio.currentTime : state.time;
    parts.elapsed.textContent = app.formatTime(t || 0);
    parts.duration.textContent = app.formatTime(d);
    const pos = d ? Math.min(1000, (t / d) * 1000) : 0;
    parts.seek.value = String(pos);
    parts.seek.style.setProperty('--pos', `${pos / 10}%`);
    if ('mediaSession' in navigator && wanted && d && navigator.mediaSession.setPositionState && Number.isFinite(audio.duration)) {
      try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: 1 }); } catch { /* not supported */ }
    }
  }

  // While the library is closed and a song plays on, a small player in the corner
  const mini = document.getElementById('od-mini');

  function renderMini() {
    const song = current();
    const show = !isOpen && song && (!audio.paused || wanted);
    mini.hidden = !show;
    if (!show) return;
    mini.replaceChildren(
      h('button', { class: 'od-mini-open', type: 'button', 'aria-label': 'Open the library player', onclick: () => open(app) },
        app.makeThumb(song.cover),
        h('span', { class: 'h-text' }, h('span', { class: 'h-title', text: song.title }), h('span', { class: 'h-artist', text: `On demand · ${song.artist || ''}` }))),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': audio.paused ? 'Play' : 'Pause', onclick: toggle }, icon(audio.paused ? 'play' : 'pause')),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Next', onclick: () => next() }, icon('skip-forward')),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Stop', title: 'Stop', onclick: () => { pause(); renderMini(); } }, icon('x')));
  }

  // ---- Opening and closing ----

  let loadingLibrary = false;

  async function loadLibrary(fresh) {
    loadingLibrary = true;
    try {
      index(await app.library(fresh));
    } catch {
      app.toast('Couldn’t load the library. Check your connection.');
    }
    loadingLibrary = false;
  }

  async function open(helpers) {
    app = helpers;
    if (!token()) {
      app.toast('Sign in on the admin page to use the library player.');
      app.openAdmin();
      return;
    }
    if (isOpen) return;
    isOpen = true;
    if (!built) build();
    focusBefore = document.activeElement;
    view.hidden = false;
    document.body.classList.add('od-open');
    requestAnimationFrame(() => view.classList.add('open'));
    renderNow();
    renderMain();
    if (dz.loaded) loadDownloads();
    if (!library.length) {
      await loadLibrary(false);
      renderNow();
      renderMain();
    }
    parts.main.focus({ preventScroll: true });
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    stopLyricsClock();
    stopDownloadsWatch();
    view.classList.remove('open');
    document.body.classList.remove('od-open');
    setTimeout(() => { if (!isOpen) view.hidden = true; }, 250);
    renderMini();
    if (focusBefore && document.contains(focusBefore)) focusBefore.focus({ preventScroll: true });
  }

  // Keys: Escape clears the search, then closes, space plays and pauses, "/" searches.
  // Caught before the admin page's own keys, which sit underneath.
  window.addEventListener('keydown', (event) => {
    if (!isOpen) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement && document.activeElement.tagName)
      && document.activeElement.type !== 'range';
    if (event.key === 'Escape') {
      event.preventDefault();
      if (search || (route.name === 'get' && parts.search.value)) {
        search = '';
        parts.search.value = '';
        if (route.name === 'get') dzSearch('');
        renderMain();
      } else close();
    } else if (event.key === ' ' && !typing && !(event.target.closest && event.target.closest('button, li'))) {
      event.preventDefault();
      toggle();
    } else if (event.key === '/' && !typing) {
      event.preventDefault();
      parts.search.focus();
    }
  }, true);

  window.TacoOnDemand = { open, close, pause, isOpen: () => isOpen, isPlaying: () => !audio.paused };
})();
