#!/usr/bin/env bash
# Makes songs that land in the music folder (deemix downloads, files copied in by hand) show up in the
# library and on the radio within seconds, without restarting anything.
#
# It adds a small watcher to the now-playing service (~/autodj/nowplaying/nowplaying.py): every few
# seconds it looks at the music folders' timestamps (cheap: folders only, not every file). When one
# changes it asks for the same quick rescan uploads use, again 20 seconds later (for files that were
# still being written), and tells Liquidsoap to reload its music playlist.
#
# Run on the server:  bash auto-rescan.sh
# It backs nowplaying.py up first, checks the result, makes sure the downloads folder is readable,
# rebuilds the nowplaying container and checks the watcher started.
# To undo: copy the backup it names back over nowplaying.py, then: docker compose up -d --build nowplaying
set -euo pipefail

AUTODJ="${AUTODJ:-$HOME/autodj}"
PLAYLIST_ID="${PLAYLIST_ID:-music}"   # playlist(id="music", ...) in your .liq file
cd "$AUTODJ/nowplaying"
[ -f nowplaying.py ] || { echo "No nowplaying.py in $AUTODJ/nowplaying"; exit 1; }

if grep -q "def watch_music" nowplaying.py; then
  echo "The watcher is already in nowplaying.py: just rebuilding and checking."
else
  backup="nowplaying.py.before-rescan-$(date +%Y%m%d-%H%M%S)"
  cp -p nowplaying.py "$backup"
  echo "Backed up nowplaying.py to $backup"

  PLAYLIST_ID="$PLAYLIST_ID" python3 - <<'PY'
import os
import sys

p = "nowplaying.py"
s = open(p, encoding="utf-8").read()


def need(anchor):
    if s.count(anchor) != 1:
        sys.exit(f"Couldn't find {anchor.strip()!r} (once) in nowplaying.py, so it isn't the version this "
                 "was written for. Nothing was changed.")


WATCHER = '''# ---- New files in the music folder ----

def music_signature():
    """Every folder under MUSIC_DIR with its change time. Adding, removing or renaming a file changes
    its folder's time, so this notices new songs without looking at every file."""
    sig = []
    for root, _dirs, _files in os.walk(MUSIC_DIR):
        try:
            sig.append((root, os.stat(root).st_mtime_ns))
        except OSError:
            pass
    return sig


def watch_music():
    """Rescan soon after the music folder changes (and once more 20 s later, for files still being
    written), and have Liquidsoap reload its playlist, so new songs need no restart."""
    last = music_signature()
    due = []
    while True:
        time.sleep(3)
        try:
            sig = music_signature()
            now = time.time()
            if sig != last:
                last = sig
                due = [now + 3, now + 20]
            if due and now >= due[0]:
                due.pop(0)
                reindex_now.set()
                if not due:
                    try:
                        liquidsoap("__PLAYLIST__.reload")
                    except Exception as e:
                        log(f"couldn't ask Liquidsoap to reload the music: {e}")
                log("music folder changed: rescanning")
        except Exception as e:
            log(f"music watcher: {e}")


'''.replace("__PLAYLIST__", os.environ["PLAYLIST_ID"])

need("def main():")
need("threading.Thread(target=api.serve_forever, daemon=True).start()\n")
if "reindex_now" not in s or "def liquidsoap(" not in s:
    sys.exit("nowplaying.py has no reindex_now or liquidsoap(), so it isn't the version this was written for. Nothing was changed.")
s = s.replace("def main():", WATCHER + "def main():", 1)
line = "threading.Thread(target=api.serve_forever, daemon=True).start()\n"
i = s.index(line)
indent = s[s.rindex("\n", 0, i) + 1:i]
s = s.replace(line, line + indent + "threading.Thread(target=watch_music, daemon=True).start()\n", 1)
open(p, "w", encoding="utf-8").write(s)
print("Added the music folder watcher.")
PY

  if ! python3 -m py_compile nowplaying.py; then
    cp -p "$backup" nowplaying.py
    echo "The patched file didn't compile, so the backup was put back. Nothing else was changed."
    exit 1
  fi
fi

cd "$AUTODJ"
# The nowplaying service runs as nobody: downloads must be readable by everyone
if [ -d music/Deezer ]; then
  if find music/Deezer \( -type d ! -perm -005 \) -o \( -type f ! -perm -004 \) | grep -q .; then
    chmod -R a+rX music/Deezer
    echo "Made music/Deezer readable (some downloads weren't, so the library couldn't see them)."
  fi
fi

docker compose up -d --build nowplaying
echo "Waiting for nowplaying to start..."
for _ in $(seq 30); do
  if docker compose ps --status running nowplaying 2>/dev/null | grep -q nowplaying; then break; fi
  sleep 1
done
sleep 3
if docker compose exec -T nowplaying python3 -c "import os,sys; d='/music/Deezer'; bad=[f for r,_,fs in os.walk(d) for f in fs if not os.access(os.path.join(r,f), os.R_OK)]; print(len(bad)); sys.exit(1 if bad else 0)" >/dev/null 2>&1; then
  echo "OK: nowplaying can read every file in music/Deezer."
else
  echo "Warning: nowplaying can't read some files in music/Deezer (or the folder isn't there)."
fi
echo "Recent nowplaying log:"
docker compose logs --tail 5 nowplaying || true
echo "Done. Download a song: it should be in the library within about 10 seconds of finishing."
