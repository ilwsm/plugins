(function () {
    'use strict';

    // Clean player screen for Lampa:
    //  - the bottom panel appears ONLY when the user presses Up or Down; it does not pop up
    //    on open, pause, resume, seek or when the stream is ready again after a jump
    //  - while seeking, a small pill in the top-right corner shows the target time,
    //    the total time, the shift and a thin progress bar
    //  - no big pause icon in the middle of the screen; while paused a small
    //    "Pause" pill is shown in the top-right corner instead
    //  - Settings -> Player -> "Алгоритм перемотки": how the seek step grows while a seek key
    //    is held (smooth growth like Lampa, or three steps like the DLNA player page)
    // Once the panel is open on purpose, the plugin does not touch it.

    // Do not load the plugin twice
    if (window.plugin_no_panel_on_pause) return;
    window.plugin_no_panel_on_pause = true;

    // How long after a pause command the resulting 'pause' event is still
    // treated as a pause requested by the user (ms)
    var COMMAND_WINDOW_MS = 1500;
    // How long the seek pill stays visible after the last seek key press (ms)
    var SEEK_PILL_MS = 1800;
    // "Steps" algorithm, same numbers as the DLNA player page:
    // presses closer than this belong to one streak (ms)
    var STEPS_STREAK_GAP_MS = 900;
    // the jump itself is made this long after the last press (ms)
    var STEPS_COMMIT_MS = 240;

    var state = {
        user_pause_until: 0,   // a 'pause' event before this time was requested by the user
        paused: false,         // paused by the user
        panel_visible: false,  // the panel is open because the user asked for it
        user_open: false,      // same, remembered until the panel closes
        seek_active: false,    // a seek streak is running
        seek_visible: false,   // the seek pill is shown
        seek_base: 0,          // playback position (s) when the streak started
        last_current: 0,       // last known position (s)
        last_duration: 0       // last known duration (s)
    };

    // State of the "steps" seek algorithm
    var steps = {
        streak: 0,             // number of presses in the current streak
        last_press: 0,         // time of the last press
        pending: null,         // target position (s) that has not been jumped to yet
        total: 0,              // shift (s) accumulated in the streak
        commit_timer: null
    };

    // > 0 while code started by an Up/Down key (or a pointer) runs: opening the panel is allowed then
    var allow_depth = 0;

    var Panel = null;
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

    // IPTV has its own use of the panel (channel switching), so it is left alone
    function isIptv() {
        try {
            var data = Lampa.Player.playdata();

            return Boolean(data && data.iptv);
        } catch (e) {}

        return false;
    }

    function panelAllowed() {
        return allow_depth > 0 || state.user_open || isIptv();
    }

    // Lampa shows the panel from inside its own code (open, canplay, play, rewind ...).
    // Such a show is undone right after the current code finishes and before the screen is
    // redrawn, so nothing is painted. It cannot be undone inside the 'visible' event itself,
    // because Lampa sets the panel class again right after the event handlers return.
    function hideSoon() {
        function run() {
            if (Panel.visibleStatus() && !panelAllowed()) Panel.hide();
        }

        if (typeof Promise !== 'undefined') Promise.resolve().then(run);
        else setTimeout(run, 0);
    }

    // Selected seek algorithm: 'original' (Lampa) or 'steps' (DLNA player page)
    function rewindMode() {
        try {
            return Lampa.Storage.field('npp_rewind_mode') === 'steps' ? 'steps' : 'original';
        } catch (e) {}

        return 'original';
    }

    // Base seek step (s) from the Lampa setting "Перемотка"; Lampa never uses less than 5 s
    function baseStep() {
        var value = parseInt(Lampa.Storage.field('player_rewind'), 10);

        return Math.max(5, value || 20);
    }

    function addSettings() {
        if (!Lampa.SettingsApi) return;

        Lampa.SettingsApi.addParam({
            component: 'player',
            param: {
                name: 'npp_rewind_mode',
                type: 'select',
                values: {
                    original: 'Плавный разгон (Lampa)',
                    steps: 'Три ступени'
                },
                default: 'original'
            },
            field: {
                name: 'Алгоритм перемотки',
                description: 'Как растёт шаг, пока держишь кнопку перемотки. ' +
                    'Плавный разгон: +3% за каждое нажатие, без предела. ' +
                    'Три ступени: базовый шаг из пункта «Перемотка», затем ×2 (не меньше 30 с), ' +
                    'затем ×4 (не меньше 60 с), дальше не растёт.'
            }
        });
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

    // Shows the seek pill: target time, total time, shift and progress
    function showSeekPill(current, duration, delta) {
        duration = duration > 0 ? duration : 0;
        current = Math.max(0, duration > 0 ? Math.min(duration, current) : current);

        var percent = duration > 0 ? Math.max(0, Math.min(100, current / duration * 100)) : 0;

        seek_pill.find('.npp-seek__cur').text(fmtTime(current));
        seek_pill.find('.npp-seek__tot').text(duration > 0 ? '/ ' + fmtTime(duration) : '');
        seek_pill.find('.npp-seek__delta').text(fmtDelta(delta));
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

    // Keeps the pill and the "seek in progress" flag alive for SEEK_PILL_MS after a press
    function keepSeekAlive() {
        state.seek_active = true;

        clearTimeout(seek_timer);
        seek_timer = setTimeout(endSeek, SEEK_PILL_MS);
    }

    // "Steps" algorithm: the step is the base step, then x2 (at least 30 s) from the 4th press
    // of a streak, then x4 (at least 60 s) from the 8th. Playback goes on while the key is held;
    // the jump is made shortly after the last press.
    // Returns false when the press cannot be handled here and Lampa has to do it.
    function stepsSeek(forward) {
        var video = Lampa.PlayerVideo.video();
        var duration = video ? video.duration : 0;

        if (!duration || !isFinite(duration)) return false;

        var now = Date.now();

        if (now - steps.last_press < STEPS_STREAK_GAP_MS) {
            steps.streak++;
        } else {
            steps.streak = 1;
            steps.total = 0;
        }

        steps.last_press = now;

        var base = baseStep();
        var step = base;

        if (steps.streak >= 8) step = Math.max(60, base * 4);
        else if (steps.streak >= 4) step = Math.max(30, base * 2);

        var from = steps.pending !== null ? steps.pending : currentPosition();
        var target = from + (forward ? step : -step);

        if (target < 0) target = 0;
        if (target > duration - 1) target = Math.max(0, duration - 1);

        steps.total += target - from;
        steps.pending = target;

        keepSeekAlive();
        showSeekPill(target, duration, steps.total);

        clearTimeout(steps.commit_timer);
        steps.commit_timer = setTimeout(commitSteps, STEPS_COMMIT_MS);

        return true;
    }

    function commitSteps() {
        var target = steps.pending;

        steps.pending = null;

        if (target !== null) Lampa.PlayerVideo.to(target);
    }

    function reset() {
        endSeek();

        clearTimeout(steps.commit_timer);

        steps.pending = null;
        steps.streak = 0;
        steps.total = 0;
        steps.last_press = 0;

        state.user_pause_until = 0;
        state.paused = false;
        state.panel_visible = false;
        state.user_open = false;
        state.last_current = 0;
        state.last_duration = 0;

        render();
    }

    // Replaces object[name] with a version that runs the original with opening allowed
    function allowOpening(object, name) {
        var original = object[name];

        object[name] = function () {
            allow_depth++;

            try {
                return original.apply(this, arguments);
            } finally {
                allow_depth--;
            }
        };
    }

    function init() {
        var Video = Lampa.PlayerVideo;

        Panel = Lampa.PlayerPanel;

        buildUi();
        addSettings();

        // Up and Down keys reach the player through Controller.move(); everything they
        // start (Panel.toggle, Panel.reveal, the skip button ...) may open the panel
        var Controller = Lampa.Controller;
        var original_move = Controller.move;

        Controller.move = function (direction) {
            var opening = direction === 'up' || direction === 'down';

            if (opening) allow_depth++;

            try {
                return original_move.apply(this, arguments);
            } finally {
                if (opening) allow_depth--;
            }
        };

        // Direct callers: IPTV keys and mouse / touch input
        allowOpening(Panel, 'toggle');
        allowOpening(Panel, 'reveal');
        allowOpening(Panel, 'mousemove');

        // Every change of panel visibility is reported through this event
        Panel.listener.follow('visible', function (e) {
            if (e.status) {
                if (panelAllowed()) {
                    state.user_open = true;
                    state.panel_visible = true;
                } else {
                    state.panel_visible = false;
                    hideSoon();
                }
            } else {
                state.user_open = false;
                state.panel_visible = false;
            }

            render();
        });

        state.panel_visible = Panel.visibleStatus();
        state.user_open = state.panel_visible;

        // Remember a pause command, so the 'pause' event it causes counts as a user pause
        function markPause() {
            state.user_pause_until = Date.now() + COMMAND_WINDOW_MS;
        }

        // Toggle (OK / play-pause key): always a user command
        var original_playpause = Video.playpause;

        Video.playpause = function () {
            try {
                var video = Video.video();

                if (video && !video.paused) markPause();
            } catch (e) {}

            return original_playpause.apply(this, arguments);
        };

        // Dedicated pause key: only when the player controller is active,
        // so internal pauses (e.g. while buffering) are not shown as a user pause
        var original_pause = Video.pause;

        Video.pause = function () {
            try {
                var active = Lampa.Controller.enabled();

                if (active && active.name === 'player') markPause();
            } catch (e) {}

            return original_pause.apply(this, arguments);
        };

        // Seeking with the arrow keys
        var original_rewind = Video.rewind;

        Video.rewind = function (forward) {
            try {
                if (Panel.visibleStatus()) {
                    // The user opened the panel on purpose: Lampa's own display and algorithm are used
                    endSeek();
                } else if (rewindMode() === 'steps') {
                    if (stepsSeek(forward)) return;
                } else {
                    if (!state.seek_active) state.seek_base = currentPosition();

                    keepSeekAlive();
                }
            } catch (e) {}

            return original_rewind.apply(this, arguments);
        };

        Video.listener.follow('timeupdate', function (e) {
            state.last_current = e.current || 0;
            state.last_duration = e.duration || 0;
        });

        // Lampa sends this right after a 'timeupdate' that carries the target position
        Video.listener.follow('rewind', function () {
            if (state.seek_active && rewindMode() === 'original') {
                showSeekPill(state.last_current, state.last_duration, state.last_current - state.seek_base);
            }
        });

        Video.listener.follow('play', function () {
            state.paused = false;

            render();
        });

        Video.listener.follow('pause', function () {
            if (Date.now() < state.user_pause_until) {
                state.user_pause_until = 0;
                state.paused = true;
            }
            // Lampa pauses the video itself at every seek step: that is not a user pause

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
