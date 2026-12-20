#!/bin/zsh
# start.command - macOS Doppelklick-Starter fuer den lokalen Instagram-Planer.
# Lage: Projekt-Root (neben package.json). Doppelklick oeffnet Terminal,
# startet den Loopback-Server und oeffnet die UI im Browser.
#
# Der Server laeuft, bis du Strg+C drueckst oder das Fenster schliesst.

set -e

cd "$(dirname "$0")"

# Terminal.app startet ohne Login-Shell: PATH selbst zusammenbauen.
export PATH="$HOME/.local/bin:$HOME/Library/pnpm/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  source "$NVM_DIR/nvm.sh" 2>/dev/null || true
fi
[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc" 2>/dev/null || true

fail() {
  echo "Fehler: $1" >&2
  echo "Taste druecken zum Schliessen..."
  read -k 1
  exit 1
}

[ -f package.json ] || fail "package.json nicht gefunden in $(pwd) - start.command gehoert in den Projekt-Root."
command -v node >/dev/null 2>&1 || fail "node nicht gefunden (PATH=$PATH)"

# package.json engines: >=24 - zu altes node scheitert sonst erst spaeter
# mit einer kryptischen Fehlermeldung im Log.
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$NODE_MAJOR" -ge 24 ] 2>/dev/null || fail "node >= 24 noetig (gefunden: $(node --version 2>/dev/null || echo keins))"

DATA_ARGS=()
[ -n "${IGPLAN_DATA_DIR:-}" ] && DATA_ARGS=(--data-dir "$IGPLAN_DATA_DIR")

# Direkt node statt pnpm: keine sh-Wrapper-Schicht, damit Strg+C den Server
# wirklich erreicht (pnpm start ist ohnehin nur "node src/cli.ts serve").
RUN=(node src/cli.ts serve "${DATA_ARGS[@]}")

LOG=$(mktemp -t igplan-start)
cleanup() {
  [ -n "${TAIL_PID:-}" ] && kill "$TAIL_PID" 2>/dev/null
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -INT "$SERVER_PID" 2>/dev/null
  fi
  rm -f "$LOG"
}
trap cleanup EXIT INT TERM

echo "→ Starte Instagram-Planer in $(pwd)"
echo "  Beenden mit Strg+C. Danach Fenster schliessen."
echo ""

"${RUN[@]}" > "$LOG" 2>&1 &
SERVER_PID=$!

URL=""
for _ in {1..100}; do
  URL=$(grep -Eo 'http://127\.0\.0\.1:[0-9]+' "$LOG" | head -1)
  [ -n "$URL" ] && break
  kill -0 "$SERVER_PID" 2>/dev/null || break
  sleep 0.2
done

if [ -n "$URL" ]; then
  echo "UI: $URL"
  [ "${IGPLAN_NO_OPEN:-}" = "1" ] || open "$URL"
else
  echo "Server-URL noch nicht gefunden. Bisherige Ausgabe:"
  cat "$LOG"
fi

# -n 0: nur neue Zeilen folgen - die schon gelesenen Startzeilen nicht doppeln.
tail -f -n 0 "$LOG" 2>/dev/null &
TAIL_PID=$!

STATUS=0
# set -e waere hier sonst staerker als die Fehlermeldung: einen unerwarteten
# Exit des Servers wollen wir anzeigen, nicht kommentarlos beenden.
wait "$SERVER_PID" || STATUS=$?
echo ""
echo "[start.command] Server beendet (Exit $STATUS). Fenster kann geschlossen werden."
if [ "$STATUS" -ne 0 ]; then
  echo "Taste druecken zum Schliessen..."
  read -k 1
fi
exit $STATUS
