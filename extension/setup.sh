#!/usr/bin/env bash
# Saves your Spotify Client ID and Secret, then tests that search works.
set -euo pipefail
read -rp 'Client ID: ' id
read -rsp 'Client Secret (hidden): ' secret; echo
[[ $id =~ ^[A-Za-z0-9]+$ && $secret =~ ^[A-Za-z0-9]+$ ]] || { echo 'Those should be letters and numbers only.'; exit 1; }
dir="${XDG_CONFIG_HOME:-$HOME/.config}/spotify-quick"
umask 077; mkdir -p "$dir"
printf '{"client_id":"%s","client_secret":"%s"}\n' "$id" "$secret" > "$dir/config.json"
token=$(printf 'user = "%s:%s"\n' "$id" "$secret" |
    curl -sS -K - -d grant_type=client_credentials https://accounts.spotify.com/api/token |
    python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("access_token",""))')
[[ $token ]] || { echo 'Spotify rejected the ID or Secret.'; exit 1; }
code=$(printf 'header = "Authorization: Bearer %s"\n' "$token" |
    curl -sS -K - -o "$dir/test.json" -w '%{http_code}' 'https://api.spotify.com/v1/search?type=track&limit=1&q=hello')
if [[ $code == 200 ]]; then echo 'Search works.'; else echo "Search failed ($code):"; cat "$dir/test.json"; echo; fi
rm -f "$dir/test.json"
