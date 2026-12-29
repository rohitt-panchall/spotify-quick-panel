# Spotify Quick Panel

A GNOME Shell extension to search and play Spotify from the quick settings panel, without the Spotify desktop app.

## Features

- Song search in the quick panel, with the last 10 played songs shown when you tap the search bar
- Cover art, progress bar with seeking, previous, play/pause and next
- Top bar controls with colourful animated bars and a scrolling song name
- A button that stops the background player

## Requirements

- GNOME Shell 50 on x86_64 Linux, with PipeWire or PulseAudio
- Spotify Premium, needed to create the developer keys
- `curl` and `python3`

Playback uses [Spotify Soloist](https://developer.spotify.com/personal/documentation/soloist), Spotify's player for Linux.
It is downloaded from Spotify during installation and is not part of this repository.

## Install

```bash
./install.sh
```

## Set up

1. **Search key:** create an app at the [developer dashboard](https://developer.spotify.com/dashboard) with **Web API** ticked, then run
   `~/.local/share/gnome-shell/extensions/spotify-quick@local/setup.sh`
2. **Player key:** generate one at [developer.spotify.com/dashboard/soloist](https://developer.spotify.com/dashboard/soloist), then run
   `~/.local/bin/soloist setup-api-key`
3. **Connect once:** run `systemctl --user start soloist`, then in Spotify on your phone (same Wi-Fi) choose the device **Quick Panel**.
4. Log out and back in, then run `gnome-extensions enable spotify-quick@local`

Keys are stored only on your computer. Never commit them.

## Notes

- Soloist builds expire after 90 days. Run `extension/update.sh` to get the latest.
- Soloist's local control socket has no password, so other software on your computer could control playback while it runs.
- The animated bars are decoration and do not follow the sound.
- This project is not affiliated with Spotify.

## License

[MIT](LICENSE). This covers the code in this repository, not Spotify Soloist or Spotify content.
