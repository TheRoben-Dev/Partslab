#!/bin/bash
# End-to-end test of partslab-update against a real installed package: a local release channel
# serves repacked versions of it, one of which breaks the database and never starts.
# CI runs it after installing the .deb. It changes the installed package: do not run it on a
# server you use.   Usage: sudo packaging/test-update.sh path/to/partslab-server_X_ARCH.deb
set -euo pipefail
DEB=$(realpath "$1")
ARCH=$(dpkg --print-architecture)
BASEVER=$(dpkg-deb -f "$DEB" Version)
BASE=${BASEVER%-*}
W=$(mktemp -d); chmod 755 "$W"
CONF=/etc/default/partslab
STATUS=/var/lib/partslab-update/status.json

step() { echo; echo "=== $*"; }
die() { echo "FAIL: $*" >&2; cat "$STATUS" >&2 || true; journalctl -u partslab-update -u partslabd -n 60 --no-pager >&2 || true; exit 1; }
version() { dpkg-query -W -f '${Version}' partslab-server; }
expect_version() { [ "$(version)" = "$1" ] || die "expected $1 installed, have $(version)"; }
expect_result() { grep -q "\"result\":\"$1\"" "$STATUS" || die "expected result $1"; }
api() { curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/api/v1/$1"; }
expect_data() { api 'items?q=survivor' | grep -q 'survivor item' || die "the item is gone"; }

# release VERSION [broken|tampered]: publish a repacked package as the latest release.
release() {
  local v=$1 d="$W/www/download/v$1" f="partslab-server_$1-1_$ARCH.deb"
  mkdir -p "$d" "$W/www/latest"
  if [ "$v" = "$BASE" ]; then
    cp "$DEB" "$d/$f"
  else
    rm -rf "$W/pkg"; dpkg-deb -R "$DEB" "$W/pkg"
    sed -i "s/^Version:.*/Version: $v-1/" "$W/pkg/DEBIAN/control"
    if [ "${2:-}" = broken ]; then
      printf '#!/bin/sh\necho garbage > /var/lib/partslab/partslab.db\nexit 1\n' >"$W/pkg/usr/bin/partslabd"
    fi
    dpkg-deb --root-owner-group -Zgzip -z1 -b "$W/pkg" "$d/$f" >/dev/null
  fi
  (cd "$d" && sha256sum "$f" >SHA256SUMS)
  if [ "${2:-}" = tampered ]; then echo x >>"$d/$f"; fi
  ln -sfn "../download/v$v" "$W/www/latest/download"
}
next() { echo "${BASE%.*}.$((${BASE##*.} + $1))"; }

mkdir -p "$W/www"
python3 -m http.server 8799 --bind 127.0.0.1 --directory "$W/www" >/dev/null 2>&1 &
HTTPD=$!
trap 'kill $HTTPD; rm -rf "$W"' EXIT
for _ in $(seq 1 50); do curl -fsS -o /dev/null http://127.0.0.1:8799/ 2>/dev/null && break; sleep 0.1; done

systemctl stop partslab-autoupdate.timer
echo 'PARTSLAB_UPDATE_URL=http://127.0.0.1:8799' >>"$CONF"
echo '# my own line' >>"$CONF"
TOKEN=$(partslab-admin token create --name update-test | sed -n 's/^  \([0-9a-f]\{64\}\)$/\1/p')
curl -fsS -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"survivor item"}' http://127.0.0.1:8787/api/v1/items >/dev/null

step "already up to date"
release "$BASE"
systemctl start partslab-update.service
expect_version "$BASEVER"; expect_result current

step "check mode only reports"
release "$(next 1)"
echo 'PARTSLAB_AUTO_UPDATE=check' >>"$CONF"
systemctl start partslab-update.service
expect_version "$BASEVER"; expect_result available
api server | grep -q "\"available\":\"$(next 1)-1\"" || die "the API does not show the update"

step "automatic update keeps settings and data"
sed -i '/^PARTSLAB_AUTO_UPDATE=check$/d' "$CONF"
systemctl start partslab-update.service
expect_version "$(next 1)-1"; expect_result updated; expect_data
grep -q '^# my own line$' "$CONF" || die "the update changed $CONF"

step "a tampered package is refused"
release "$(next 2)" tampered
if systemctl start partslab-update.service; then die "should have failed"; fi
expect_version "$(next 1)-1"; expect_result error; expect_data

step "a version that breaks the database and does not start is undone"
release "$(next 3)" broken
if systemctl start partslab-update.service; then die "should have failed"; fi
expect_version "$(next 1)-1"; expect_result rolled_back; expect_data
systemctl is-active partslabd

step "and is not retried by the timer"
systemctl start partslab-update.service
expect_version "$(next 1)-1"; expect_result rolled_back; expect_data

step "an update cut off after it worked is completed, not undone"
echo "$BASEVER $(next 1)-1" >/var/lib/partslab-update/pending
echo garbage >/var/lib/partslab-update/rollback/partslab.db
systemctl start partslab-update.service
[ ! -e /var/lib/partslab-update/pending ] || die "still pending"
expect_version "$(next 1)-1"; expect_data

step "the next good release installs"
release "$(next 4)"
partslab-update
expect_version "$(next 4)-1"; expect_result updated; expect_data
echo; echo "all update tests passed"
