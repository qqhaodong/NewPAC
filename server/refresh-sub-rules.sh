#!/bin/sh
# Refresh the served subscription's rules from the NewPAC repository.
#
#   sh refresh-sub-rules.sh /path/to/clash.yaml            # rewrite in place
#   sh refresh-sub-rules.sh /path/to/clash.yaml --check    # only report drift (exit 3)
#
# Fails safe: any fetch, structure or group check that does not pass leaves the
# config untouched. The fetched list ends with one MATCH rule, so the rules that
# follow it in the subscription never get evaluated.
set -eu

RAW_URL="${NEWPAC_RAW_URL:-https://raw.githubusercontent.com/qqhaodong/NewPAC/main/clash/newpac-rules.yaml}"
MIN_RULES="${NEWPAC_MIN_RULES:-1000}"
MARKER="# NewPAC rules, generated from proxy.pac"

CONF="${1:-}"
MODE="${2:-apply}"

if [ -z "$CONF" ] || [ ! -f "$CONF" ]; then
  echo "usage: sh refresh-sub-rules.sh <clash.yaml> [--check]" >&2
  exit 2
fi

log() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

if ! curl -fsSL --max-time 90 -o "$TMP_DIR/rules.yaml" "$RAW_URL"; then
  log "ERROR fetch failed: $RAW_URL (config untouched)"
  exit 1
fi

if ! head -1 "$TMP_DIR/rules.yaml" | grep -q '^# Generated from NewPAC proxy.pac'; then
  log "ERROR unexpected payload header (config untouched)"
  exit 1
fi

sed -n '/^rules:$/,$p' "$TMP_DIR/rules.yaml" | tail -n +2 > "$TMP_DIR/rules.body"
RULE_COUNT=$(grep -c "^    - '" "$TMP_DIR/rules.body" || true)
MATCH_LINES=$(grep -c "^    - 'MATCH," "$TMP_DIR/rules.body" || true)
if [ "$RULE_COUNT" -lt "$MIN_RULES" ] || [ "$MATCH_LINES" -ne 1 ]; then
  log "ERROR rule validation failed: count=$RULE_COUNT match=$MATCH_LINES (config untouched)"
  exit 1
fi

GROUP=$(sed -n "s/^    - 'MATCH,\([^']*\)'$/\1/p" "$TMP_DIR/rules.body")
if [ -z "$GROUP" ]; then
  log "ERROR cannot read the MATCH target group"
  exit 1
fi
if ! grep -qE "^- name: ${GROUP}[[:space:]]*\$|^    - \{ name: ${GROUP}," "$CONF"; then
  log "ERROR proxy group '$GROUP' is missing from $CONF (config untouched)"
  exit 1
fi

awk '/^rules:/{exit} {print}' "$CONF" > "$TMP_DIR/head.yaml"
if [ ! -s "$TMP_DIR/head.yaml" ]; then
  log "ERROR no config section before rules: in $CONF (config untouched)"
  exit 1
fi
if ! grep -q "name: ${GROUP}" "$TMP_DIR/head.yaml"; then
  log "ERROR the section before rules: lost group '$GROUP' (config untouched)"
  exit 1
fi

{ cat "$TMP_DIR/head.yaml"; printf 'rules:\n'; printf '%s\n' "$MARKER"; cat "$TMP_DIR/rules.body"; } > "$TMP_DIR/new.yaml"

if cmp -s "$TMP_DIR/new.yaml" "$CONF"; then
  log "already up to date: $RULE_COUNT rules, default group $GROUP"
  exit 0
fi

if [ "$MODE" = "--check" ]; then
  log "DRIFT: $CONF differs from the repository rules ($RULE_COUNT rules, group $GROUP)"
  exit 3
fi

cp -p "$CONF" "$CONF.bak-newpac"
cat "$TMP_DIR/new.yaml" > "$CONF"
log "updated $CONF: $RULE_COUNT rules, default group $GROUP, backup $CONF.bak-newpac"
