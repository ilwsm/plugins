(function () {
    'use strict';

    // Clean player screen for Lampa:
    //  - no bottom panel when pausing / resuming
    //  - no bottom panel while seeking; a small pill in the top-right corner shows
    //    the target time, the total time, the shift and a thin progress bar instead
    //  - no big pause icon in the middle of the screen; while paused a small
    //    "Pause" pill is shown in the top-right corner instead
    // If the user opens the panel on purpose, the plugin leaves it alone.

    // Do not load the plugin twice
    if (window.plugin_no_panel_on_pause) return;
    window.plugin_no_panel_on_pause = true;

    // How long after a pause/play command the resulting 'play'/'pause' event
    // is still treated as caused by that command (ms)
    var COMMAND_WINDOW_MS = 1500;
    // How long the seek pill stays visible after the last seek key press (ms)
    var SEEK_PILL_MS = 1800;
    // Longest wait for the 'play' event that Lampa fires when a seek ends (ms);
    // it can be late when the stream has to buffer after the jump
    var SEEK_PLAY_WAIT_MS = 15000;

    var state = {
        suppress_until: 0,     // panel must stay hidden for a 'play'/'pause' event before this time
        user_pause_until: 0,   // a 'pause' event before this time was requested by the user
        paused: false,         // paused by the user
        panel_visible: false,
        seek_active: false,    // a seek streak is running (panel was hidden when it started)
        seek_visible: false,   // the seek pill is shown
        seek_base: 0,          // playback position (s) when the streak started
        seek_play_until: 0,    // the 'play' event that ends a seek is expected before this time
        last_current: 0,       // last known position (s)
        last_duration: 0       // last known duration (s)
    };

    var seek_timer = null;
    var seek_pill, pause_pill;

    function fmtTime(sec) {
        if (!isFinite(sec) || sec < 0) sec = 0;

        var s = Math.floor(sec);
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var r = s % 60;
        var mm = (m < 10 ? '0' : '') + m;
        var ss = (r < 10 ? '0' : '') + r;

        return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function fmtDelta(sec) {
        var n = Math.round(sec);
        var sign = n >= 0 ? '+' : '-';
        var abs = Math.abs(n);

        if (abs >= 60) {
            var m = Math.floor(abs / 60);
            var s = abs % 60;

            return sign + m + 'м' + (s ? ' ' + s + 'с' : '');
        }

        return sign + abs + 'с';
    }

    // Playback position (s): taken from the video element, falling back to the last known value
    function currentPosition() {
        try {
            var t = Lampa.PlayerVideo.video().currentTime;

            if (isFinite(t)) return t;
        } catch (e) {}

        return state.last_current;
    }

    function buildUi() {
        $('body').append(
            '<style>' +
            // Hide the big pause icon in the middle of the screen
            '.player-video__paused{display:none !important;}' +
            '.npp-pill{position:absolute;top:1.2em;right:1.5em;z-index:40;padding:0.55em 0.9em;' +
            'border-radius:0.6em;background:rgba(12,16,22,0.78);border:1px solid rgba(255,255,255,0.14);' +
            'color:#f3f7fc;opacity:0;pointer-events:none;transition:opacity 0.16s ease;}' +
            '.npp-pill.npp-visible{opacity:1;}' +
            '.npp-seek{min-width:11em;padding-bottom:0.7em;}' +
            '.npp-seek__top{display:flex;align-items:baseline;justify-content:space-between;}' +
            '.npp-seek__cur{font-size:1.2em;font-weight:700;letter-spacing:0.02em;}' +
            '.npp-seek__tot{font-size:0.9em;color:#9cb0c8;margin-left:0.4em;}' +
            '.npp-seek__delta{margin-left:1em;font-size:1em;font-weight:700;color:#6cc0ff;}' +
            '.npp-seek__bar{margin-top:0.5em;width:100%;height:0.2em;border-radius:0.1em;' +
            'background:rgba(255,255,255,0.22);overflow:hidden;}' +
            '.npp-seek__fill{height:100%;width:0%;background:#58b4ff;}' +
            '.npp-pause{display:flex;align-items:center;font-weight:600;}' +
            '.npp-pause__icon{width:1em;height:1em;margin-right:0.5em;fill:currentColor;}' +
            '</style>'
        );

        seek_pill = $(
            '<div class="npp-pill npp-seek">' +
            '<div class="npp-seek__top">' +
            '<div><span class="npp-seek__cur">00:00</span><span class="npp-seek__tot"></span></div>' +
            '<div class="npp-seek__delta"></div>' +
            '</div>' +
            '<div class="npp-seek__bar"><div class="npp-seek__fill"></div></div>' +
            '</div>'
        );

        pause_pill = $(
            '<div class="npp-pill npp-pause">' +
            '<svg class="npp-pause__icon" viewBox="0 0 24 24" aria-hidden="true">' +
            '<rect x="5" y="3" width="5" height="18" rx="1"></rect>' +
            '<rect x="14" y="3" width="5" height="18" rx="1"></rect>' +
            '</svg>' +
            '<span>Пауза</span>' +
            '</div>'
        );

        // The pills live inside the player element, so they go away together with the player
        Lampa.Player.render().append(seek_pill).append(pause_pill);
    }

    function render() {
        seek_pill.toggleClass('npp-visible', state.seek_visible);
        pause_pill.toggleClass('npp-visible', !state.seek_visible && state.paused && !state.panel_visible);
    }

    function showSeekPill() {
        var duration = state.last_duration > 0 ? state.last_duration : 0;
        var current = Math.max(0, duration > 0 ? Math.min(duration, state.last_current) : state.last_current);
        var percent = duration > 0 ? Math.max(0, Math.min(100, current / duration * 100)) : 0;

        seek_pill.find('.npp-seek__cur').text(fmtTime(current));
        seek_pill.find('.npp-seek__tot').text(duration > 0 ? '/ ' + fmtTime(duration) : '');
        seek_pill.find('.npp-seek__delta').text(fmtDelta(current - state.seek_base));
        seek_pill.find('.npp-seek__fill').css('width', percent.toFixed(2) + '%');

        state.seek_visible = true;
        render();
    }

    function endSeek() {
        clearTimeout(seek_timer);

        state.seek_active = false;
        state.seek_visible = false;

        render();
    }

    function reset() {
        endSeek();

        state.suppress_until = 0;
        state.user_pause_until = 0;
        state.seek_play_until = 0;
        state.paused = false;
        state.last_current = 0;
        state.last_duration = 0;

        render();
    }

    function init() {
        var Video = Lampa.PlayerVideo;
        var Panel = Lampa.PlayerPanel;

        buildUi();

        state.panel_visible = Panel.visibleStatus();

        // Remember a pause/play command. The panel is only suppressed when it is hidden,
        // so a panel the user opened (and its own play button) is left alone.
        function markCommand(will_pause) {
            var now = Date.now();

            if (!Panel.visibleStatus()) state.suppress_until = now + COMMAND_WINDOW_MS;
            if (will_pause) state.user_pause_until = now + COMMAND_WINDOW_MS;
        }

        // Toggle (OK / play-pause key): always a user command
        var original_playpause = Video.playpause;

        Video.playpause = function () {
            try {
                var video = Video.video();

                markCommand(Boolean(video && !video.paused));
            } catch (e) {}

            return original_playpause.apply(this, arguments);
        };

        // Dedicated play / pause keys: only when the player controller is active,
        // so internal calls (e.g. end of buffering) are not affected
        ['play', 'pause'].forEach(function (name) {
            var original = Video[name];

            Video[name] = function () {
                try {
                    var active = Lampa.Controller.enabled();

                    if (active && active.name === 'player') markCommand(name === 'pause');
                } catch (e) {}

                return original.apply(this, arguments);
            };
        });

        // Seeking with the arrow keys
        var original_rewind = Video.rewind;

        Video.rewind = function () {
            try {
                if (Panel.visibleStatus()) {
                    // The user opened the panel on purpose: do not interfere
                    endSeek();
                } else {
                    if (!state.seek_active) {
                        state.seek_active = true;
                        state.seek_base = currentPosition();
                    }

                    state.seek_play_until = Date.now() + SEEK_PLAY_WAIT_MS;

                    clearTimeout(seek_timer);
                    seek_timer = setTimeout(endSeek, SEEK_PILL_MS);
                }
            } catch (e) {}

            return original_rewind.apply(this, arguments);
        };

        // Lampa's own handlers are registered earlier, so they show the panel first;
        // the handlers below hide it again in the same tick and nothing is painted.
        Video.listener.follow('timeupdate', function (e) {
            state.last_current = e.current || 0;
            state.last_duration = e.duration || 0;
        });

        Video.listener.follow('rewind', function () {
            if (!state.seek_active) return;

            Panel.hide();
            showSeekPill();
        });

        Video.listener.follow('play', function () {
            var now = Date.now();

            state.paused = false;

            if (now < state.suppress_until || now < state.seek_play_until) {
                state.suppress_until = 0;
                state.seek_play_until = 0;

                Panel.hide();
            }

            render();
        });

        Video.listener.follow('pause', function () {
            var now = Date.now();

            // Lampa pauses the video itself at every seek step: that is not a user pause
            if (state.seek_active) return;

            if (now < state.suppress_until) {
                state.suppress_until = 0;

                Panel.hide();
            }

            if (now < state.user_pause_until) {
                state.user_pause_until = 0;
                state.paused = true;
            }

            render();
        });

        Panel.listener.follow('visible', function (e) {
            state.panel_visible = Boolean(e.status);

            render();
        });

        // New or closed playback: forget everything and hide the pills
        Lampa.Player.listener.follow('start,destroy', reset);
    }

    if (window.appready) init();
    else {
        Lampa.Listener.follow('app', function (e) {
            if (e.type == 'ready') init();
        });
    }
})();
