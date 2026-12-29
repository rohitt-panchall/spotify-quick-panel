#!/usr/bin/env bash
# Installs the extension, the Soloist service and Spotify's Soloist player for the current user.
set -euo pipefail
cd "$(dirname "$0")"
ext="$HOME/.local/share/gnome-shell/extensions/spotify-quick@local"
mkdir -p "$ext" "$HOME/.local/bin" "$HOME/.config/systemd/user"
cp extension/* "$ext/"
cp systemd/soloist.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
extension/update.sh
echo "Installed. Now follow the setup steps in README.md."
