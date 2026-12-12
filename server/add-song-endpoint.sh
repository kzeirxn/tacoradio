#!/usr/bin/env bash
# Adds GET /requests/admin/song/<id> to the now-playing service (~/autodj/nowplaying/nowplaying.py),
# so the library player can play and download songs. Admins only (the same sign-in as the admin page),
# supports seeking (Range requests), and only ever sends files from the music folder.
#
# Run on the server:  bash add-song-endpoint.sh
# It backs nowplaying.py up first, checks the result, rebuilds the nowplaying container and tests it.
# To undo: copy the backup it names back over nowplaying.py, then: docker compose up -d --build nowplaying
set -euo pipefail

AUTODJ="${AUTODJ:-$HOME/autodj}"
API="${API:-http://127.0.0.1:8266}"   # the nowplaying container, as published in docker-compose.yml
LIBRARY_URL="${LIBRARY_URL:-https://icecast.tacogroup.uk/nowplaying/library.json}"
cd "$AUTODJ/nowplaying"
[ -f nowplaying.py ] || { echo "No nowplaying.py in $AUTODJ/nowplaying"; exit 1; }

if grep -q "def send_song" nowplaying.py; then
  echo "The song endpoint is already in nowplaying.py: just rebuilding and testing."
else
  backup="nowplaying.py.before-songs-$(date +%Y%m%d-%H%M%S)"
  cp -p nowplaying.py "$backup"
  echo "Backed up nowplaying.py to $backup"

  python3 - <<'PY'
import sys

p = "nowplaying.py"
s = open(p, encoding="utf-8").read()


def find(anchor, after=0):
    i = s.find(anchor, after)
    if i < 0:
        sys.exit(f"Couldn't find {anchor.strip()!r} in nowplaying.py, so it isn't the version this was "
                 "written for. Nothing was changed.")
    return i


HELPERS = '''# ---- Songs for the library player (admins only) ----

SONG_TYPES = {
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac",
    ".ogg": "audio/ogg", ".opus": "audio/ogg", ".wav": "audio/wav",
}
_song_paths = {}
_song_paths_at = 0.0
_song_paths_lock = threading.Lock()


def song_path(sid):
    """The file behind a library.json id (song_id of its path). The music folder is looked through
    again when an id isn't known, at most every 30 seconds, so new songs are found without a restart."""
    global _song_paths, _song_paths_at
    if not re.fullmatch(r"[0-9a-f]{12}", sid or ""):
        return None
    path = _song_paths.get(sid)
    if path and os.path.isfile(path):
        return path
    with _song_paths_lock:
        if time.time() - _song_paths_at > 30:
            found = {}
            for root, _dirs, files in os.walk(MUSIC_DIR):
                for name in files:
                    if os.path.splitext(name)[1].lower() in SONG_TYPES:
                        full = os.path.join(root, name)
                        found[song_id(full)] = full
                        found.setdefault(song_id(os.path.relpath(full, MUSIC_DIR)), full)
            _song_paths, _song_paths_at = found, time.time()
    path = _song_paths.get(sid)
    return path if path and os.path.isfile(path) else None


'''

METHOD = '''    def send_song(self, sid):
        """GET /requests/admin/song/<id>: the song's file, in full or the part asked for (Range)."""
        path = song_path(sid)
        if not path:
            return self.send_json(404, {"ok": False, "error": "That song isn't in the library any more."})
        size = os.path.getsize(path)
        start, end, partial = 0, size - 1, False
        m = re.fullmatch(r"bytes=(\\d*)-(\\d*)", (self.headers.get("Range") or "").strip())
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            else:
                start = max(0, size - int(m.group(2)))
            if start >= size or start > end:
                self.send_response(416)
                self.cors()
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            partial = True
        self.send_response(206 if partial else 200)
        self.cors()
        self.send_header("Content-Type", SONG_TYPES.get(os.path.splitext(path)[1].lower(), "application/octet-stream"))
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "private, max-age=3600")
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        remaining = end - start + 1
        try:
            with open(path, "rb") as f:
                f.seek(start)
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the player stopped listening (skipped, or closed)

'''

ROUTE = '''        if path.startswith("/requests/admin/song/"):
            if not self.is_admin():
                return self.send_json(401, {"ok": False, "error": "Sign in again."})
            return self.send_song(path[len("/requests/admin/song/"):])
'''

# Find every place first, so nothing is written unless all three are there
uploads = find("# ---- Uploads ----")
options = find("    def do_OPTIONS(self):")
get = find('        if path.startswith("/requests/admin/"):', find("    def do_GET(self):"))
for name in ("def song_id(", "def is_admin(", "def send_json(", "def cors(", "MUSIC_DIR"):
    find(name)

# Insert from the bottom up, so the places found above stay right
for at, text in sorted([(uploads, HELPERS), (options, METHOD), (get, ROUTE)], reverse=True):
    s = s[:at] + text + s[at:]
open(p, "w", encoding="utf-8").write(s)
print("Added the song endpoint to nowplaying.py")
PY

  if ! python3 -m py_compile nowplaying.py; then
    cp -p "$backup" nowplaying.py
    echo "The change didn't compile, so nowplaying.py was put back as it was."
    exit 1
  fi
  rm -rf __pycache__
fi

echo "Rebuilding and restarting the nowplaying container..."
cd "$AUTODJ"
docker compose up -d --build nowplaying

echo "Waiting for it to answer..."
code=000
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$API/requests/admin/song/000000000000" || true)
  [ "$code" != "000" ] && break
  sleep 1
done

echo
echo "Without a sign-in:           $code  (401 is right)"

# The full test signs in with ADMIN_PASSWORD from .env (never printed) and fetches a real song
password=$(sed -n 's/^ADMIN_PASSWORD=//p' "$AUTODJ/.env" 2>/dev/null | tail -n 1 | sed -e 's/^["'\'']//' -e 's/["'\'']$//')
if [ -z "$password" ]; then
  echo "No ADMIN_PASSWORD in $AUTODJ/.env, so the signed-in test was skipped."
  exit 0
fi
API="$API" LIBRARY_URL="$LIBRARY_URL" ADMIN_PASSWORD="$password" python3 - <<'PY'
import json, os, urllib.request, urllib.error

api = os.environ["API"]


def call(path, body=None, headers=None):
    req = urllib.request.Request(api + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={**({"Content-Type": "application/json"} if body is not None else {}), **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return res.status, dict(res.headers), res.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


status, _, raw = call("/requests/admin/login", {"password": os.environ["ADMIN_PASSWORD"]})
token = json.loads(raw or b"{}").get("token") if status == 200 else None
if not token:
    print(f"Signing in for the test didn't work ({status}), so it was skipped.")
    raise SystemExit
with urllib.request.urlopen(os.environ["LIBRARY_URL"], timeout=20) as res:
    song = json.load(res)["songs"][0]
auth = {"Authorization": f"Bearer {token}"}
status, headers, raw = call(f"/requests/admin/song/{song['id']}", headers={**auth, "Range": "bytes=0-1023"})
kind = headers.get("Content-Type", "?")
print(f"Signed in, start of a song:  {status}  (206 is right) {kind}, {len(raw)} bytes of "
      f"\"{song.get('artist')} - {song.get('title')}\"")
status, _, _ = call("/requests/admin/song/ffffffffffff", headers=auth)
print(f"Signed in, unknown song:     {status}  (404 is right)")
PY
