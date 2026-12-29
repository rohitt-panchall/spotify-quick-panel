#!/usr/bin/env bash
# Spotify's Soloist builds stop working 90 days after their build date. This fetches the latest one.
set -euo pipefail
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
curl -sS --fail --location --proto '=https' -o "$dir/soloist.tar.gz" \
    https://soloist-builds.spotifycdn.com/soloist_release_x86_64.tar.gz
tar -xzf "$dir/soloist.tar.gz" -C "$dir" soloist
install -m755 "$dir/soloist" "$HOME/.local/bin/soloist"
"$HOME/.local/bin/soloist" --version
systemctl --user try-restart soloist.service
