#!/usr/bin/env bash
#
# Watch Party installer for Linux.
#
# Run it with:
#
#     curl -fsSL https://raw.githubusercontent.com/brentvblake/watchwithfriends/master/install/install.sh | bash
#
# It downloads the latest release, checks it against the SHA-256 published
# alongside it, puts it in ~/.local/bin and adds a desktop entry. No sudo,
# nothing outside your own home directory.

set -euo pipefail

REPO="brentvblake/watchwithfriends"
ASSET="watch-party-linux"
TARGET="${HOME}/.local/bin"
DESKTOP="${HOME}/.local/share/applications"

say()  { printf '  %s\n' "$1"; }
die()  { printf '\n  %s\n\n' "$1" >&2; exit 1; }

command -v curl >/dev/null || die "curl is needed and was not found."

printf '\nInstalling Watch Party\n\n'

say "Looking up the latest release..."
release=$(curl -fsSL -H 'User-Agent: watch-party-installer' \
  "https://api.github.com/repos/${REPO}/releases/latest")

version=$(printf '%s' "$release" | grep -oP '"tag_name":\s*"\K[^"]+' | head -1)
[ -n "$version" ] || die "Could not work out the latest version."
say "Found ${version}"

url=$(printf '%s' "$release" | grep -oP '"browser_download_url":\s*"\K[^"]*'"${ASSET}"'(?=")' | head -1)
sum_url="${url}.sha256"
[ -n "$url" ] || die "That release has no ${ASSET}."

mkdir -p "$TARGET" "$DESKTOP"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

say "Downloading..."
curl -fsSL "$url" -o "${tmp}/${ASSET}"

# Verify before installing: a download cut short should fail here rather
# than leave behind something that will not start.
say "Checking it against the published checksum..."
expected=$(curl -fsSL "$sum_url" | cut -d' ' -f1)
[ -n "$expected" ] || die "That release publishes no checksum, so it cannot be verified."

actual=$(sha256sum "${tmp}/${ASSET}" | cut -d' ' -f1)
[ "$expected" = "$actual" ] || die "The download does not match its published checksum, so it was not installed."
say "Checksum matches"

install -m 755 "${tmp}/${ASSET}" "${TARGET}/watch-party"

cat > "${DESKTOP}/watch-party.desktop" <<DESKTOP_ENTRY
[Desktop Entry]
Type=Application
Name=Watch Party
Comment=Watch videos together, in sync
Exec=${TARGET}/watch-party
Terminal=false
Categories=AudioVideo;Video;Network;
DESKTOP_ENTRY

say "Added a desktop entry"

printf '\nInstalled %s to %s/watch-party\n\n' "$version" "$TARGET"
say "Launch it from your applications menu, or run: watch-party"
say "Type the same room name as your friend and press Open room."
printf '\n'
say "It updates itself from then on - no need to run this again."
printf '\n'

case ":${PATH}:" in
  *":${TARGET}:"*) ;;
  *) say "Note: ${TARGET} is not on your PATH, so use the menu entry or the full path." ;;
esac
