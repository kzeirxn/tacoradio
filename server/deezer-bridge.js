#!/usr/bin/env node
'use strict';

// Deezer bridge: lets the library player (signed-in admins only) search Deezer and add songs to the
// station through the deemix instance, without opening deemix to the website or the internet.
//
//   GET  /search?q=<text>&start=<n>   tracks on Deezer
//   POST /add      {"id": <track id>} download one track with deemix
//   GET  /queue                       deemix's downloads, newest first
//
// Every call needs the admin sign-in (Authorization: Bearer <token>), checked with the request
// service. Needs Node 18 or later and nothing else. Settings, from the environment:
//   PORT          where to listen (6596); put it behind your web server at, say, /bridge/
//   HOST          the address to listen on (127.0.0.1, so only the web server reaches it)
//   DEEMIX_URL    the deemix instance (http://127.0.0.1:6595)
//   REQUEST_API   the request service, to check sign-ins (https://icecast.tacogroup.uk/requests)
//   ALLOW_ORIGIN  the player's address, for CORS (https://music.tacogroup.uk)
//   DEEZER_ARL    the Deezer login (the "arl" cookie) deemix downloads with. Keep it out of the
//                 compose file: put DEEZER_ARL=... in ~/autodj/.env, which compose reads.

const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 6596);
const HOST = process.env.HOST || '127.0.0.1';
const DEEMIX_URL = (process.env.DEEMIX_URL || 'http://127.0.0.1:6595').replace(/\/$/, '');
const REQUEST_API = (process.env.REQUEST_API || 'https://icecast.tacogroup.uk/requests').replace(/\/$/, '');
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || 'https://music.tacogroup.uk';
const DEEZER_ARL = (process.env.DEEZER_ARL || '').trim();
const TOKEN_TTL_MS = 5 * 60 * 1000; // how long a checked sign-in is trusted before asking again
const ADDS_PER_MINUTE = 30;

// ---- Sign-ins: checked with the request service, then remembered for a few minutes ----

const goodTokens = new Map(); // sha256(token) -> checked at (ms)

async function signedIn(req) {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!match) return false;
  const key = crypto.createHash('sha256').update(match[1]).digest('hex');
  const checked = goodTokens.get(key);
  if (checked && Date.now() - checked < TOKEN_TTL_MS) return true;
  try {
    const res = await fetch(`${REQUEST_API}/admin/status`, { headers: { Authorization: `Bearer ${match[1]}` } });
    if (!res.ok) {
      goodTokens.delete(key);
      return false;
    }
    goodTokens.set(key, Date.now());
    return true;
  } catch {
    return false; // can't check, so no
  }
}

// ---- deemix, with a cookie of its own (deemix keeps its Deezer login per session) ----

let cookie = '';

async function deemix(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${DEEMIX_URL}/api/${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const data = await res.json().catch(() => null);
  if (!res.ok || data === null) throw Object.assign(new Error(`deemix answered ${res.status}`), { status: 502 });
  return data;
}

// A fresh session: connect, and log in with the account saved in deemix if it isn't already
// deemix's login answers: 0 failed, 1 logged in, 2 already logged in, 3 logged in (forced), -1 Deezer unreachable
async function login() {
  const info = await deemix('connect');
  if (info.currentUser && Object.keys(info.currentUser).length) return;
  if (!DEEZER_ARL) {
    throw Object.assign(new Error('deemix isn’t logged in to Deezer. Set DEEZER_ARL for the Deezer bridge (see the README).'), { status: 502 });
  }
  // deemix reads the login from the query in some versions and the body in others: send both
  const params = new URLSearchParams({ arl: DEEZER_ARL, force: 'true', child: '0' });
  const reply = await deemix(`loginArl?${params}`, { method: 'POST', body: { arl: DEEZER_ARL, force: true, child: 0 } });
  const status = Number(reply && reply.status);
  if (![1, 2, 3].includes(status)) {
    throw Object.assign(new Error(status === -1
      ? 'deemix can’t reach Deezer right now.'
      : 'Deezer turned the login down: the ARL has probably expired. Get a fresh one (see the README).'), { status: 502 });
  }
  console.log('Logged deemix in to Deezer');
}

// ---- Routes ----

async function search(url) {
  const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
  const start = Math.max(0, Math.min(1000, Number(url.searchParams.get('start')) || 0));
  if (!q) return { tracks: [], total: 0 };
  const data = await deemix(`search?term=${encodeURIComponent(q)}&type=track&start=${start}&nb=30`);
  return {
    total: data.total || 0,
    next: data.next ? start + 30 : null,
    tracks: (data.data || []).filter((t) => t.readable !== false).map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist && t.artist.name,
      album: t.album && t.album.title,
      duration: t.duration,
      cover: t.album && (t.album.cover_medium || t.album.cover),
      preview: t.preview || '',
      explicit: !!t.explicit_lyrics,
    })),
  };
}

const recentAdds = [];

async function add(body) {
  const id = String(body && body.id || '');
  if (!/^\d{1,15}$/.test(id)) throw Object.assign(new Error('That isn’t a Deezer track.'), { status: 400 });
  const now = Date.now();
  while (recentAdds.length && now - recentAdds[0] > 60000) recentAdds.shift();
  if (recentAdds.length >= ADDS_PER_MINUTE) throw Object.assign(new Error('Too many at once. Wait a minute.'), { status: 429 });
  recentAdds.push(now);
  const send = () => deemix('addToQueue', { method: 'POST', body: { url: `https://www.deezer.com/track/${id}`, bitrate: null } });
  let reply = await send();
  if (!reply.result && /login|logged/i.test(String(reply.errid || reply.errorMessage || ''))) {
    await login();
    reply = await send();
  }
  if (!reply.result) throw Object.assign(new Error(reply.errorMessage || reply.errid || 'deemix wouldn’t take it.'), { status: 502 });
  return { ok: true, uuid: reply.data && reply.data.obj && reply.data.obj[0] && reply.data.obj[0].uuid };
}

async function queue() {
  const data = await deemix('getQueue');
  const items = data.queue || {};
  const order = [...(data.queueOrder || Object.keys(items))].reverse();
  return {
    downloads: order.map((uuid) => items[uuid]).filter((x) => x && x.type === 'track').slice(0, 50).map((x) => ({
      uuid: x.uuid,
      id: x.id,
      title: x.title,
      artist: x.artist,
      cover: x.cover,
      status: x.status || (x.failed ? 'failed' : x.downloaded ? 'completed' : x.progress > 0 ? 'downloading' : 'inQueue'),
      progress: x.progress || 0,
      error: (x.errors && x.errors[0] && (x.errors[0].message || x.errors[0].errid)) || '',
      file: (x.files && x.files[0] && x.files[0].filename) || '',
    })),
  };
}

// ---- Server ----

function send(req, res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': ALLOW_ORIGIN,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  });
  res.end(data === undefined ? '' : JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 10000) {
        reject(Object.assign(new Error('Too big.'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { reject(Object.assign(new Error('Not JSON.'), { status: 400 })); }
    });
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://bridge');
  const path = url.pathname.replace(/\/+$/, '').replace(/^.*\/(search|add|queue)$/, '/$1');
  if (req.method === 'OPTIONS') return send(req, res, 204);
  try {
    if (!(await signedIn(req))) return send(req, res, 401, { ok: false, error: 'Sign in on the admin page.' });
    if (req.method === 'GET' && path === '/search') return send(req, res, 200, await search(url));
    if (req.method === 'GET' && path === '/queue') return send(req, res, 200, await queue());
    if (req.method === 'POST' && path === '/add') return send(req, res, 200, await add(await readBody(req)));
    return send(req, res, 404, { ok: false, error: 'Not here.' });
  } catch (err) {
    return send(req, res, err.status || 502, { ok: false, error: err.status ? err.message : 'Couldn’t reach deemix.' });
  }
}).listen(PORT, HOST, () => {
  console.log(`Deezer bridge on ${HOST}:${PORT}, for ${ALLOW_ORIGIN}, to ${DEEMIX_URL}`);
});
