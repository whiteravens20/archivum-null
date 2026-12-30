#!/usr/bin/env bash
# Checks scripts/install-lxc.sh as far as that is possible without a Proxmox host: the parts that can be read off its
# text. The live behaviour, a real install and a real update, needs a hypervisor and is tested by hand.
#
#   - The service unit the installer writes keeps the app unprivileged and sandboxed. Measured with systemd's own
#     exposure score, on the unit taken out of the script: the installer of v3.1.1 scored 8.7, this one 1.3.
#   - The script is one function called on its last line, so a download that was cut short runs nothing.
#   - An update moves an installation made from a branch on with the branch, and leaves one at the newest release alone.
#     The part that runs in the container runs here, against a repository of this test, with stand-ins for what needs a
#     container: users, systemd, npm.
#
# Needs git, and systemd-analyze 250 or newer. Usage: .github/scripts/test-installer.sh
set -uo pipefail

cd "$(dirname "$0")/../.." || exit 2
installer=scripts/install-lxc.sh
failed=0
fail() { echo "::error file=$installer::$1"; failed=1; }

workdir=$(mktemp -d)
trap 'rm -rf "$workdir"' EXIT
unit="$workdir/archivum-null.service"
sed -n "/^  cat > \/etc\/systemd\/system\/archivum-null.service << 'EOF'$/,/^EOF$/p" "$installer" | sed '1d;$d' > "$unit"
[[ -s "$unit" ]] || { fail "could not find the service unit in the installer"; exit 1; }

for line in 'User=archivum' 'Group=archivum' 'NoNewPrivileges=yes' 'CapabilityBoundingSet=' 'AmbientCapabilities=' \
            'ProtectSystem=strict' 'ReadWritePaths=/opt/archivum-null/data/vaults'; do
  grep -qxF -- "$line" "$unit" || fail "the unit lacks the line: $line"
done
[[ "$(grep -c '^ReadWritePaths=' "$unit")" == 1 ]] || fail "the unit may write to more than the vault directory"
grep -qE '^ExecStart=/usr/bin/node --permission ' "$unit" || fail "the unit does not start Node under its permission model"

# 2.0 leaves room for a directive or two to change; an unsandboxed unit is far above it.
if ! systemd-analyze security --offline=true --threshold=20 "$unit" | tail -1; then
  fail "systemd rates the unit's exposure above 2.0"
fi

[[ "$(tail -n 1 "$installer")" == 'main "$@"' ]] || fail "the last line must be: main \"\$@\""
# Nothing may run before that line except the shell options.
if grep -vE '^\s*(#|$)' "$installer" | sed -n '1,/^main() {$/p' | grep -vE '^(set -euo pipefail|main\(\) \{)$' | grep -q .; then
  fail "there are commands outside main()"
fi

# ── update ────────────────────────────────────────────────────────────────────
inner="$workdir/inner.sh" origin="$workdir/origin" app="$workdir/app"
mkdir -p "$workdir/units" "$workdir/bin" "$origin/backend" "$origin/frontend"
sed -n "/<< 'INNER'$/,/^INNER$/p" "$installer" | sed "1d;\$d;s|/etc/systemd/system|$workdir/units|g" > "$inner"
[[ -s "$inner" ]] || { fail "could not find the part that runs in the container"; exit 1; }
cp "$unit" "$workdir/units/"
for name in systemctl useradd userdel chown id; do printf '#!/bin/sh\nexit 0\n' > "$workdir/bin/$name"; done
printf '#!/bin/bash\nshift 3; exec "$@"\n' > "$workdir/bin/runuser"
printf '#!/bin/sh\nmkdir -p dist && cp code dist/index.js\n' > "$workdir/bin/npm"
chmod +x "$workdir"/bin/*

commit() {
  echo "$1" > "$origin/backend/code"
  git -C "$origin" add -A
  git -C "$origin" -c user.name=test -c user.email=test@example.invalid commit -qm "$1"
}
# update <installed ref> [ARCHIVUM_REF] — updates an installation of the first commit, prints the code it runs then.
update() {
  rm -rf "$app"
  git -c advice.detachedHead=false clone -q --depth 1 --branch v1.0.0 "file://$origin" "$app"
  mkdir -p "$app/backend/dist"
  echo installed > "$app/backend/dist/index.js"
  echo "APP_VERSION=$1" > "$app/.env"
  PATH="$workdir/bin:$PATH" ACTION=update INSTALL_DIR="$app" REPO_URL="file://$origin" NODE_MAJOR=24 \
    ARCHIVUM_REF="${2:-}" bash "$inner" > "$workdir/update.log" 2>&1 || cat "$workdir/update.log" >&2
  cat "$app/backend/dist/index.js"
}

# Whoever runs this may have git sign tags, or check out other line ends
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
git init -q "$origin"
echo code > "$origin/frontend/code"
echo terms > "$origin/TOS.md"
commit first
git -C "$origin" tag v1.0.0
git -C "$origin" checkout -q -b dev
commit second
[[ "$(update dev dev)" == second ]] || fail "an installation made from a branch is not updated when the branch moves on"
[[ "$(update v1.0.0)" == installed ]] || fail "an update builds the release again that is installed already"
git -C "$origin" tag v1.1.0
[[ "$(update v1.0.0)" == second ]] || fail "an update does not install the newest release"

[[ $failed -eq 0 ]] && echo "installer checks passed"
exit "$failed"
