import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

// Soloist picks a free port for its local control socket and writes it here.
const PORT_FILE = GLib.build_filenamev([GLib.get_user_data_dir(), 'soloist', 'ws.port']);
const CONFIG = GLib.build_filenamev([GLib.get_user_config_dir(), 'spotify-quick', 'config.json']);
const HISTORY = GLib.build_filenamev([GLib.get_user_data_dir(), 'spotify-quick', 'history.json']);
const MAX_RESULTS = 6;
const MAX_HISTORY = 10;
const MARQUEE_SPEED = 22; // pixels a second
const MARQUEE_GAP = '   ';
const BAR_COLOURS = ['#1ed760', '#22d3ee', '#a78bfa', '#f472b6'];

function label(text, styleClass = '') {
    const widget = new St.Label({text, style_class: styleClass, x_align: Clutter.ActorAlign.START});
    widget.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return widget;
}

function time(ms) {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function iconButton(icon, name, onClick) {
    const button = new St.Button({
        style_class: 'icon-button', can_focus: true, accessible_name: name,
        child: new St.Icon({icon_name: icon, icon_size: 16}),
    });
    button.connect('clicked', onClick);
    return button;
}

const SpotifyPanel = GObject.registerClass(
class SpotifyPanel extends St.BoxLayout {
    _init() {
        super._init({orientation: Clutter.Orientation.VERTICAL, style_class: 'spotify-quick', x_expand: true});
        this._session = new Soup.Session({timeout: 10});
        this._cancellable = null;
        this._token = null;
        this._tokenExpiry = 0;
        this._timers = new Map();
        this._socketSession = new Soup.Session();
        this._socket = null;
        this._connecting = false;
        this._loggedIn = false;
        this._state = {};
        this._pending = null;
        this._history = this._loadHistory();

        // The same controls in the top bar, usable without opening the panel.
        this.topBar = new PanelMenu.Button(0.5, 'Spotify controls', true);
        const buttons = new St.BoxLayout();
        const topButton = (icon, name, onClick) => {
            const button = new St.Button({
                style_class: 'spotify-quick-top', can_focus: true, accessible_name: name,
                child: new St.Icon({icon_name: icon, style_class: 'system-status-icon'}),
            });
            button.connect('clicked', onClick);
            buttons.add_child(button);
            return button;
        };
        // Four bars that move while a song plays. They are decoration, not a reading of the sound.
        const equaliser = new St.BoxLayout({style_class: 'spotify-quick-bars', y_align: Clutter.ActorAlign.CENTER});
        this._bars = [];
        for (let i = 0; i < 4; i++) {
            const bar = new St.Widget({
                style_class: 'spotify-quick-bar', y_expand: true, y_align: Clutter.ActorAlign.END,
            });
            bar.style = `background-color: ${BAR_COLOURS[i]};`;
            equaliser.add_child(bar);
            this._bars.push(bar);
        }
        topButton('media-skip-backward-symbolic', 'Previous', () => this._send('skip_prev'));
        this._topPlay = topButton('media-playback-start-symbolic', 'Play or pause', () => this._playPause());
        topButton('media-skip-forward-symbolic', 'Next', () => this._send('skip_next'));
        // The song name, gliding through a window about five letters wide.
        this._marqueeBox = new St.Widget({
            style_class: 'spotify-quick-marquee', clip_to_allocation: true, y_align: Clutter.ActorAlign.CENTER,
        });
        this._marquee = new St.Label();
        this._marquee.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._marqueeBox.add_child(this._marquee);
        this._marqueeTitle = null;
        const content = new St.BoxLayout();
        content.add_child(equaliser);
        content.add_child(this._marqueeBox);
        content.add_child(buttons);
        this.topBar.add_child(content);

        const top = new St.BoxLayout({style_class: 'spotify-quick-row'});
        this._entry = new St.Entry({hint_text: 'Search Spotify…', can_focus: true, x_expand: true});
        this._entry.set_primary_icon(new St.Icon({icon_name: 'edit-find-symbolic', icon_size: 16}));
        this._entry.clutter_text.connect('text-changed', () => this._later('search', 500, () => this._search()));
        this._entry.clutter_text.connect('activate', () => this._search());
        this._close = iconButton('window-close-symbolic', 'Stop Spotify', () => this._quit());
        this._close.hide();
        top.add_child(this._entry);
        top.add_child(this._close);

        this._message = label('');
        this._message.clutter_text.line_wrap = true;
        this._message.hide();
        this.add_child(this._message);


        this._now = new St.BoxLayout({style_class: 'spotify-quick-now'});
        this._art = new St.Icon({icon_size: 64, fallback_icon_name: 'audio-x-generic-symbolic'});
        this._artUrl = null;
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = label('');
        this._artist = label('', 'spotify-quick-sub');
        text.add_child(this._title);
        text.add_child(this._artist);
        this._now.add_child(this._art);
        this._now.add_child(text);
        this.add_child(this._now);

        this._progress = new St.BoxLayout({style_class: 'spotify-quick-row'});
        this._elapsed = new St.Label({style_class: 'spotify-quick-sub', y_align: Clutter.ActorAlign.CENTER});
        this._duration = new St.Label({style_class: 'spotify-quick-sub', y_align: Clutter.ActorAlign.CENTER});
        this._bar = new Slider(0);
        this._bar.x_expand = true;
        this._bar.accessible_name = 'Song position';
        this._dragging = false;
        this._updating = false;
        this._bar.connect('drag-begin', () => {
            this._dragging = true;
        });
        this._bar.connect('drag-end', () => {
            this._dragging = false;
            this._seek();
        });
        // Scroll wheel and arrow keys change the value without a drag.
        this._bar.connect('notify::value', () => {
            if (!this._dragging && !this._updating)
                this._seek();
        });
        this._progress.add_child(this._elapsed);
        this._progress.add_child(this._bar);
        this._progress.add_child(this._duration);
        this.add_child(this._progress);
        this._controls = new St.BoxLayout({style_class: 'spotify-quick-row', x_align: Clutter.ActorAlign.CENTER});
        this._controls.add_child(iconButton('media-skip-backward-symbolic', 'Previous',
            () => this._send('skip_prev')));
        this._playButton = iconButton('media-playback-start-symbolic', 'Play or pause',
            () => this._playPause());
        this._controls.add_child(this._playButton);
        this._controls.add_child(iconButton('media-skip-forward-symbolic', 'Next',
            () => this._send('skip_next')));
        this.add_child(this._controls);

        this._results = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        this._scroll = new St.ScrollView({
            style_class: 'spotify-quick-list', child: this._results,
            hscrollbar_policy: St.PolicyType.NEVER,
        });
        this.add_child(this._scroll);
        this.add_child(top);
        this._history = this._loadHistory();
        // The recent songs stay hidden until the search bar is tapped.
        this._expanded = false;
        const expand = () => {
            this._expanded = true;
            if (!this._entry.text.trim())
                this._showHistory();
            return Clutter.EVENT_PROPAGATE;
        };
        this._entry.clutter_text.connect('key-focus-in', expand);
        this._entry.clutter_text.connect('button-press-event', expand);
        this._entry.connect('button-press-event', expand);
        this._showHistory();
        this._sync();

        this._connect();
        this.connect('notify::mapped', () => {
            // Closing the panel folds the recent songs away again.
            if (!this.mapped && this._expanded) {
                this._expanded = false;
                if (!this._entry.text.trim())
                    this._showHistory();
            }
            this._tick();
        });
        this.connect('destroy', () => this._cleanup());
    }

    _moveBars() {
        const playing = this._state.status === 'playing';
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        for (const bar of this._bars) {
            const height = playing ? 4 + Math.random() * 12 : 2;
            bar.ease({height: height * scale, duration: 180, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD});
        }
        if (playing)
            this._later('bars', 190, () => this._moveBars());
    }

    _setMarquee(title) {
        if (title !== this._marqueeTitle) {
            this._marqueeTitle = title;
            this._stopMarquee();
            this._marquee.translation_x = 0;
            this._marquee.text = title;
        }
        if (this._state.status !== 'playing')
            this._stopMarquee();
        else if (!this._scrolling && !this._timers.has('marquee'))
            this._later('marquee', 100, () => this._scrollMarquee());
    }

    // Holds the text where it is.
    _stopMarquee() {
        this._cancelTimer('marquee');
        this._scrolling = false;
        this._marquee.remove_transition('translation-x');
    }

    _scrollMarquee() {
        if (this._state.status !== 'playing')
            return;
        // Animations need the label to be on screen, so look again shortly if it is not.
        if (!this._marquee.mapped || !St.Settings.get().enable_animations) {
            this._later('marquee', 1000, () => this._scrollMarquee());
            return;
        }
        const measure = text => {
            this._marquee.text = text;
            return this._marquee.clutter_text.get_preferred_width(-1)[1];
        };
        if (measure(this._marqueeTitle) <= this._marqueeBox.width) {
            this._marquee.translation_x = 0;
            return;
        }
        // Two copies, so the second is in view when the first leaves and the jump back is unseen.
        const cycle = measure(this._marqueeTitle + MARQUEE_GAP);
        this._marquee.text = this._marqueeTitle + MARQUEE_GAP + this._marqueeTitle;
        const left = cycle + this._marquee.translation_x;
        this._scrolling = true;
        this._marquee.ease({
            translation_x: -cycle,
            duration: Math.max(1, Math.round(left / MARQUEE_SPEED * 1000)),
            mode: Clutter.AnimationMode.LINEAR,
            onComplete: () => {
                this._scrolling = false;
                this._marquee.translation_x = 0;
                this._later('marquee', 0, () => this._scrollMarquee());
            },
        });
    }

    _playPause() {
        this._send(this._state.status === 'paused' ? 'play' : 'pause');
    }

    _later(key, ms, callback) {
        this._cancelTimer(key);
        this._timers.set(key, GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.delete(key);
            callback();
            return GLib.SOURCE_REMOVE;
        }));
    }

    _cancelTimer(key) {
        if (this._timers.has(key))
            GLib.source_remove(this._timers.get(key));
        this._timers.delete(key);
    }

    _say(text) {
        this._message.text = text;
        this._message.visible = !!text;
    }

    async _request(message, cancellable) {
        const bytes = await new Promise((resolve, reject) => {
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
                try {
                    resolve(session.send_and_read_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
        });
        const text = new TextDecoder().decode(bytes.get_data());
        const status = message.get_status();
        if (status !== 200) {
            if (status === 401)
                this._token = null;
            throw new Error(`Spotify said ${status}: ${text.slice(0, 200)}`);
        }
        return JSON.parse(text);
    }

    async _getToken(cancellable) {
        if (this._token && GLib.get_monotonic_time() < this._tokenExpiry)
            return this._token;
        let config;
        try {
            const [, contents] = GLib.file_get_contents(CONFIG);
            config = JSON.parse(new TextDecoder().decode(contents));
        } catch {
            throw new Error('Not set up yet. Run setup.sh in the extension folder.');
        }
        const message = Soup.Message.new('POST', 'https://accounts.spotify.com/api/token');
        const basic = GLib.base64_encode(new TextEncoder().encode(`${config.client_id}:${config.client_secret}`));
        message.request_headers.append('Authorization', `Basic ${basic}`);
        message.set_request_body_from_bytes('application/x-www-form-urlencoded',
            new GLib.Bytes(new TextEncoder().encode('grant_type=client_credentials')));
        const data = await this._request(message, cancellable);
        this._token = data.access_token;
        this._tokenExpiry = GLib.get_monotonic_time() + (data.expires_in - 60) * 1000000;
        return this._token;
    }

    async _search() {
        this._cancelTimer('search');
        this._cancellable?.cancel();
        const cancellable = this._cancellable = new Gio.Cancellable();
        const query = this._entry.text.trim();
        if (!query) {
            this._say('');
            this._showHistory();
            return;
        }
        this._say('Searching…');
        try {
            const token = await this._getToken(cancellable);
            const message = Soup.Message.new('GET', 'https://api.spotify.com/v1/search' +
                `?type=track&limit=${MAX_RESULTS}&q=${GLib.uri_escape_string(query, null, false)}`);
            message.request_headers.append('Authorization', `Bearer ${token}`);
            const data = await this._request(message, cancellable);
            if (cancellable.is_cancelled())
                return;
            this._showResults(data.tracks.items.filter(t => t));
        } catch (e) {
            if (cancellable.is_cancelled())
                return;
            this._results.destroy_all_children();
            this._say(e.message);
        }
    }

    _showResults(tracks) {
        this._say(tracks.length ? '' : 'No songs found');
        this._showSongs(tracks.map(t => ({uri: t.uri, name: t.name, artists: t.artists.map(a => a.name).join(', ')})));
    }

    _showHistory() {
        this._showSongs(this._expanded ? this._history : [], 'Recently played');
    }

    _showSongs(songs, heading = '') {
        this._results.destroy_all_children();
        this._scroll.visible = songs.length > 0;
        if (heading && songs.length)
            this._results.add_child(label(heading, 'spotify-quick-sub spotify-quick-heading'));
        for (const song of songs) {
            const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            box.add_child(label(song.name));
            box.add_child(label(song.artists, 'spotify-quick-sub'));
            const row = new St.Button({style_class: 'spotify-quick-result', can_focus: true, x_expand: true, child: box});
            row.connect('clicked', () => this._play(song));
            this._results.add_child(row);
        }
    }

    _loadHistory() {
        try {
            const [, contents] = GLib.file_get_contents(HISTORY);
            return JSON.parse(new TextDecoder().decode(contents))
                .filter(s => s?.uri && s.name).slice(0, MAX_HISTORY);
        } catch {
            return [];
        }
    }

    _remember(song) {
        this._history = [song, ...this._history.filter(s => s.uri !== song.uri)].slice(0, MAX_HISTORY);
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(HISTORY), 0o700);
            GLib.file_set_contents(HISTORY, JSON.stringify(this._history));
        } catch (e) {
            console.warn(`spotify-quick: could not save history: ${e.message}`);
        }
    }

    _play(song) {
        const {uri} = song;
        this._remember(song);
        this._expanded = false;
        // Redraw after the click has finished, as it replaces the clicked row.
        if (!this._entry.text.trim())
            this._later('history', 0, () => this._showHistory());
        this._pending = {uri, tries: 0};
        if (!this._socket)
            this._service('start');
        this._say(this._socket ? '' : 'Connecting…');
        this._playPending();
    }

    // Soloist can take a few seconds to start, so keep trying until the chosen song is loaded.
    _playPending() {
        if (!this._pending)
            return;
        const loaded = this._state.item?.uri === this._pending.uri;
        if (loaded && this._state.status === 'playing') {
            this._pending = null;
            this._say('');
            return;
        }
        if (this._pending.tries++ >= 12) {
            this._pending = null;
            this._say(this._socket && !this._loggedIn
                ? 'Pair once: in Spotify on your phone, pick the device “Quick Panel”, then try again.'
                : 'Could not play that song. See: journalctl --user -u soloist');
            return;
        }
        this._connect();
        if (this._loggedIn) {
            if (loaded && this._pending.sent && this._state.status === 'paused') {
                // Loaded but left paused, which happens just after Soloist starts.
                this._send('play');
            } else if (!this._pending.sent || (!loaded && this._pending.tries % 3 === 1)) {
                this._pending.sent = true;
                this._send('activate');
                this._send('play', {uri: this._pending.uri});
            }
            this._send('get_state');
        }
        this._later('play', 1000, () => this._playPending());
    }

    // Connects to a running Soloist; while there is none, looks again every few seconds.
    _connect() {
        if (this._socket || this._connecting)
            return;
        const retry = () => this._later('connect', 3000, () => this._connect());
        let port;
        try {
            const [, contents] = GLib.file_get_contents(PORT_FILE);
            port = parseInt(new TextDecoder().decode(contents), 10);
        } catch {
            retry();
            return;
        }
        this._connecting = true;
        const message = Soup.Message.new('GET', `ws://127.0.0.1:${port}/`);
        this._socketSession.websocket_connect_async(message, null, null, GLib.PRIORITY_DEFAULT, null,
            (session, result) => {
                this._connecting = false;
                let socket;
                try {
                    socket = session.websocket_connect_finish(result);
                } catch {
                    if (!this._destroyed)
                        retry();
                    return;
                }
                if (this._destroyed) {
                    socket.close(Soup.WebsocketCloseCode.NORMAL, null);
                    return;
                }
                this._socket = socket;
                socket.max_incoming_payload_size = 4 * 1024 * 1024;
                socket.connect('message', (_c, _type, bytes) => this._onMessage(bytes));
                socket.connect('closed', () => {
                    this._socket = null;
                    this._loggedIn = false;
                    this._state = {};
                    this._close.hide();
                    this._sync();
                    if (!this._destroyed)
                        retry();
                });
                this._close.show();
                this._send('get_auth_state');
            });
    }

    _send(command, args = {}) {
        if (this._socket?.get_state() === Soup.WebsocketState.OPEN)
            this._socket.send_text(JSON.stringify({type: 'command', command, ...args}));
    }

    _onMessage(bytes) {
        let data;
        try {
            data = JSON.parse(new TextDecoder().decode(bytes.get_data()));
        } catch {
            return;
        }
        switch (data.type) {
        case 'auth_state':
            if (data.logged_in && !this._loggedIn)
                this._send('get_state');
            this._loggedIn = !!data.logged_in;
            return;
        case 'playback_state':
            this._state = {status: data.status, item: data.item, position: data.position};
            break;
        case 'track_changed':
            this._state.item = data.item;
            this._state.position = null;
            this._send('get_state');
            break;
        case 'playback_changed':
            this._state.status = data.status;
            this._send('get_state');
            break;
        case 'position_sync':
            this._state.position = data.position;
            break;
        case 'error':
            console.debug(`spotify-quick: ${data.message}`);
            return;
        default:
            return;
        }
        this._sync();
    }

    _service(action) {
        try {
            Gio.Subprocess.new(['systemctl', '--user', action, 'soloist.service'], Gio.SubprocessFlags.NONE);
        } catch (e) {
            this._say(e.message);
        }
    }

    _sync() {
        const {status, item} = this._state;
        const info = item?.decorations;
        const title = info?.identity?.name;
        const active = !!title && status !== 'idle';
        this._controls.visible = this._now.visible = this._progress.visible = active;
        this.topBar.visible = active;
        // Start moving, or drop the bars flat; a running animation is left alone.
        if (status !== 'playing')
            this._cancelTimer('bars');
        if (!this._timers.has('bars'))
            this._moveBars();
        if (!active) {
            this._stopMarquee();
            return;
        }
        this._title.text = title;
        this._setMarquee(title);
        this._artist.text = (info.creators ?? []).map(c => c.entity?.decorations?.identity?.name ?? c.entity?.name)
            .filter(n => n).join(', ');
        const covers = info.visual_identity?.cover ?? info.parent?.entity?.decorations?.visual_identity?.cover ?? [];
        this._showArt((covers.find(c => c.size === 'default') ?? covers[0])?.url ?? '');
        const icon = status === 'paused' ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';
        this._playButton.child.icon_name = this._topPlay.child.icon_name = icon;
        this._tick();
    }

    _length() {
        return this._state.item?.decorations?.playback?.duration_ms ?? 0;
    }

    // Redraws the progress bar, once a second while the panel is open and a song is playing.
    _tick() {
        this._cancelTimer('tick');
        const length = this._length();
        const {status, position} = this._state;
        if (this._dragging)
            return;
        let ms = position?.position_ms ?? 0;
        if (status === 'playing' && position)
            ms += (Date.now() - position.timestamp_ms) * position.speed;
        ms = Math.max(0, Math.min(ms, length));
        this._updating = true;
        this._bar.value = length ? ms / length : 0;
        this._updating = false;
        this._elapsed.text = time(ms);
        this._duration.text = time(length);
        if (status === 'playing' && this.mapped)
            this._later('tick', 1000, () => this._tick());
    }

    _seek() {
        const length = this._length();
        if (!length)
            return;
        const ms = Math.round(this._bar.value * length);
        this._state.position = {position_ms: ms, timestamp_ms: Date.now(), speed: this._state.position?.speed ?? 1};
        this._elapsed.text = time(ms);
        this._send('seek', {position_ms: ms});
    }

    async _showArt(url) {
        // Some Spotify versions report a cover address that does not load.
        url = url.replace('https://open.spotify.com/image/', 'https://i.scdn.co/image/');
        if (url === this._artUrl)
            return;
        this._artUrl = url;
        this._art.gicon = null;
        const message = url.startsWith('http') ? Soup.Message.new('GET', url) : null;
        if (!message)
            return;
        try {
            const bytes = await new Promise((resolve, reject) => {
                this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (session, result) => {
                    try {
                        resolve(session.send_and_read_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (this._destroyed || url !== this._artUrl)
                return;
            if (message.get_status() !== 200)
                throw new Error(`status ${message.get_status()}`);
            this._art.gicon = Gio.BytesIcon.new(bytes);
        } catch (e) {
            if (!this._destroyed && url === this._artUrl)
                this._artUrl = null; // try again on the next update
            console.debug(`spotify-quick: no cover art: ${e.message}`);
        }
    }

    _quit() {
        this._pending = null;
        this._cancelTimer('play');
        this._expanded = false;
        this._entry.text = '';
        this._search();
        this._service('stop');
    }

    _cleanup() {
        this._destroyed = true;
        this._cancellable?.cancel();
        this._session.abort();
        for (const key of [...this._timers.keys()])
            this._cancelTimer(key);
        this._socket?.close(Soup.WebsocketCloseCode.NORMAL, null);
        this._socketSession.abort();
        this._socket = null;
    }
});

export default class SpotifyQuickExtension extends Extension {
    enable() {
        this._indicator = new SystemIndicator();
        this._indicator.quickSettingsItems.push(new SpotifyPanel());
        const quickSettings = Main.panel.statusArea.quickSettings;
        quickSettings.addExternalIndicator(this._indicator, 2);
        // Just left of the system icons in the top-right corner.
        const {topBar} = this._indicator.quickSettingsItems[0];
        const position = Main.panel._rightBox.get_children().indexOf(quickSettings.container);
        Main.panel.addToStatusArea(this.uuid, topBar, Math.max(position, 0), 'right');
        // Keep the player and search bar at the very bottom of the panel.
        const item = this._indicator.quickSettingsItems[0];
        item.get_parent().set_child_above_sibling(item, null);
    }

    disable() {
        this._indicator.quickSettingsItems.forEach(item => {
            item.topBar.destroy();
            item.destroy();
        });
        this._indicator.destroy();
        this._indicator = null;
    }
}
