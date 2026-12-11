import { ClockSync } from "../sync/clock_sync";
import { Suppression } from "../sync/suppression";
import { Reconcile } from "../sync/reconcile";
import * as YouTubePlayer from "../players/youtube";
import * as VimeoPlayer from "../players/vimeo";
import * as TwitchPlayer from "../players/twitch";
import * as DirectPlayer from "../players/direct";
import * as ExtensionPlayer from "../players/extension";
import { handleYTError } from "../players/youtube_error";
import { loadYouTubeAPI } from "../lib/youtube_loader";
import * as SponsorBlock from "../sponsor_block";
import { showToast, showSkipToast } from "../ui/toasts";
import { showQueueFinished } from "../ui/queue_finished";
import { LV_EVT } from "../sync/event_names";

// 2 Hz so SyncDecision can act on a fresh post-seek drift sample
// within ~500 ms instead of waiting a full second. Cost is one extra
// WebSocket message per second per peer — negligible.
const DRIFT_REPORT_INTERVAL_MS = 500;
const PAUSE_ON_LOAD_POLL_MS = 100;
const PAUSE_ON_LOAD_MAX_ATTEMPTS = 10;
const VIDEO_CHANGE_RETRY_1_MS = 1000;
const VIDEO_CHANGE_RETRY_2_MS = 3000;
const LIVE_DETECTION_INTERVAL_MS = 3000;
// The provider's playable edge can lag its reported stream duration.
const YOUTUBE_LIVE_TOLERANCE_SECONDS = 12;
const PLAYER_STARTUP_TIMEOUT_MS = 10000;
// How long after we set a rate ourselves to treat incoming rate-change
// events as our own echo. Generous because YouTube reports the change
// asynchronously, and a snapped value arrives looking like a user pick.
const RATE_ECHO_QUIET_MS = 1500;
// YouTube's speed slider fires an event per step while dragging; only the
// value it lands on is worth telling the room about.
const RATE_BROADCAST_DEBOUNCE_MS = 400;

const VideoPlayer = {
  mounted() {
    // Warm up playback BEFORE anything else so the network requests are
    // in flight while the rest of mount runs. The first video otherwise
    // pays a full cold-start tax — DNS + TLS to YouTube's hosts and a
    // fetch of iframe_api → www-widgetapi.js → base.js — all serially,
    // ~1-1.5 s of dead time before the player can even fire onReady.
    // Scoped to the room (this hook) rather than the global layout so the
    // landing page never opens connections to YouTube.
    this._warmUpPlayback();

    this.player = null;
    this.clockSync = new ClockSync((event, payload) =>
      this.pushEvent(event, payload)
    );
    this.suppression = new Suppression();
    this._playerSettled = true;
    this.reconcile = new Reconcile({
      getCurrentTime: () => this._getCurrentTime(),
      getPlaybackRate: () => this._roomRate ?? 1,
      // Reconcile-initiated seeks are *corrective* — they shouldn't echo
      // back to peers as new sync events, and on iOS the seek causes a
      // PAUSED → BUFFERING → PLAYING flicker that, unsuppressed, would
      // push :sync_pause to the room and pause everyone. Suppress before
      // the seek so the resulting state-change burst is swallowed.
      seekTo: (t) => {
        this.suppression.suppress("playing");
        this._seekTo(t);
      },
    });

    this.sourceType = null;
    this.sourceId = null;
    this.bufferedState = null;
    this.isReady = false;
    this.userId = null;
    this.lastKnownPosition = 0;
    this.seekDetectorInterval = null;
    this.stateCheckInterval = null;
    this.expectedPlayState = null; // "playing" or "paused"
    // Throttle for the bottom-right "Re-syncing…" pill while paused —
    // shown once per pause session, then suppressed so cascading
    // sync seeks don't produce a flickering repeat. Reset on each
    // transition (in either direction) involving the paused state.
    this._pausedSyncPillShown = false;
    // Seek-latency measurement. _seekIssuedAt is set the moment a sync
    // seek command is dispatched to the player; _lastObservedL captures
    // the time-to-PLAYING delta and is reported in the next drift
    // report (server uses it as the overshoot for future seeks).
    this._seekIssuedAt = 0;
    this._lastObservedL = 0;
    // Canonical room playback speed (server-authoritative). Applied to the
    // player on load and whenever `sync:rate` arrives. Reset to 1× on each
    // video change. `_onYTPlaybackRateChange` compares against this to tell
    // a real user change (broadcast it) from the echo of one we applied.
    this._roomRate = 1.0;
    // The rate we last handed to the player (post-snap) and when. Together
    // they let `_onYTPlaybackRateChange` recognize our own echo.
    this._appliedRate = 1.0;
    this._appliedRateAt = 0;
    this._rateBroadcastTimer = null;
    // Per-browser YouTube volume preference (NOT synced). Polled because
    // the YT IFrame API has no volume-change event.
    this._ytVolumePollInterval = null;
    this._lastPersistedVolume = null;
    this.sponsorSegments = [];
    this.sponsorCheckInterval = null;
    this.sbSettings = {};
    this._lastSponsorData = null;

    // Listen for YouTube embed iframe signaling it's ready for segments
    this._embedReadyHandler = (e) => {
      if (e.data?.type === LV_EVT.PW_EMBED_READY) {
        this._sendSegmentsToEmbed();
      }
    };
    window.addEventListener("message", this._embedReadyHandler);

    // Close external player window on page unload/refresh. Same COOP
    // caveat as _onVideoChange — don't gate on .closed.
    this._unloadHandler = () => {
      // A deploy refresh keeps the extension's external playback alive; the
      // reloaded room will reconnect with the same guest and tab identity.
      if (this._deploymentReload) return;
      if (window._byobPlayerWindow) {
        try { window._byobPlayerWindow.close(); } catch (_) {}
      }
    };
    window.addEventListener("beforeunload", this._unloadHandler);

    // Report tab visibility to the server. A backgrounded tab's
    // setInterval/timeout cadence is throttled by the browser (drift
    // report, reconcile tick, state-check all slow to ~1 Hz or worse),
    // so its drift measurements go stale and its player can't promptly
    // act on a seek command. The server uses this flag to EXCLUDE hidden
    // tabs from the ready-check quorum (so one backgrounded peer doesn't
    // stall everyone's start), from server-driven seek commands (don't
    // force-resync a tab nobody's looking at), and from room-clock
    // consensus (a frozen tab must not drag the canonical reference and
    // make every other peer hitch). Fire on every change AND once now —
    // a tab opened in the background (cmd-click) is hidden at mount.
    this._lastReportedHidden = null;
    this._visibilityHandler = () => this._reportVisibility();
    document.addEventListener("visibilitychange", this._visibilityHandler);
    this._reportVisibility();

    // Listen for server events
    this.handleEvent(LV_EVT.SYNC_STATE, (state) => this._onSyncState(state));
    this.handleEvent(LV_EVT.SYNC_PLAY, (data) => this._onSyncPlay(data));
    this.handleEvent(LV_EVT.SYNC_PAUSE, (data) => this._onSyncPause(data));
    this.handleEvent(LV_EVT.SYNC_PONG, (data) => this.clockSync.handlePong(data));
    this.handleEvent(LV_EVT.SYNC_CORRECTION, (data) => this._onSyncCorrection(data));
    this.handleEvent(LV_EVT.SYNC_RATE, (data) => this._onSyncRate(data));
    this.handleEvent(LV_EVT.SYNC_HEARTBEAT, (data) => this._onSyncHeartbeat(data));
    this.handleEvent(LV_EVT.SYNC_ROOM_TOLERANCE, (data) => {
      // Server-driven model: room consensus is informational only. The
      // server already used these values to make seek decisions and
      // included them in `sync:client_stats` for panel display. Kept as
      // a no-op shim in case Reconcile gains a use for it later.
      this.reconcile.setRoomTolerance?.({
        jitter: data?.room_jitter_ms || 0,
        maxDrift: data?.room_max_drift_ms || 0,
      });
    });

    // Server-authoritative seek: when the server's SyncDecision module
    // determines this client needs to seek, it pushes this command with
    // a pre-computed target (already includes learned_L overshoot).
    // Reconcile just executes it.
    //
    // L_processing measurement: timestamp the moment we tell the player
    // to seek; on the next PLAYING transition compute the elapsed time
    // and stash it for the next drift report. The server uses that
    // observed L directly as the next overshoot — no post-seek-window
    // inference, no observation-pending bookkeeping.
    this.handleEvent(LV_EVT.SYNC_SEEK_COMMAND, (data) => {
      if (!this.player || !this.isReady || this._isLive) return;
      // Suppress player events during the seek so the iOS PAUSED →
      // BUFFERING → PLAYING flicker doesn't broadcast spurious sync
      // events to the room.
      this.suppression.suppress("playing");
      this._seekIssuedAt = performance.now();
      this._showSyncingOverlay("Syncing…");
      this.reconcile.executeSeek?.(data?.position || 0, data?.server_time, this.expectedPlayState);
    });
    this.handleEvent(LV_EVT.SYNC_AUTOPLAY_COUNTDOWN, (data) => this._onAutoplayCountdown(data));
    this.handleEvent(LV_EVT.SYNC_AUTOPLAY_CANCELLED, () => this._hideAutoplayCountdown());
    this.handleEvent(LV_EVT.SPONSOR_SEGMENTS, (data) => this._onSponsorSegments(data));
    this.handleEvent(LV_EVT.EXT_PLAYER_STATE, (data) => this._onExtPlayerState(data));
    this.handleEvent(LV_EVT.EXT_MEDIA_INFO, (data) => this._onExtMediaInfo(data));
    this.handleEvent(LV_EVT.READY_COUNT, (data) => this._onReadyCount(data));
    this.handleEvent("ext:token", (data) => {
      // The authoritative extension auth token + user_id, pushed
      // AFTER the WS render so it has the full `user_id` (session +
      // tab_id) which the dead-render `data-token` attribute can't
      // get to (phx-update="ignore" on the wrapper). Stash on the
      // hook and stamp onto the player div as data-byob-token so
      // every byob → BG postMessage sees the live value.
      //
      // Also flag the document with `data-byob-token-fresh="1"`
      // so the extension's content script can wait for the
      // post-WS-render token before pushing its first
      // BYOB_REQUEST_TAB_RESYNC. Without that gate the content
      // script can read the stale dead-render token at
      // document_idle and send it to the BG, which then joins
      // the channel with an owner_user_id that doesn't match any
      // LV peer → activity log gets one "ExtensionUser joined"
      // entry before propagation heals the rest.
      this._byobToken = data.token;
      this._byobUserId = data.user_id;
      if (this.el) {
        this.el.dataset.token = data.token;
        this.el.dataset.userId = data.user_id;
      }
      try {
        document.documentElement.setAttribute("data-byob-token-fresh", "1");
      } catch (_) {}
    });
    this.handleEvent(LV_EVT.SB_SETTINGS, (data) => {
      this.sbSettings = data;
      this._applySponsorSettingsFull();
    });
    this.handleEvent(LV_EVT.VIDEO_CHANGE, (data) => this._onVideoChange(data));
    this.handleEvent(LV_EVT.QUEUE_ENDED, () => this._onQueueEnded());
    this.handleEvent(LV_EVT.LIVE_STATUS, (data) => this._onServerLiveStatus(data));
    this.handleEvent(LV_EVT.MEDIA_METADATA, (data) => {
      if (data.title) this._lastTitle = data.title;
      if (data.thumbnail_url) this._lastThumb = data.thumbnail_url;
    });
    this.handleEvent(LV_EVT.TOAST, (data) => showToast(data.text));

    // Size the player to fit viewport: cap height so aspect-ratio shrinks width
    this._sizePlayer();
    this._resizeHandler = () => this._sizePlayer();
    window.addEventListener("resize", this._resizeHandler);

    // Report drift + observed L on a regular cadence so the panel
    // and SyncDecision have fresh data. The same helper is also
    // invoked immediately on seek-land (see _pushDriftReport callers
    // in _onPlayerStateChange) so server-driven cascades don't have
    // to wait for the next 500 ms tick.
    this._driftReportInterval = setInterval(
      () => this._pushDriftReport(),
      DRIFT_REPORT_INTERVAL_MS
    );

    // Auto-detect live vs VOD. The URL parser sets is_live on a
    // best-effort basis (youtube.com/live/<id>, twitch.tv/<channel>),
    // but most live broadcasts live under /watch?v=<id> too — and
    // a live stream eventually ends and becomes a VOD. Sample
    // getDuration() over time: live duration grows at ~wall-clock
    // rate, VOD duration is stable. Bidirectional: when a live
    // stream stops growing we flip back so the queue's
    // ended-detection re-engages.
    this._liveDetectionInterval = setInterval(() => this._sampleLiveStatus(), LIVE_DETECTION_INTERVAL_MS);
  },

  reconnected() {
    // LiveView reconnected — server may have lost state (e.g. after a deploy
    // the room GenServer reloads from SQLite with play_state=:paused and a
    // possibly stale current_time, up to 30 s old).
    //
    // Reset clock sync to re-calibrate, then push our current local state so
    // the server can heal BEFORE it starts broadcasting heartbeats that would
    // pull us backward. v3.4.17's :play handler only updates current_time on
    // a real state transition, so this is safe: if the server already has
    // accurate state (didn't restart), the echo is harmless.
    this.clockSync.stop();
    this.clockSync = new ClockSync((event, payload) =>
      this.pushEvent(event, payload)
    );
    // Kick off the probe burst + maintenance immediately rather than
    // waiting for the server's mount-time SYNC_STATE push to arrive.
    // After a deploy that round-trip can stall by several seconds, and
    // until clockSync.isReady() flips back true the drift-report
    // interval (mounted()) early-returns — which makes this client
    // disappear from other peers' Stats-for-nerds Connected clients
    // panel for the duration of the gap. Fire-and-forget; if
    // _onSyncState lands later it'll re-call start() harmlessly (a
    // second burst overlays this one and the existing ready flag
    // stays true throughout).
    this.clockSync.start();
    this.clockSync.maintainSync();

    // Workers retain the canonical playback state across restarts. Replaying
    // local controls here could undo another viewer's pause while we were away.
    if (this.serverAuthoritativeReconnect) return;

    if (this.player && this.isReady) {
      const localState = this.player.getState?.();
      const position = this.player.getCurrentTime?.();
      if (typeof position === "number" && !isNaN(position)) {
        if (localState === "playing") {
          this.pushEvent(LV_EVT.EV_VIDEO_PLAY, { position });
        } else if (localState === "paused") {
          this.pushEvent(LV_EVT.EV_VIDEO_PAUSE, { position });
        }
      }
    }
  },

  destroyed() {
    window.__byobPlaying = false;
    this._hideAutoplayCountdown();
    this._hideSyncingOverlay();
    this._hideLiveResync();
    this.reconcile.stop();
    clearTimeout(this._startupRecoveryTimer);
    clearTimeout(this._playRetryTimer);
    this._loadGeneration = (this._loadGeneration || 0) + 1;
    this._playRetryGeneration = (this._playRetryGeneration || 0) + 1;
    this.suppression.destroy();
    this.clockSync.stop();
    if (this.seekDetectorInterval) clearInterval(this.seekDetectorInterval);
    if (this.stateCheckInterval) clearInterval(this.stateCheckInterval);
    if (this.sponsorCheckInterval) clearInterval(this.sponsorCheckInterval);
    if (this._driftReportInterval) clearInterval(this._driftReportInterval);
    if (this._liveDetectionInterval) clearInterval(this._liveDetectionInterval);
    if (this._extPollInterval) clearInterval(this._extPollInterval);
    if (this._extBtnPoll) clearInterval(this._extBtnPoll);
    if (this._loadingWatchdog) clearInterval(this._loadingWatchdog);
    if (this._ytVolumePollInterval) clearInterval(this._ytVolumePollInterval);
    if (this._rateBroadcastTimer) clearTimeout(this._rateBroadcastTimer);
    if (this._embedReadyHandler) window.removeEventListener("message", this._embedReadyHandler);
    if (this._unloadHandler) window.removeEventListener("beforeunload", this._unloadHandler);
    if (this._visibilityHandler) document.removeEventListener("visibilitychange", this._visibilityHandler);
    if (this._resizeHandler) window.removeEventListener("resize", this._resizeHandler);
    this._unloadHandler?.();
    if (this.player && this.player.destroy) {
      this.player.destroy();
    }
  },

  // Two-step join: buffer state, clock sync, then apply
  async _onSyncState(state) {
    if (state.user_id) this.userId = state.user_id;
    // Canonical speed from the snapshot — applied to the player in its
    // onReady once it loads (a fresh join mid-video at 1.5× lands at 1.5×).
    if (typeof state.playback_rate === "number") {
      this._roomRate = state.playback_rate;
    }
    this.bufferedState = state;
    await this.clockSync.start();
    this.clockSync.maintainSync();
    this._applyBufferedState();
  },

  _applyBufferedState() {
    const state = this.bufferedState;
    if (!state) return;
    this.bufferedState = null;

    if (state.queue && state.queue.length > 0 && state.current_index != null) {
      const item = state.queue[state.current_index];
      if (item) {
        // Set _pendingState BEFORE _loadVideo so the shouldPlay check inside
        // _loadVideo sees the correct play_state ("playing"). Otherwise the
        // YouTube embed URL ends up with autoplay=0 on a fresh mount, which
        // can leave the player paused at 0 after the subsequent seek.
        this._pendingState = state;
        this._loadVideo(item.source_type, item.source_id, item.url, item);
      }
    }
  },

  _applyPendingState() {
    const state = this._pendingState;
    if (!state) return;
    this._pendingState = null;

    if (state.play_state === "playing") {
      const elapsed =
        (this.clockSync.serverNow() - state.server_time) / 1000;
      const position = state.current_time + elapsed * this._roomRate;
      this.expectedPlayState = "playing";
      this.suppression.suppress("playing");
      // Live streams use the provider's edge, not the room's VOD clock.
      // The seek detector waits for YouTube to expose a playable timeline.
      if (!this._isLive) {
        this._seekTo(position);
        // Show "Joining…" overlay during the initial seek + the
        // server's adaptive-L-learning second seek (roughly 2-3 s).
        // It auto-hides once the player transitions to playing or
        // the safety timer fires.
        this._showSyncingOverlay("Joining…");
      }
      this._play();
      if (!this._isLive) {
        this.reconcile.setServerState(
          state.current_time,
          state.server_time,
          this.clockSync
        );
        this.reconcile.pauseFor(2000);
        this.reconcile.start();
      }

      this._retryPlayOrShowOverlay(position);
    } else if (state.play_state === "paused") {
      // If this tab has never received a user gesture, the YouTube embed
      // often renders as a frozen black rectangle that ignores clicks
      // on its own controls (browser autoplay policy + iframe quirks).
      // Preempt that by showing our own overlay; one click activates the
      // tab so the later sync:play can actually start playback.
      this._maybeShowReadyOverlay(state.current_time);
      // Pill while we wait for the player to load + the server's
      // ready-then-play hold to release. Hides on first PLAYING; safety
      // timer (5 s) covers the long-paused-room case so it doesn't
      // sit forever. Reset the per-pause-session throttle first so a
      // stale flag doesn't suppress this fresh "Loading…" show.
      this._pausedSyncPillShown = false;
      this._showSyncingOverlay("Loading…");
      this.expectedPlayState = "paused";
      this.suppression.suppress("paused");
      if (this.sourceType === "youtube" && this.player?.loadVideoById) {
        // Load fully (not cue) so the video is ready to play instantly on resume.
        // _loadingPaused flag tells _onPlayerStateChange to swallow the pause event
        // once the load completes, rather than echoing it to the server.
        this._loadingPaused = true;
        const load = { videoId: this.sourceId };
        if (!this._isLive) load.startSeconds = state.current_time;
        this.player.loadVideoById(load);
        // A late pause from preloading must not undo a room resume.
        const generation = this._loadGeneration;
        const pauseOnLoad = () => {
          if (generation !== this._loadGeneration || this.expectedPlayState !== "paused") return;
          const s = this.player?.getState?.();
          if (s === "playing" || s === "buffering") {
            this._pause();
            return;
          }
          if (this._loadPauseAttempts < PAUSE_ON_LOAD_MAX_ATTEMPTS) {
            this._loadPauseAttempts = (this._loadPauseAttempts || 0) + 1;
            setTimeout(pauseOnLoad, PAUSE_ON_LOAD_POLL_MS);
          }
        };
        this._loadPauseAttempts = 0;
        setTimeout(pauseOnLoad, PAUSE_ON_LOAD_POLL_MS);
      } else {
        this._seekTo(state.current_time);
      }
    }
  },

  async _loadVideo(sourceType, sourceId, url, mediaItem) {
    const generation = this._loadGeneration = (this._loadGeneration || 0) + 1;
    clearTimeout(this._startupRecoveryTimer);
    clearTimeout(this._playRetryTimer);
    this._playRetryGeneration = (this._playRetryGeneration || 0) + 1;
    this._playerSettled = false;
    this._loadingPaused = false;
    this._programmaticSeek = null;
    this._endedFired = false;
    this._endedAt = null;
    this.sourceType = sourceType;
    this.sourceId = sourceId;
    // Live content (YT live, Twitch) skips time-based sync — drift
    // reports, reconcile loop, seek-event push, and ended detection
    // are all gated on this flag downstream. The URL parser seeds
    // this; runtime auto-detection (_sampleLiveStatus) confirms or
    // overrides it from the player's actual duration behavior.
    this._isLive = !!mediaItem?.is_live;
    if (this._isLive) this.reconcile.stop();
    this._lastDurationSample = null;
    this._youtubeLiveConfirmed = false;
    this._youtubeLiveJoined = false;
    this._hideLiveResync();
    // Tracking the playing item by its server-assigned id (rather
    // than queue index) lets a stale `:ended` from a backgrounded
    // tab whose tick fired post-advance be rejected by the server.
    // current_index is always 0 server-side after each advance,
    // so the previous index-based check accepted any :ended whose
    // pending_advance ref slot was empty.
    this._currentItemId = mediaItem?.id || null;
    // Reset the per-item "have we sent video:loaded yet" flag — used
    // by _signalLoaded to avoid double-pushing for the same item.
    this._loadedReportedFor = null;
    this._lastTitle = mediaItem?.title || url;
    this._lastThumb = mediaItem?.thumbnail_url ||
      (sourceType === "youtube" && sourceId ? `https://img.youtube.com/vi/${sourceId}/hqdefault.jpg` : null);
    this._embedBlocked = false;
    // Cover the load window (5-8 s during the server-side ready-check
    // handshake) with a thumbnail-backed spinner so the user doesn't
    // see a black screen. Skip for extension placeholder (isPlaceholder
    // guard inside _showLoadingOverlay). Hide is wired in
    // _onPlayerStateChange when _playerSettled first flips true.
    this._showLoadingOverlay(this._lastThumb);
    if (sourceType !== "extension_required") {
      // onReady may never arrive. Recovery must not depend on the provider
      // initializing successfully, or a black iframe can strand this guest.
      this._startupRecoveryTimer = setTimeout(() => {
        if (generation !== this._loadGeneration || this._embedBlocked) return;
        if (!this.isReady || (this.expectedPlayState === "playing" && this.player?.getState?.() !== "playing")) {
          this._showClickToPlay(this._expectedPlaybackPosition(0));
        }
      }, PLAYER_STARTUP_TIMEOUT_MS);
    }
    if (this._extPollInterval) { clearInterval(this._extPollInterval); this._extPollInterval = null; }
    if (this._extBtnPoll) { clearInterval(this._extBtnPoll); this._extBtnPoll = null; }
    // Structural offset is a property of the current player pipeline. A new
    // source can mean different latency; let it re-learn from scratch.
    this.reconcile.resetOffset();

    const pending = this._pendingState;
    const shouldPlay = pending?.play_state === "playing";

    // Compute where to start playback. Using YouTube's `start` playerVar avoids
    // the load-at-0-then-seek flash (and keeps the correct position even if
    // the post-load seek is swallowed by autoplay blocking).
    let startSeconds = 0;
    if (pending && !(sourceType === "youtube" && this._isLive) && this.clockSync?.isReady?.()) {
      const elapsed = pending.play_state === "playing"
        ? (this.clockSync.serverNow() - pending.server_time) / 1000
        : 0;
      startSeconds = Math.max(0, (pending.current_time || 0) + elapsed * this._roomRate);
    }

    // Diagnostic — surface the computed start so we can see in the console
    // whether the server is handing us a stale current_time after a deploy.
    console.debug("[byob] _loadVideo", {
      sourceType,
      shouldPlay,
      startSeconds,
      pending_current_time: pending?.current_time,
      pending_server_time: pending?.server_time,
      clockSync_ready: this.clockSync?.isReady?.(),
      clockSync_offset: this.clockSync?.offset,
    });

    try {
      if (sourceType === "youtube") {
        await this._loadYouTube(sourceId, shouldPlay, startSeconds);
      } else if (sourceType === "vimeo") {
        await this._loadVimeo(sourceId, shouldPlay, startSeconds);
      } else if (sourceType === "twitch") {
        await this._loadTwitch(sourceId, !!mediaItem?.is_live, shouldPlay, startSeconds);
      } else if (sourceType === "direct_url") {
        this._loadDirectUrl(url);
      } else {
        this._loadExtension(mediaItem, url);
      }
    } catch {
      if (generation !== this._loadGeneration) return;
      this.isReady = false;
      this._showClickToPlay(this._expectedPlaybackPosition(startSeconds));
    }
  },

  async _loadYouTube(videoId, shouldPlay, startSeconds = 0) {
    // Can we reuse the existing YouTube player?
    const canReuse = this.player && this.player.loadVideoById && this.sourceType === "youtube";

    const callbacks = {
      onReady: (player) => {
        // Assign synchronously so _applyPendingState's seek/play call find the
        // player. Previously `this.player` was only set after the awaited
        // `create()` resolved — which happens AFTER this callback fires —
        // leaving the initial seek as a no-op.
        if (player) this.player = player;
        this.isReady = true;
        this._signalLoaded();
        this._applyPendingState();
        this._startSeekDetector();
        this._retrySponsorBar();
        // Restore the user's saved volume, enforce the room's current
        // speed (1× unless a late join landed mid-video), and start
        // watching for native volume changes to persist.
        this._applyYtVolumePref();
        this._applyRoomRate();
        this._startYtVolumePoll();
      },
      onLoadStart: () => {
        this.isReady = false;
        this._endedFired = false;
        this._endedAt = null;
        this._endStallTicks = 0;
        this._endStallLastPos = 0;
      },
      onStateChange: (stateName) => {
        this._onPlayerStateChange(stateName);
      },
      onBuffering: () => {
        this.reconcile.pauseFor(2000);
        this._onPlayerStateChange("buffering");
      },
      onError: (event) => {
        this._onYTError(event);
      },
      onPlaybackRateChange: (rate) => this._onYTPlaybackRateChange(rate),
    };

    if (canReuse) {
      // Reuse path: the raw YT player is inside our wrapper
      const rawPlayer = this.player.raw;
      this.player = await YouTubePlayer.create(this.el, callbacks, {
        videoId,
        shouldPlay,
        startSeconds,
        reuse: rawPlayer,
      });
    } else {
      // Fresh creation: destroy old player first
      if (this.player && this.player.destroy) {
        this.player.destroy();
      }
      this.isReady = false;

      this.player = await YouTubePlayer.create(this.el, callbacks, {
        videoId,
        shouldPlay,
        startSeconds,
        reuse: null,
      });
    }
  },

  async _loadVimeo(videoId, shouldPlay, startSeconds = 0) {
    // Destroy existing player if switching source types
    if (this.player && this.player.destroy) {
      try { this.player.destroy(); } catch (_) {}
    }
    this.player = null;
    this.isReady = false;

    const callbacks = {
      onReady: (player) => {
        if (player) this.player = player;
        this.isReady = true;
        this._signalLoaded();
        this._applyPendingState();
        this._startSeekDetector();
      },
      onStateChange: (name) => this._onPlayerStateChange(name),
      onLoadStart: () => {},
    };

    this.player = await VimeoPlayer.create(this.el, callbacks, {
      videoId,
      shouldPlay,
      startSeconds,
    });
  },

  async _loadTwitch(sourceId, isLive, shouldPlay, startSeconds = 0) {
    // Destroy existing player if switching source types
    if (this.player && this.player.destroy) {
      try { this.player.destroy(); } catch (_) {}
    }
    this.player = null;
    this.isReady = false;
    this._isLive = isLive;

    const callbacks = {
      onReady: (player) => {
        if (player) this.player = player;
        this.isReady = true;
        this._signalLoaded();
        this._applyPendingState();
        if (!isLive) this._startSeekDetector();
      },
      onStateChange: (name) => this._onPlayerStateChange(name),
      onLoadStart: () => {},
    };

    this.player = await TwitchPlayer.create(this.el, callbacks, {
      sourceId,
      isLive,
      shouldPlay,
      startSeconds,
    });
  },

  _loadDirectUrl(url) {
    // Clear existing player
    if (this.player && this.player.destroy) {
      try { this.player.destroy(); } catch (_) {}
    }
    this.player = null;
    this.isReady = false;

    const callbacks = {
      onReady: () => {
        this.isReady = true;
        this._signalLoaded();
        this._applyPendingState();
        this._startSeekDetector();
        this._applyRoomRate();
      },
      onStateChange: (stateName, programmatic = false) => {
        if (stateName === "playing") {
          this.el.querySelector(".byob-click-to-play")?.remove();
          this.el.querySelector(".byob-join-ready")?.remove();
        }
        // Direct controls have exact event ownership; a time window also
        // swallows a real resume immediately after a remote pause.
        if (programmatic) { this.suppression.shouldSuppress?.(stateName); return; }
        if (stateName === "playing") {
          this.expectedPlayState = "playing";
          const position = this.player.getCurrentTime();
          this.pushEvent(LV_EVT.EV_VIDEO_PLAY, { position });
          const serverTime = this.clockSync.serverNow();
          this.reconcile.setServerState(position, serverTime, this.clockSync);
          this.reconcile.pauseFor(1000);
          this.reconcile.start();
        } else if (stateName === "paused") {
          this.expectedPlayState = "paused";
          const position = this.player.getCurrentTime();
          this.pushEvent(LV_EVT.EV_VIDEO_PAUSE, { position });
          this.reconcile.stop();
        } else if (stateName === "ended") {
          this.expectedPlayState = null;
          this.reconcile.stop();
          if (this._currentItemId) {
            this.pushEvent(LV_EVT.EV_VIDEO_ENDED, { item_id: this._currentItemId });
          }
        }
      },
      onPlaybackRateChange: (rate) => {
        // Native controls report exact rates; canonical applications are echoes.
        if (Math.abs(rate - (this._roomRate ?? 1)) < 0.001) return;
        this._roomRate = rate;
        this.pushEvent(LV_EVT.EV_VIDEO_RATE, { rate });
      },
      onProgrammaticSeeked: (elapsed) => {
        // Zero is the wire protocol's missing-observation sentinel. Preserve
        // sub-millisecond completions as the smallest positive millisecond.
        this._lastObservedL = Math.max(1, elapsed);
      },
      onSeeked: (currentTime) => {
        this.pushEvent(LV_EVT.EV_VIDEO_SEEK, { position: currentTime });
        const serverTime = this.clockSync.serverNow();
        this.reconcile.setServerState(currentTime, serverTime, this.clockSync);
        this.reconcile.pauseFor(1000);
      },
    };

    this.player = DirectPlayer.create(this.el, callbacks, { url });
  },

  _loadExtension(mediaItem, url) {
    // Destroy existing player
    if (this.player && this.player.destroy) {
      try { this.player.destroy(); } catch (_) {}
      this.player = null;
    }

    const title = mediaItem?.title || url;
    const thumb = mediaItem?.thumbnail_url;

    const callbacks = {
      onReady: () => {
        this.isReady = true;
        this._signalLoaded();
        this._applyPendingState();
      },
    };

    this.player = ExtensionPlayer.create(this.el, callbacks, {
      title,
      thumbnailUrl: thumb,
      url,
      hook: this,
    });
  },

  // Unified YouTube state change handler (called from YouTube player module)
  _onPlayerStateChange(stateName) {
    // Only actual playback dismisses recovery controls. Buffering can persist
    // indefinitely and must not leave a guest staring at a blank iframe.
    if (stateName === "playing") {
      this.el.querySelector(".byob-join-ready")?.remove();
      this.el.querySelector(".byob-click-to-play")?.remove();
    }

    // Loading overlay's job is done the moment the player reaches a stable
    // state. Defensive: not gated by `_playerSettled` so an event firing
    // when the flag is already true (e.g. an LV-reconnect-triggered
    // second _loadVideo whose state changes arrive before _playerSettled
    // gets reset) still hides any stale overlay. Idempotent — no-op if
    // there's nothing to hide.
    if (stateName === "playing" || stateName === "paused") {
      this._hideLoadingOverlay();
    }

    // The "Syncing…" overlay hides only when the player has actually
    // resumed playing — buffering still means the seek hasn't fully
    // landed, so leave it up to keep the user informed.
    if (stateName === "playing") {
      this._hideSyncingOverlay();
      // L_processing measurement. Captured BEFORE the suppression
      // check below (which swallows the event for sync-issued seeks).
      //
      // YouTube's typical post-seek pattern is PLAYING → BUFFERING →
      // PLAYING — the FIRST PLAYING fires when the player thinks it's
      // about to render frames at the new position; the SECOND fires
      // when it actually is. We update on every PLAYING within the
      // post-seek window so the LATEST timestamp wins (i.e. the
      // accurate, "actually rendering frames" one). _seekIssuedAt is
      // not cleared here — it's cleared in the next drift report,
      // after we ship the measurement to the server.
      if (this._seekIssuedAt > 0) {
        const elapsed = performance.now() - this._seekIssuedAt;
        if (elapsed >= 50 && elapsed < 3000) {
          this._lastObservedL = elapsed;
          // Push an out-of-cadence drift report so SyncDecision can
          // fire the next compensating seek immediately instead of
          // waiting up to 500 ms for the regular interval. Most
          // useful on slow-L devices (iPhone YT IFrame) where each
          // saved cadence wait compounds across cascading seeks.
          // Tiny defer (50 ms) lets the player's getCurrentTime()
          // reflect the post-seek position before we measure drift.
          if (this._postSeekReportTimer) clearTimeout(this._postSeekReportTimer);
          this._postSeekReportTimer = setTimeout(() => {
            this._postSeekReportTimer = null;
            this._pushDriftReport();
          }, 50);
        }
      }
    }

    // Buffering is transient — don't push to server, don't update
    // expectedPlayState. Also cancel any pending suppression settle:
    // YouTube typically fires PLAYING → BUFFERING → PLAYING after a
    // seek (including the seek that runs as part of joining a playing
    // room), and we want the second PLAYING to stay suppressed instead
    // of leaking out as a stale :sync_play that snaps every peer to our
    // (still-settling) position.
    if (stateName === "buffering") {
      this.suppression.cancelSettle?.();
      return;
    }

    // Mark player as settled on first stable state after load.
    // Do this BEFORE suppression so that suppressed events (from programmatic
    // commands like loadVideoById) still mark the player as ready.
    if (!this._playerSettled && (stateName === "playing" || stateName === "paused")) {
      this._playerSettled = true;
      // Belt-and-suspenders: also signal loaded here in case the
      // player adapter's onReady fired before _currentItemId was set
      // (rare but possible during reuse paths). _signalLoaded is
      // idempotent per item_id.
      this._signalLoaded();
      // Player has reached a stable state — the loading overlay's job is done.
      this._hideLoadingOverlay();
      // If we were loading-for-pause, the pause has landed — don't push it
      if (this._loadingPaused && stateName === "paused") {
        this._loadingPaused = false;
        // Still let suppression consume this event
        this.suppression.shouldSuppress(stateName);
        return;
      }
    }

    // Completion is latched until an explicit room play or a new load.
    // YouTube Shorts can restart after suppression and the old 500ms gate
    // expire. Stop that restart before it can cancel queue advancement.
    if (this.sourceType === "youtube" && this._endedFired && stateName === "playing") {
      this._holdYouTubeEnd();
      return;
    }

    // Always let suppression consume events (tracks terminal state)
    if (stateName && this.suppression.shouldSuppress(stateName)) {
      return;
    }

    // Don't push events to server until player is settled after load
    if (!this._playerSettled) {
      return;
    }

    if (stateName === "playing") {
      // YouTube can auto-replay (end-card UI, related-video carousel,
      // or just internal state churn between ENDED and a fresh state)
      // within ~100-300ms of firing the ended event. Treat any
      // "playing" transition that lands within 500ms of ended as
      // auto-replay — don't push :play to the server (that would
      // cancel the autoplay-advance timer) and pause the player so
      // the queue can finalize. A user clicking the YT replay button
      // takes much longer (seconds), so the gate cleanly separates
      // the two intents.
      if (this._endedFired && this._endedAt && Date.now() - this._endedAt < 500) {
        try { this._pause(); } catch (_) {}
        return;
      }

      this.expectedPlayState = "playing";
      window.__byobPlaying = true;
      // Reset the ended marker so a subsequent end-of-replay run still
      // pushes :ended.
      this._endedFired = false;
      this._endedAt = null;
      const position = this.player.getCurrentTime();
      this.pushEvent(LV_EVT.EV_VIDEO_PLAY, { position });
      // For live content, position has no meaning to peers, and the
      // reconcile loop would constantly fight the player's own live-
      // edge management. Skip starting it.
      if (!this._isLive) {
        const serverTime = this.clockSync.serverNow();
        this.reconcile.setServerState(position, serverTime, this.clockSync);
        this.reconcile.pauseFor(1000);
        this.reconcile.start();
      }
    } else if (stateName === "paused") {
      this.expectedPlayState = "paused";
      window.__byobPlaying = false;
      const position = this.player.getCurrentTime();
      this.pushEvent(LV_EVT.EV_VIDEO_PAUSE, { position });
      this.reconcile.stop();
    } else if (stateName === "ended") {
      // Stop heartbeat from force-replaying the video
      this.expectedPlayState = null;
      window.__byobPlaying = false;
      this.reconcile.stop();
      this._endedAt = Date.now();
      // Live streams don't have a meaningful "ended" — a brief stall
      // (broadcaster blip, reconnection) shouldn't auto-advance the
      // queue. We rely on duration-growth detection to flip _isLive
      // off if the broadcast actually ended and became a VOD.
      if (this._isLive) return;
      this._holdYouTubeEnd();
      // Only send ended if the position-based detector hasn't already
      if (!this._endedFired) {
        this._endedFired = true;
        if (this._currentItemId) {
          this.pushEvent(LV_EVT.EV_VIDEO_ENDED, { item_id: this._currentItemId });
        }
      }
    }
  },

  _onYTError(event) {
    // Error fallback (handleYTError) replaces el.innerHTML, which would
    // implicitly nuke any overlay child anyway — but be explicit so
    // _loadingHideTimer / _loadingShownAt are cleaned up too.
    this._hideLoadingOverlay();
    this._hideLiveResync();
    handleYTError(this, event);
  },

  _holdYouTubeEnd() {
    if (this.sourceType !== "youtube") return;
    this.expectedPlayState = null;
    window.__byobPlaying = false;
    this.reconcile.stop();
    const state = this.player?.getState?.();
    const position = this._getCurrentTime();
    const duration = this.player?.getDuration?.() || 0;
    // Polling reports completion within the final second. Let that tail
    // finish; stop playback once YouTube wraps back to the beginning.
    if (duration > 0 && position >= duration - 1 && position < duration) return;
    if (state === "playing" || state === "buffering") {
      // This pause is local end handling, not a user pause that should
      // cancel the server's pending autoplay countdown.
      this.suppression.suppress("paused");
      this._pause();
    }
  },

  _onSyncPlay(data) {
    this._endedFired = false;
    this._endedAt = null;
    this.expectedPlayState = "playing";
    // Resuming from pause — clear the per-pause-session pill throttle
    // so the next time we land in paused, the FIRST sync command
    // there can pop the pill once again.
    this._pausedSyncPillShown = false;
    // Remove any of our own overlays — host is taking us out of the
    // paused "waiting to join" state, or we're already playing and this
    // is a redundant broadcast.
    this.el.querySelector(".byob-click-to-play")?.remove();
    this.el.querySelector(".byob-join-ready")?.remove();
    if (data.user_id === this.userId) return;
    this.suppression.suppress("playing");
    // The room has been advancing while the resume message was in transit.
    const elapsed = this.clockSync.isReady() && typeof data.server_time === "number"
      ? Math.max(0, this.clockSync.serverNow() - data.server_time) / 1000
      : 0;
    const position = data.time + elapsed * (this._roomRate ?? 1);
    if (!this._isLive) this._seekTo(position);
    this._play();
    if (!this._isLive) {
      this.reconcile.setServerState(data.time, data.server_time, this.clockSync);
      this.reconcile.start();
    }
    // Another user started playback. If autoplay is blocked in THIS tab
    // (e.g. user just arrived and hasn't interacted yet), the _play()
    // call above silently fails and we get a black player with no way
    // to recover. Same retry-then-show-overlay dance as initial sync.
    this._retryPlayOrShowOverlay(position);
  },

  // A stable PAUSED state only proves the provider loaded, not that autoplay
  // succeeded. Require real playback progress before abandoning recovery.
  _retryPlayOrShowOverlay(position) {
    const generation = this._playRetryGeneration = (this._playRetryGeneration || 0) + 1;
    const player = this.player;
    let lastPosition = player?.getCurrentTime?.();
    clearTimeout(this._playRetryTimer);
    const checkAndRetry = (attempt) => {
      this._playRetryTimer = setTimeout(() => {
        this._playRetryTimer = null;
        if (generation !== this._playRetryGeneration || player !== this.player ||
            this._embedBlocked || this._endedFired || this.expectedPlayState !== "playing") return;
        const current = player?.getCurrentTime?.();
        const progressing = typeof current !== "number" || typeof lastPosition !== "number" || current > lastPosition + 0.05;
        if (player?.getState?.() === "playing" && progressing) return;
        lastPosition = current;
        if (attempt < 3) {
          this.suppression.suppress("playing");
          this._play();
          checkAndRetry(attempt + 1);
        } else {
          this._showClickToPlay(this._expectedPlaybackPosition(position));
        }
      }, attempt * 500);
    };
    checkAndRetry(1);
  },

  _expectedPlaybackPosition(fallback = 0) {
    const snapshot = this._pendingState || this.bufferedState;
    const position = snapshot?.current_time ?? this.reconcile?.serverPosition;
    const serverTime = snapshot?.server_time ?? this.reconcile?.serverTime;
    if (typeof position !== "number" || typeof serverTime !== "number" || !this.clockSync?.isReady?.()) return fallback;
    const playing = (snapshot?.play_state ?? this.expectedPlayState) === "playing";
    const elapsed = playing ? Math.max(0, this.clockSync.serverNow() - serverTime) / 1000 : 0;
    return Math.max(0, position + elapsed * (this._roomRate ?? 1));
  },

  _onSyncPause(data) {
    this.expectedPlayState = "paused";
    this.el.querySelector(".byob-click-to-play")?.remove();
    // Pause supersedes any in-flight syncing pill — there's nothing
    // to "be in sync" with while paused. Reset the per-pause-session
    // throttle so the FIRST sync command in this new paused session
    // can still pop the pill once.
    this._hideSyncingOverlayNow?.();
    this._pausedSyncPillShown = false;
    if (data.user_id === this.userId) return;
    this.suppression.suppress("paused");
    // Don't seekTo here — it causes YouTube to fire double PAUSED events,
    // one of which leaks past suppression and echoes back as a stale pause.
    // Position will be corrected on next play via reconcile.
    this._pause();
    this.reconcile.stop();
  },

  _onSyncCorrection(data) {
    // Periodic reference refresh (1s cadence) — keep drift history warm so
    // the median filter can actually smooth jitter between corrections.
    this.reconcile.setServerState(
      data.expected_time,
      data.server_time,
      this.clockSync,
      { resetHistory: false }
    );
  },

  // Lightweight periodic heartbeat from server. Two jobs:
  //   1. Confirm play_state matches (catches missed sync:play / sync:pause
  //      broadcasts after transient disconnects).
  //   2. Refresh the reconcile loop's reference point so drift extrapolation
  //      doesn't accumulate error between natural state changes.
  // Deliberately NOT a full re-init (no clock-sync burst, no video reload).
  _onSyncHeartbeat(data) {
    if (!this.player) return;
    // Skip while we're in the middle of joining / applying initial state —
    // _applyBufferedState / _applyPendingState owns reconcile setup during
    // those windows.
    if (this.bufferedState || this._pendingState) return;

    const expected = data.play_state; // "playing" | "paused"

    // If server disagrees with what we expected, adopt server's view. The
    // existing stateCheckInterval will then drive the YouTube player to match.
    // But don't override after video ended — server says "paused" but the
    // player is in "ended" state; forcing "paused" can restart the video.
    if (expected && this.expectedPlayState !== expected && !this._endedFired) {
      this.expectedPlayState = expected;
    }

    // Always refresh the drift-correction reference point. Periodic refresh
    // (5s cadence) — preserve drift history so the median filter stays warm.
    if (typeof data.current_time === "number" && typeof data.server_time === "number") {
      this.reconcile.setServerState(data.current_time, data.server_time, this.clockSync, { resetHistory: false });
    }
  },

  _onAutoplayCountdown(data) {
    const duration = data?.duration_ms || 5000;
    this._showAutoplayCountdown(duration);
  },

  _showAutoplayCountdown(duration) {
    this._hideAutoplayCountdown();

    const overlay = document.createElement("div");
    overlay.id = "byob-autoplay-countdown";
    overlay.setAttribute("aria-label", "Up next in " + Math.round(duration / 1000) + " seconds");
    overlay.style.cssText = [
      "position:absolute",
      "bottom:16px",
      "right:16px",
      "width:64px",
      "height:64px",
      "z-index:30",
      "pointer-events:none",
      "display:flex",
      "align-items:center",
      "justify-content:center",
      "color:white",
      "font:600 18px/1 system-ui",
      "text-shadow:0 1px 2px rgba(0,0,0,0.5)",
      // Pie-slice: conic-gradient filling clockwise from 12 o'clock
      "background:conic-gradient(var(--byob-pie-color,#0094ff) var(--byob-pie-angle,0deg), rgba(0,0,0,0.5) 0)",
      "border-radius:50%",
      "box-shadow:0 2px 12px rgba(0,0,0,0.4)",
      "--byob-pie-angle:0deg",
    ].join(";");

    const label = document.createElement("span");
    label.style.cssText = "position:relative;z-index:1;";
    label.textContent = Math.ceil(duration / 1000);
    overlay.appendChild(label);

    // Mount inside the player element so it's positioned relative to it
    const anchor = this.el;
    if (anchor) anchor.appendChild(overlay);

    // Animate the pie angle with requestAnimationFrame
    const start = performance.now();
    const tick = () => {
      const elapsed = performance.now() - start;
      const ratio = Math.min(1, elapsed / duration);
      const angle = ratio * 360;
      overlay.style.setProperty("--byob-pie-angle", angle + "deg");
      const remaining = Math.max(0, Math.ceil((duration - elapsed) / 1000));
      label.textContent = remaining;
      if (ratio < 1) {
        this._autoplayFrame = requestAnimationFrame(tick);
      }
    };
    this._autoplayFrame = requestAnimationFrame(tick);
    this._autoplayOverlay = overlay;
  },

  _hideAutoplayCountdown() {
    if (this._autoplayFrame) {
      cancelAnimationFrame(this._autoplayFrame);
      this._autoplayFrame = null;
    }
    if (this._autoplayOverlay && this._autoplayOverlay.parentElement) {
      this._autoplayOverlay.parentElement.removeChild(this._autoplayOverlay);
    }
    this._autoplayOverlay = null;
  },

  _onVideoChange(data) {
    this._hideAutoplayCountdown();
    const item = data.media_item;
    this.el.dataset.currentIndex = data.index;
    this.reconcile.stop();
    // Speed resets to 1× per video (server resets its canonical rate on
    // change too). YouTube preserves the rate across loadVideoById, so the
    // new player's onReady re-applies this explicitly via _applyRoomRate.
    this._roomRate = 1.0;
    this._appliedRate = 1.0;
    clearTimeout(this._rateBroadcastTimer);

    // If the new video is also extension-required, keep the popup window
    // and chrome.storage config alive — the extension's content script
    // will navigate the existing tab to the new URL itself. Closing /
    // clearing now would race with that nav and force the user to click
    // "Open in extension" again on every episode.
    const newIsExtension = item && item.source_type === "extension_required";

    if (!newIsExtension) {
      // Close any open external player window. Don't gate on .closed —
      // YouTube sets COOP=same-origin which severs the opener and makes
      // WindowProxy.closed return true even for an open popup. close() is
      // a no-op on an actually-closed window, so call it unconditionally.
      if (window._byobPlayerWindow) {
        try { window._byobPlayerWindow.close(); } catch (_) {}
        window._byobPlayerWindow = null;
      }
      // Clear extension storage config
      window.postMessage({ type: LV_EVT.PW_CLEAR_EXTERNAL }, "*");
    }
    // Clear old sponsor data — new segments will arrive via sponsor:segments event
    this._lastSponsorData = null;
    this.sponsorSegments = [];
    this._sponsorBarSegments = null;
    this._sponsorBarDuration = 0;
    // Reset the cached ext-player state so the placeholder doesn't carry
    // the previous video's progress bar / timeline through the transition.
    // The new popup re-hooks and pushes fresh `ext:player-state` events
    // within ~1s, but the gap shouldn't display stale 1:17/23:40 figures
    // from the previous episode.
    this._lastExtPlayerState = null;
    this._renderExtStatus();
    // Server tells us the play_state to apply on load. With the
    // ready-then-play handshake, video changes initially set this to
    // "paused" and we wait for the explicit `sync:play` once every
    // peer signals `video:loaded`. Older servers (or callers that
    // didn't include the field) fall back to "playing".
    //
    // CRITICAL: set _pendingState BEFORE _loadVideo. _loadVideo reads
    // _pendingState to compute shouldPlay (and start position). If we
    // set it after, the player picks up the PREVIOUS video's pending
    // state — for video changes that's always "playing", which makes
    // the new video auto-play and defeats the ready-then-play hold.
    const pendingPlayState = data.play_state === "paused" ? "paused" : "playing";
    this._pendingState = {
      play_state: pendingPlayState,
      current_time: 0,
      server_time: this.clockSync.serverNow(),
    };
    // Show the bottom-right pill while the player loads + the
    // ready-then-play handshake completes. Without this the user just
    // sees a black YouTube embed for several seconds before the
    // server's `:sync_play` arrives and playback actually starts.
    // _hideSyncingOverlay's existing 1.5 s grace lets it stay
    // continuously visible across the load → sync_play → first
    // PLAYING transition; the 5 s safety timer covers the worst case.
    // Fresh video = fresh logical session — clear the per-pause-
    // session pill throttle so the "Waiting for room…" pill can pop
    // even if the previous pause session already used its one show.
    // Also remove any stale press-to-play overlays from the previous
    // video — they'd otherwise short-circuit `_showSyncingOverlay`'s
    // "don't stack" guard and we'd never see the new pill.
    this._pausedSyncPillShown = false;
    this.el.querySelector(".byob-click-to-play")?.remove();
    this.el.querySelector(".byob-join-ready")?.remove();
    // Extension-required content has its own placeholder UI ("Open
    // Player Window" / "Waiting for external player…") that does the
    // job of the pill. The placeholder peer also has no real player
    // to "sync" — the extension in another tab is the actual player.
    // Skip the pill so we don't double up. _showSyncingOverlay also
    // checks `this.player.isPlaceholder` after _loadVideo runs, but
    // that check fires too late: at this point this.player is still
    // the PREVIOUS video's player (or null), not the new placeholder.
    const newIsPlaceholder = item && item.source_type === "extension_required";
    if (!newIsPlaceholder) {
      const overlayText =
        pendingPlayState === "paused" ? "Waiting for room…" : "Joining…";
      this._showSyncingOverlay(overlayText);
    } else {
      // Make sure no stale pill from the previous video sticks around.
      this._hideSyncingOverlayNow?.();
    }
    this._loadVideo(item.source_type, item.source_id, item.url, item);
  },

  _onQueueEnded() {
    this._hideLiveResync();
    clearTimeout(this._startupRecoveryTimer);
    clearTimeout(this._playRetryTimer);
    this._loadGeneration = (this._loadGeneration || 0) + 1;
    this._playRetryGeneration = (this._playRetryGeneration || 0) + 1;
    this.reconcile.stop();
    this.expectedPlayState = null;
    if (this.player && this.player.destroy) {
      try { this.player.destroy(); } catch (_) {}
    }
    this.player = null;
    this.sourceType = null;

    showQueueFinished(
      this.el,
      this._lastTitle || "the queue",
      this._lastThumb
    );
  },

  // Server told us the current item's live status changed. The
  // sender may be us (ignore — we already updated locally before
  // pushing) or a peer (apply locally so we drop into / out of
  // skip-sync mode in lockstep).
  _onServerLiveStatus(data) {
    if (data.item_id && data.item_id !== this._currentItemId) return;
    this._setLiveStatus(data.is_live);
  },

  _setLiveStatus(next) {
    if (next === this._isLive) return;
    this._isLive = next;
    if (next) {
      // Switched into live — stop the reconcile loop so we don't
      // fight the player's live-edge management, and clear any
      // pending end-detection state from the prior VOD pass.
      this.reconcile.stop();
      this._endedFired = false;
      this._endedAt = null;
    } else {
      this._youtubeLiveConfirmed = false;
      this._hideLiveResync();
      this._seekDetectorNeedsBaseline = true;
      // Switched out of live (broadcast ended → became a VOD with
      // a finite duration). Re-engage reconcile only if we're
      // currently playing, mirroring the path _applyPendingState
      // takes on a fresh VOD load.
      const playerState = this.player?.getState?.();
      if (playerState === "playing") {
        const pos = this._getCurrentTime();
        const serverTime = this.clockSync?.serverNow?.();
        if (typeof pos === "number" && typeof serverTime === "number") {
          this.reconcile.setServerState(pos, serverTime, this.clockSync);
          this.reconcile.pauseFor(1000);
          this.reconcile.start();
        }
      }
    }
  },

  // Poll the player for live vs VOD signals. YT/Vimeo: live
  // duration grows at ≈ wall-clock rate; VOD duration is stable.
  // Direct video / HLS: video.duration is Infinity / NaN for live.
  _sampleLiveStatus() {
    if (!this.player || !this.isReady) return;
    const playerState = this.player.getState?.();
    // getDuration() doesn't update reliably while paused, so only
    // sample during active playback. Reset the sample buffer when
    // we're not playing so a pause→play cycle compares fresh.
    if (playerState !== "playing") {
      this._lastDurationSample = null;
      return;
    }

    let detected = null;

    if (this.sourceType === "direct_url") {
      const v = this.el.querySelector("video");
      if (v) {
        if (v.duration === Infinity || (typeof v.duration === "number" && isNaN(v.duration))) {
          detected = true;
        } else if (typeof v.duration === "number" && v.duration > 0 && isFinite(v.duration)) {
          detected = false;
        }
      }
    } else if (this.sourceType === "youtube" || this.sourceType === "vimeo") {
      const youtube = this.sourceType === "youtube";
      if (youtube && this.player.reportsLive()) {
        this._lastDurationSample = null;
        this._reportDetectedLive(true);
        return;
      }
      const dur = youtube ? this.player.getLiveEdge() : this.player.getDuration?.();
      if (!Number.isFinite(dur) || dur <= 0) return;

      const now = performance.now();
      const prev = this._lastDurationSample;
      this._lastDurationSample = { dur, at: now };
      if (!prev) return;

      const elapsed = (now - prev.at) / 1000;
      if (elapsed < 2) return;

      const grew = dur - prev.dur;
      // Live: duration tracks wall clock (give some slack for
      // sample jitter — 0.5x to 1.5x the elapsed seconds).
      // VOD: duration is stable — drifts < 0.5 second over our
      // sample interval.
      // Anything outside both bands (e.g., a metadata-late VOD
      // jumping from 0 to 3600) stays inconclusive.
      if (grew >= elapsed * 0.5 && grew <= elapsed * 1.5) {
        detected = true;
      } else if (grew < 0.5) {
        detected = false;
      }
    }

    if (detected !== null) this._reportDetectedLive(detected);
  },

  _reportDetectedLive(detected) {
    if (this.sourceType === "youtube") this._youtubeLiveConfirmed = detected;
    if (detected === this._isLive) return;
    this._setLiveStatus(detected);
    this.pushEvent(LV_EVT.EV_VIDEO_LIVE_STATUS, { is_live: detected, item_id: this._currentItemId });
  },

  _updateYouTubeLiveEdge() {
    // A /live/ URL can also point to a completed recording. Do not seek
    // that recording to its end before the player confirms it is live.
    if (!this._youtubeLiveConfirmed || this._embedBlocked) return;
    const state = this.player.getState();
    if (state !== "playing" && state !== "paused") return;
    const edge = this.player.getLiveEdge();
    const position = this.player.getCurrentTime();
    if (edge === null || !Number.isFinite(position)) return;
    const behind = !this.player.isAtLiveHead() && edge - position > YOUTUBE_LIVE_TOLERANCE_SECONDS;

    if (!this._youtubeLiveJoined) {
      if (state !== "playing" || this.expectedPlayState === "paused") return;
      this._youtubeLiveJoined = true;
      if (behind) this._seekYouTubeLiveEdge(edge, state);
      return;
    }

    if (!behind) {
      this._hideLiveResync();
    } else if (!this._liveResyncButton) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "byob-live-resync btn btn-sm absolute top-14 right-2 z-10 min-h-9 border-0 bg-red-700 text-white hover:bg-red-800 focus-visible:outline-white";
      button.textContent = "Resync to live";
      button.addEventListener("click", () => {
        const edge = this.player.getLiveEdge();
        if (edge !== null) this._seekYouTubeLiveEdge(edge, this.player.getState());
      });
      this._liveResyncButton = button;
      this.el.appendChild(button);
    }
  },

  _seekYouTubeLiveEdge(edge, state) {
    // A DVR seek is local. Swallow the pause/play events YouTube can emit
    // while seeking, without changing whether the room is playing.
    this.suppression.suppress(state === "paused" ? "paused" : "playing");
    this.player.seek(edge);
  },

  _hideLiveResync() {
    this._liveResyncButton?.remove();
    this._liveResyncButton = null;
  },

  _onReadyCount(data) {
    this._lastReadyCount = data;
    if (this._lastExtPlayerState) this._renderExtStatus();
    // Notify the extension placeholder's inline button so its label
    // ("Open" vs "Focus") flips with port-disconnect / new-popup events.
    if (typeof this._extPlaceholderRefreshLabel === "function") {
      try { this._extPlaceholderRefreshLabel(); } catch (_) {}
    }
  },

  _onExtPlayerState(data) {
    this._lastExtPlayerState = data;
    this._renderExtStatus();
  },

  // Compose "<base> — <readiness>" for the extension placeholder. Mirrors
  // the per-tab tooltip text the third-party sync bar shows so users on
  // the main page can see at a glance whether their friends still need
  // to open a player window or hit play.
  _renderExtStatus() {
    const status = document.getElementById("ext-status");
    const container = document.getElementById("ext-progress-container");
    const fill = document.getElementById("ext-progress-fill");
    const timeCur = document.getElementById("ext-time-current");
    const timeDur = document.getElementById("ext-time-duration");
    if (!status) return;

    const fmt = (s) => Math.floor(s / 60) + ":" + Math.floor(s % 60).toString().padStart(2, "0");
    const data = this._lastExtPlayerState || {};

    if (data.hooked) {
      const base = data.playing ? "Playing in external window" : "Paused in external window";
      status.textContent = base + this._readinessSuffix();
      if (container) container.style.display = "block";
      if (fill && data.duration > 0) fill.style.width = ((data.position / data.duration) * 100) + "%";
      if (timeCur) timeCur.textContent = fmt(data.position);
      if (timeDur) timeDur.textContent = fmt(data.duration);
    } else {
      status.textContent = "Waiting for external player..." + this._readinessSuffix();
      if (container) container.style.display = "none";
    }
  },

  // " — N/M ready" or " — N/M ready · 1 needs to open · Bob needs to hit play"
  // Mirrors the extension sync bar's tooltip semantics; empty string when
  // there's nothing useful to add (no extension users connected, or the
  // count hasn't arrived yet).
  _readinessSuffix() {
    const r = this._lastReadyCount;
    if (!r || !r.total || r.total <= 0) return "";

    const allReady = r.ready >= r.total;
    if (allReady) return ` — ${r.ready}/${r.total} ready`;

    const parts = [`${r.ready}/${r.total} ready`];
    const openList = Array.isArray(r.needs_open) ? r.needs_open : [];
    const playList = Array.isArray(r.needs_play) ? r.needs_play : [];
    const needTab = openList.length || (r.total - r.has_tab);
    const needClick = playList.length || (r.has_tab - r.ready);

    if (needTab > 0) {
      const names = openList.length ? ` (${openList.join(", ")})` : "";
      parts.push(`${needTab} need${needTab === 1 ? "s" : ""} to open${names}`);
    }
    if (needClick > 0) {
      const names = playList.length ? ` (${playList.join(", ")})` : "";
      parts.push(`${needClick} need${needClick === 1 ? "s" : ""} to hit play${names}`);
    }
    return ` — ${parts.join(" · ")}`;
  },

  _onExtMediaInfo(data) {
    const placeholder = document.getElementById("ext-placeholder");
    if (!placeholder) return;

    // Update thumbnail
    const existingImg = placeholder.querySelector("img");
    const existingSvg = placeholder.querySelector("svg");
    if (data.thumbnail_url) {
      if (existingImg) {
        existingImg.src = data.thumbnail_url;
      } else {
        const img = document.createElement("img");
        img.src = data.thumbnail_url;
        img.className = "w-32 h-20 object-cover rounded opacity-80";
        if (existingSvg) existingSvg.replaceWith(img);
        else placeholder.prepend(img);
      }
    }

    // Update title
    const titleEl = placeholder.querySelector("p.font-medium");
    if (titleEl && data.title) {
      titleEl.textContent = data.title;
      titleEl.title = data.title;
    }
  },

  _sendSegmentsToEmbed() {
    SponsorBlock.sendSegmentsToEmbed(
      this.el,
      this._sponsorBarSegments,
      this._sponsorBarDuration
    );
  },

  _retrySponsorBar(attempt = 0) {
    SponsorBlock.retrySponsorBar(this, attempt);
  },

  _onSponsorSegments(data) {
    this._lastSponsorData = data;
    this._applySponsorSettingsFull();
  },

  _applySponsorSettingsFull() {
    const data = this._lastSponsorData;
    if (!data) return;

    const { sponsorSegments, barSegments, duration } =
      SponsorBlock.applySponsorSettings(
        data,
        this.sbSettings,
        () => this.player?.getDuration?.() || 0
      );

    this.sponsorSegments = sponsorSegments;
    this._sponsorBarSegments = barSegments;
    this._sponsorBarDuration = duration;

    if (barSegments.length > 0) {
      this._sendSegmentsToEmbed();
    }

    // Retry sending if duration wasn't ready
    if (duration <= 0 && this.player) {
      const retry = () => {
        const d = this.player?.getDuration?.() || 0;
        if (d > 0) {
          this._sponsorBarDuration = d;
          this._sendSegmentsToEmbed();
        }
      };
      setTimeout(retry, VIDEO_CHANGE_RETRY_1_MS);
      setTimeout(retry, VIDEO_CHANGE_RETRY_2_MS);
    }
  },

  // Detect seeks while paused (YouTube doesn't fire onStateChange for these)
  _startSeekDetector() {
    this._seekDetectorNeedsBaseline = true;
    if (this.seekDetectorInterval) clearInterval(this.seekDetectorInterval);
    this.seekDetectorInterval = setInterval(() => {
      if (!this.player) return;
      // For live content, seeks are local-only (live edge / DVR) and
      // don't broadcast — every player is at its own live position.
      // The ended-detection block below also no-ops for live since
      // duration grows with wall clock and pos never reaches dur.
      if (this.sourceType === "youtube" && this.isReady && !this._youtubeLiveConfirmed && this.player.reportsLive?.()) {
        this._reportDetectedLive(true);
      }
      if (this._isLive) {
        if (this.sourceType === "youtube" && this.isReady) this._updateYouTubeLiveEdge();
        this.lastKnownPosition = this._getCurrentTime();
        return;
      }
      if (this.sourceType === "youtube" && this._endedFired) {
        this._holdYouTubeEnd();
        return;
      }
      const pos = this._getCurrentTime();
      const playerState = this.player.getState?.();
      // loadVideoById can restore position without going through _seekTo.
      // Never compare that first settled sample against the previous item.
      if (!this.isReady || !this._playerSettled || this.suppression.isActive()) {
        this.lastKnownPosition = pos;
        this._seekDetectorNeedsBaseline = true;
        return;
      }
      // Buffering can expose a transient reset position, not user intent.
      // Keep the last stable sample so a real scrub is detected when it lands.
      if (playerState === "buffering") return;
      const pendingSeek = this._programmaticSeek;
      if (pendingSeek) {
        const elapsed = Math.max(0, performance.now() - pendingSeek.issuedAt);
        const target = pendingSeek.position + (playerState === "playing" ? elapsed / 1000 * (this._roomRate ?? 1) : 0);
        // Event suppression can settle between 500ms polls. Own the position
        // change separately until the correction lands (or fails), rebasing
        // even when its intermediate position is far from the target.
        this.lastKnownPosition = pos;
        this._seekDetectorNeedsBaseline = false;
        if (Math.abs(pos - target) <= 3 || elapsed >= 3000) {
          this._programmaticSeek = null;
        }
        return;
      }
      const isPaused = playerState === "paused";
      // Detect seeks: large position jumps (>3s while playing, >1s while paused)
      const jumpThreshold = isPaused ? 1 : 3;
      const jumped = !this._seekDetectorNeedsBaseline && Math.abs(pos - this.lastKnownPosition) > jumpThreshold;
      this._seekDetectorNeedsBaseline = false;
      if (jumped) {
        // Direct video reports native seeked events. Polling its initial
        // restored position can mistake a late join for a new user seek.
        if (this.sourceType !== "direct_url" && !this.suppression.isActive()) {
          this.pushEvent(LV_EVT.EV_VIDEO_SEEK, { position: pos });
          const serverTime = this.clockSync.serverNow();
          this.reconcile.setServerState(pos, serverTime, this.clockSync);
          this.reconcile.pauseFor(1000);
        }
        // Any seek is unambiguous evidence the user isn't at the end of
        // the video anymore. Reset the ended marker so a subsequent play-
        // through to dur fires :ended again. Without this, a rapid
        // sequence of seeks (e.g. past-end → start → near-end within <500ms,
        // faster than this 500ms tick) leaves _endedFired stuck true from
        // the first seek's "past dur-1" trigger and the natural end of
        // the next play-through silently no-ops.
        this._endedFired = false;
        this._endedAt = null;
      }
      this.lastKnownPosition = pos;

      // Detect video ended — YouTube embeds may not fire YT_ENDED reliably
      const dur = this.player?.getDuration?.() || 0;
      // Track position-stall ticks: some YT videos sit at the final frame
      // a couple seconds short of `getDuration()` and never advance. The
      // dur-1 threshold below misses them; the stall counter catches the
      // case as a fallback.
      const stalledNow = Math.abs(pos - this._endStallLastPos) < 0.05;
      if (stalledNow) this._endStallTicks = (this._endStallTicks || 0) + 1;
      else this._endStallTicks = 0;
      this._endStallLastPos = pos;

      const fireEnded = () => {
        this._endedFired = true;
        this._endedAt = Date.now();
        this.expectedPlayState = null;
        this.reconcile.stop();
        this._holdYouTubeEnd();
        if (this._currentItemId) {
          this.pushEvent(LV_EVT.EV_VIDEO_ENDED, { item_id: this._currentItemId });
        }
      };

      if (dur > 0 && pos >= dur - 1) {
        if (!this._endedFired) fireEnded();
      } else if (
        // Stall fallback. Some YT videos park a few seconds short of
        // `getDuration()` in a paused-ish state without firing the
        // ENDED state-change event, leaving the queue hung. Conditions:
        //   * within the last 5s of duration (tight window — false
        //     positives are limited to the literal last few seconds),
        //   * local player state is paused or ended (so we know it's
        //     stopped, not just buffering),
        //   * server still expects playing (rules out an intentional
        //     user pause — that would have flipped expectedPlayState
        //     to "paused" too via onStateChange's :pause push),
        //   * position hasn't moved for ~3 s.
        !this._endedFired &&
        dur > 0 &&
        pos >= dur - 5 &&
        (playerState === "paused" || playerState === "ended") &&
        this.expectedPlayState === "playing" &&
        this._endStallTicks >= 6
      ) {
        fireEnded();
      } else if (pos < dur - 2) {
        this._endedFired = false;
        this._endedAt = null;
      }
    }, 500);

    // State sync heartbeat — catches fast pause/unpause desync
    // Tracks how long state has been wrong. After 500ms of mismatch, force correction.
    this._mismatchSince = null;
    this._stuckBufferingSince = null;
    if (this.stateCheckInterval) clearInterval(this.stateCheckInterval);
    this.stateCheckInterval = setInterval(() => {
      if (!this.player || !this.expectedPlayState) return;
      const localState = this.player.getState?.();
      if (!localState || localState === "ended") return;

      // Buffering is usually transient — but a player that's stuck
      // buffering (e.g. after returning from a backgrounded tab) needs a
      // kick. If we've been in "buffering" + expected "playing" for more
      // than 5 s, pretend it's a real mismatch and force a play(+seek).
      if (localState === "buffering") {
        if (this.expectedPlayState !== "playing") {
          this._stuckBufferingSince = null;
          return;
        }
        if (!this._stuckBufferingSince) {
          this._stuckBufferingSince = performance.now();
          return;
        }
        if (performance.now() - this._stuckBufferingSince > 5000) {
          this._stuckBufferingSince = null;
          // Resume at the server's expected position, not wherever the
          // stuck buffer is.
          const expectedPos = this.reconcile?.serverPosition;
          if (typeof expectedPos === "number" && expectedPos > 0) {
            this._seekTo(expectedPos);
          }
          this.suppression.suppress("playing");
          this._play();
          this._retryPlayOrShowOverlay(expectedPos);
        }
        return;
      } else {
        this._stuckBufferingSince = null;
      }

      if (localState !== this.expectedPlayState) {
        if (!this._mismatchSince) {
          this._mismatchSince = performance.now();
        } else if (performance.now() - this._mismatchSince > 500) {
          // Mismatch persisted — force correction regardless of suppression
          this._mismatchSince = null;
          this.suppression.suppress(this.expectedPlayState);
          if (this.expectedPlayState === "playing") {
            this._play();
          } else {
            this._pause();
          }
        }
      } else {
        this._mismatchSince = null;
      }
    }, 100);

    // No visibilitychange handler here on purpose. The room is canonical:
    // a returning tab must take its truth from server broadcasts (sync
    // correction at 1 Hz, state heartbeat at 5 s, drift-report → seek
    // command), never echo its own stale getCurrentTime() back — the
    // IFrame's cached position can lag by tens of seconds while the
    // postMessage queue drains, and the server rebroadcasts that position
    // to every peer. If the player actually changed state (e.g. user
    // paused via OS media keys), _onPlayerStateChange handles it once the
    // IFrame's queued events flush. Clock-offset resync on return is
    // owned by ClockSync's own visibilitychange listener.

    // SponsorBlock skip check
    this._lastSkippedUUID = null;
    if (this.sponsorCheckInterval) clearInterval(this.sponsorCheckInterval);
    this.sponsorCheckInterval = setInterval(() => {
      if (!this.player || this._isLive || this.sponsorSegments.length === 0) return;
      const pos = this._getCurrentTime();
      this._lastSkippedUUID = SponsorBlock.checkSponsorSkip(
        pos,
        this.sponsorSegments,
        this._lastSkippedUUID,
        (t) => this._seekTo(t),
        (cat, onUndo) => showSkipToast(cat, onUndo)
      );
    }, 250);
  },

  // Joined-while-paused overlay. The YouTube embed, before the tab has
  // received any user gesture, sometimes renders as a frozen black box
  // that even swallows its own native play-button clicks — so we lay
  // our own overlay on top. The click activates the tab for autoplay;
  // we don't start playback here because the room state is paused.
  // Skipped if the user has already interacted with this document
  // (`navigator.userActivation.hasBeenActive`).
  _maybeShowReadyOverlay(position) {
    if (this.sourceType !== "youtube") return;
    // If the user has already interacted with the doc since load,
    // the embed will be fully interactive — no overlay needed.
    if (navigator.userActivation?.hasBeenActive) return;
    if (document.getElementById("ext-placeholder")) return;
    // Don't stack with the other overlays.
    if (this.el.querySelector(".byob-click-to-play")) return;
    if (this.el.querySelector(".byob-join-ready")) return;
    // Never obscure a video that's actually playing locally.
    if (this._isLocallyPlaying()) return;

    // The "Click to join" overlay supersedes any in-flight "Re-syncing…"
    // pill — playback is paused waiting on the user, so the syncing
    // status is misleading. Bypass the deferred-hide grace.
    this._hideSyncingOverlayNow?.();
    // The join-ready overlay takes over the surface from us.
    this._hideLoadingOverlay();
    const overlay = document.createElement("div");
    overlay.className = "byob-join-ready";
    // Background layer: video thumbnail (so the user sees the video even
    // while the YouTube embed is still a black box), dimmed underneath
    // the call-to-action.
    const thumbBg = this._lastThumb
      ? `background-image:url(${JSON.stringify(this._lastThumb)});background-size:cover;background-position:center;`
      : "";
    overlay.style.cssText = `position:absolute;inset:0;z-index:10;display:flex;align-items:center;justify-content:center;cursor:pointer;background:#000;${thumbBg}`;

    const dim = document.createElement("div");
    dim.style.cssText = "position:absolute;inset:0;background:rgba(0,0,0,0.55);";
    overlay.appendChild(dim);

    const btn = document.createElement("div");
    btn.style.cssText = "position:relative;display:flex;flex-direction:column;align-items:center;gap:8px;";
    btn.innerHTML = `
      <div style="width:64px;height:64px;border-radius:50%;background:rgba(255,255,255,0.9);display:flex;align-items:center;justify-content:center;">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="#000"><polygon points="6,3 20,12 6,21"/></svg>
      </div>
      <span style="color:white;font-size:14px;font-weight:600;text-shadow:0 1px 3px rgba(0,0,0,0.5);">Click to join the room</span>
      <span style="color:white;opacity:0.8;font-size:11px;text-shadow:0 1px 3px rgba(0,0,0,0.5);">Video is paused — you'll start playing when the host does</span>
    `;
    overlay.appendChild(btn);

    overlay.addEventListener("click", () => {
      overlay.remove();
      // Poke the YouTube embed with a tiny play-then-pause so the iframe
      // fully initializes (loads the first frame, shows its thumbnail,
      // accepts later playVideo() without a gesture). `_loadingPaused`
      // tells the onStateChange handler to swallow the resulting pause
      // event rather than echoing it to the server.
      if (this.player?.play && this.player?.pause) {
        this._loadingPaused = true;
        try { this.player.play(); } catch (_) {}
        setTimeout(() => {
          try { this.player.pause(); } catch (_) {}
          if (position != null) this._seekTo(position);
        }, 150);
      }
    }, { once: true });

    this.el.appendChild(overlay);
  },

  _showClickToPlay(position) {
    if (document.getElementById("ext-placeholder") || this.player?.isPlaceholder) return;
    this.el.querySelector(".byob-click-to-play")?.remove();
    this._hideSyncingOverlayNow?.();
    this._hideLoadingOverlay();

    // Leave the provider's native controls reachable. Unlike the old
    // pass-through graphic, these controls also work with a blank iframe
    // and are reachable by keyboard when autoplay never initializes.
    const overlay = document.createElement("div");
    overlay.className = "byob-click-to-play";
    overlay.style.cssText = "position:absolute;inset:0;z-index:20;pointer-events:none;display:flex;align-items:flex-end;justify-content:center;padding:16px;";
    const panel = document.createElement("div");
    panel.setAttribute("role", "group");
    panel.setAttribute("aria-label", "Playback recovery");
    panel.style.cssText = "pointer-events:auto;background:rgba(0,0,0,0.9);color:white;border-radius:8px;padding:12px;max-width:360px;display:flex;flex-wrap:wrap;justify-content:center;gap:8px;";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    status.style.cssText = "flex-basis:100%;margin:0;text-align:center;font:500 13px/1.4 system-ui;";
    status.textContent = this.isReady ? "Playback hasn’t started on this device." : "The video player hasn’t finished loading.";
    panel.appendChild(status);
    const play = document.createElement("button");
    play.type = "button";
    play.className = "btn btn-primary btn-sm min-h-11";
    play.textContent = "Start playback";
    play.disabled = !this.isReady || !this.player || this.expectedPlayState !== "playing";
    play.addEventListener("click", () => {
      if (!this.isReady || !this.player || this.expectedPlayState !== "playing") return;
      this.suppression.suppress("playing");
      this._seekTo(this._expectedPlaybackPosition(position));
      this._play();
      this._retryPlayOrShowOverlay(position);
    });
    panel.appendChild(play);
    const reload = document.createElement("button");
    reload.type = "button";
    reload.className = "btn btn-neutral btn-sm min-h-11";
    reload.textContent = "Reload player";
    // A local page reload rebuilds even an iframe whose onReady never fired,
    // retaining the guest cookie/tab identity and the canonical room state.
    reload.addEventListener("click", () => window.location.reload());
    panel.appendChild(reload);
    const dialog = document.getElementById("byob-autoplay-help");
    if (dialog) {
      const help = document.createElement("button");
      help.type = "button";
      help.className = "btn btn-ghost btn-sm min-h-11";
      help.textContent = "Autoplay help";
      help.addEventListener("click", () => dialog.showModal());
      panel.appendChild(help);
    }
    overlay.appendChild(panel);
    this.el.appendChild(overlay);
  },

  _maybeShowAutoplayHelp() {
    // Mobile browsers (iOS Safari, Android Chrome, etc.) don't support
    // the desktop "always allow autoplay for this site" toggle the
    // dialog walks the user through — autoplay is gated per-gesture
    // there regardless of any setting. Showing the help would just
    // confuse mobile users with instructions that don't apply, so
    // skip it entirely on touch-primary devices.
    const isMobile =
      typeof window !== "undefined" &&
      (window.matchMedia?.("(pointer: coarse)")?.matches ||
        /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || ""));
    if (isMobile) return;

    try {
      if (localStorage.getItem("byob_autoplay_help_dismissed") === "1") return;
    } catch (_) {
      // localStorage disabled — show once per page load via a session flag
      if (window.__byob_autoplay_help_shown) return;
      window.__byob_autoplay_help_shown = true;
    }

    const dialog = document.getElementById("byob-autoplay-help");
    if (!dialog || dialog.open) return;
    try {
      dialog.showModal();
    } catch (_) {
      // <dialog> not supported — bail silently
      return;
    }

    // Capture dismissal: if the "don't show again" box is checked (default
    // true), persist that choice so we don't nag on subsequent blocks.
    const onClose = () => {
      const check = document.getElementById("byob-autoplay-help-dont-show");
      if (check && check.checked) {
        try {
          localStorage.setItem("byob_autoplay_help_dismissed", "1");
        } catch (_) {}
      }
      dialog.removeEventListener("close", onClose);
    };
    dialog.addEventListener("close", onClose);
  },

  // Player abstraction — delegate to unified player interface
  _getCurrentTime() {
    return this.player?.getCurrentTime?.() || 0;
  },

  _seekTo(seconds) {
    if (this.sourceType === "youtube" && this._isLive) return;
    this._programmaticSeek = { position: seconds, issuedAt: performance.now() };
    this.player?.seek?.(seconds);
  },

  _play() {
    // A stuck iframe may restart its timeline when programmatically nudged.
    // The next position is recovery output, not evidence of a user scrub.
    this._seekDetectorNeedsBaseline = true;
    this.player?.play?.();
  },

  // True iff the YouTube/direct player is actually playing or buffering
  // right now. Used to suppress "click to play" overlays that would
  // otherwise sit on top of a live video.
  _isLocallyPlaying() {
    const s = this.player?.getState?.();
    return s === "playing" || s === "buffering";
  },

  // ── "Syncing…" overlay ────────────────────────────────────────────────
  // Shown briefly when the player is mid-correction:
  //   * Initial join's seek+play (_applyPendingState)
  //   * Server commanded a seek (SYNC_SEEK_COMMAND handler — covers both
  //     SyncDecision-issued seeks and personalised user-seek commands)
  // pointer-events: none — purely informational, doesn't block interaction.
  // Auto-hides on next "playing" state change, or after 3 s safety timeout
  // (whichever is first). Re-showing while already visible just resets the
  // safety timer, so the multi-seek L-learning sequence on join displays
  // continuously rather than flickering.
  _showSyncingOverlay(text = "Syncing…") {
    if (this.el.querySelector(".byob-click-to-play")) return;
    if (this.el.querySelector(".byob-join-ready")) return;
    // Placeholder players (extension-required content with no real
    // <video> on this peer) don't actually sync — the extension peer
    // in another tab does. The pill would be misleading next to the
    // "Open Player Window" placeholder UI which has its own status
    // text ("Waiting for external player…").
    if (this.player?.isPlaceholder) return;
    // While paused, show the pill ONCE per pause session (first sync
    // command after the pause), then suppress subsequent shows so we
    // don't get a flicker of repeating Re-syncing… pills as the
    // server's per-peer commands cascade across paused clients. The
    // flag is reset whenever play_state transitions through pause→
    // play→pause, so each fresh paused session gets one pill.
    const isPaused =
      this.expectedPlayState === "paused" ||
      this.player?.getState?.() === "paused";
    if (isPaused) {
      if (this._pausedSyncPillShown) return;
      this._pausedSyncPillShown = true;
    }

    // Stamp the moment of this show — the deferred hide uses this to
    // keep the overlay visible for at least SYNCING_MIN_LIFETIME_MS
    // past the latest show. Cascading sync seeks within that window
    // therefore see the overlay as one continuous element instead of
    // flickering between hides and shows.
    this._lastSyncingShownAt = performance.now();
    if (this._syncingHideTimer) {
      clearTimeout(this._syncingHideTimer);
      this._syncingHideTimer = null;
    }

    let overlay = this.el.querySelector(".byob-syncing");
    if (overlay) {
      const labelEl = overlay.querySelector("[data-byob-syncing-label]");
      if (labelEl && labelEl.textContent !== text) labelEl.textContent = text;
    } else {
      if (!document.getElementById("byob-syncing-style")) {
        const style = document.createElement("style");
        style.id = "byob-syncing-style";
        style.textContent = "@keyframes byob-spin { to { transform: rotate(360deg); } }";
        document.head.appendChild(style);
      }
      overlay = document.createElement("div");
      overlay.className = "byob-syncing";
      // Compact bottom-right pill — same anchor area as the autoplay
      // countdown wheel — instead of a full-screen dimming overlay.
      // Doesn't obscure the video; just signals "background sync in
      // progress". pointer-events:none keeps clicks passing through.
      // Background uses daisyUI's --color-primary (purple) so the
      // pill reads as a byob branded indicator rather than a generic
      // dark chip.
      overlay.style.cssText = [
        "position:absolute",
        "bottom:16px",
        "right:16px",
        "z-index:30",
        "display:flex",
        "align-items:center",
        "gap:8px",
        "padding:6px 12px 6px 8px",
        "background:var(--color-primary, oklch(58% 0.233 277.117))",
        "border-radius:9999px",
        "box-shadow:0 2px 12px rgba(0,0,0,0.5)",
        "color:var(--color-primary-content, white)",
        "font:600 12px/1 system-ui",
        "pointer-events:none",
        "transition:opacity 200ms",
      ].join(";");
      overlay.innerHTML =
        `<svg width="16" height="16" viewBox="0 0 24 24" style="animation:byob-spin 0.8s linear infinite;flex:0 0 auto">` +
        `<circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.3)" stroke-width="3" fill="none"/>` +
        `<path d="M12 2 a10 10 0 0 1 10 10" stroke="white" stroke-width="3" fill="none" stroke-linecap="round"/>` +
        `</svg>` +
        `<span data-byob-syncing-label>${text}</span>`;
      this.el.appendChild(overlay);
    }

    // Safety auto-hide so a stuck convergence doesn't leave the
    // overlay visible forever. 5 s covers ~3 cascading seeks.
    if (this._syncingTimer) clearTimeout(this._syncingTimer);
    this._syncingTimer = setTimeout(() => this._hideSyncingOverlayNow(), 5000);
  },

  // Public hide — defers the actual removal so a cascading sync seek
  // arriving within MIN_LIFETIME of the last show keeps the overlay
  // continuously visible. Use this from "playing" state changes.
  _hideSyncingOverlay() {
    const SYNCING_MIN_LIFETIME_MS = 1500;
    const elapsed = performance.now() - (this._lastSyncingShownAt || 0);
    if (elapsed >= SYNCING_MIN_LIFETIME_MS) {
      this._hideSyncingOverlayNow();
      return;
    }
    if (this._syncingHideTimer) return; // already pending
    this._syncingHideTimer = setTimeout(
      () => this._hideSyncingOverlay(),
      SYNCING_MIN_LIFETIME_MS - elapsed
    );
  },

  // Bypass the lifetime gate. Used by the safety timeout and the
  // call sites that genuinely want the overlay gone immediately
  // (e.g. video unloaded, click-to-play taking over).
  _hideSyncingOverlayNow() {
    if (this._syncingTimer) {
      clearTimeout(this._syncingTimer);
      this._syncingTimer = null;
    }
    if (this._syncingHideTimer) {
      clearTimeout(this._syncingHideTimer);
      this._syncingHideTimer = null;
    }
    const overlay = this.el.querySelector(".byob-syncing");
    if (!overlay) return;
    overlay.style.opacity = "0";
    setTimeout(() => overlay.remove(), 200);
  },

  // Full-surface "Loading…" overlay shown from _loadVideo until the
  // player fires its first stable state (playing or paused). Mirrors
  // _showSyncingOverlay's structure but full-screen with a thumbnail
  // background, not a corner pill. Cosmetic only — pointer-events:none.
  // 250 ms minimum lifetime prevents a flicker on the fast
  // loadVideoById reuse path. z-index 10 matches the existing
  // interactive overlays (byob-join-ready, byob-click-to-play) —
  // they never coexist with us (early-returns + preemptive hide
  // wired into both install paths).
  _showLoadingOverlay(thumbnailUrl) {
    if (this.player?.isPlaceholder) return;
    if (this.el.querySelector(".byob-join-ready")) return;
    if (this.el.querySelector(".byob-click-to-play")) return;
    if (this.el.querySelector(".byob-loading")) return;

    // The byob-spin @keyframes is lazy-injected inside _showSyncingOverlay.
    // The loading overlay typically runs FIRST on a fresh video (before
    // any syncing pill ever fires), so we have to inject it ourselves.
    if (!document.getElementById("byob-syncing-style")) {
      const style = document.createElement("style");
      style.id = "byob-syncing-style";
      style.textContent = "@keyframes byob-spin { to { transform: rotate(360deg); } }";
      document.head.appendChild(style);
    }

    this._loadingShownAt = performance.now();
    if (this._loadingHideTimer) {
      clearTimeout(this._loadingHideTimer);
      this._loadingHideTimer = null;
    }

    const overlay = document.createElement("div");
    overlay.className = "byob-loading";
    const thumbBg = thumbnailUrl
      ? `background-image:url(${JSON.stringify(thumbnailUrl)});background-size:cover;background-position:center;`
      : "";
    overlay.style.cssText = [
      "position:absolute",
      "inset:0",
      "z-index:10",
      "display:flex",
      "flex-direction:column",
      "align-items:center",
      "justify-content:center",
      "gap:12px",
      "background:#000",
      "pointer-events:none",
      thumbBg,
    ].join(";");

    const dim = document.createElement("div");
    dim.style.cssText = "position:absolute;inset:0;background:rgba(0,0,0,0.55);";
    overlay.appendChild(dim);

    const stack = document.createElement("div");
    stack.style.cssText = "position:relative;display:flex;flex-direction:column;align-items:center;gap:10px;";
    stack.innerHTML =
      `<svg width="32" height="32" viewBox="0 0 24 24" style="animation:byob-spin 0.8s linear infinite">` +
      `<circle cx="12" cy="12" r="10" stroke="rgba(255,255,255,0.3)" stroke-width="3" fill="none"/>` +
      `<path d="M12 2 a10 10 0 0 1 10 10" stroke="white" stroke-width="3" fill="none" stroke-linecap="round"/>` +
      `</svg>` +
      `<span style="font:600 13px/1 system-ui;color:rgba(255,255,255,0.9)">Loading…</span>`;
    overlay.appendChild(stack);

    this.el.appendChild(overlay);

    // Watchdog: poll the player state every 500 ms and hide the overlay
    // if the player is already playing or paused. The primary hide is
    // event-driven (_onPlayerStateChange), but the YT IFrame sometimes
    // doesn't re-emit state events when loadVideoById is called for the
    // same video already playing (notably after an LV reconnect that
    // re-runs `_loadVideo` against the live player). Without the
    // watchdog the overlay would sit forever in that case.
    if (this._loadingWatchdog) clearInterval(this._loadingWatchdog);
    this._loadingWatchdog = setInterval(() => {
      const s = this.player?.getState?.();
      if (s === "playing" || s === "paused") {
        this._hideLoadingOverlay();
      }
    }, 500);
  },

  // Hide the loading overlay. Honors a 250 ms minimum lifetime so the
  // fast YouTube loadVideoById reuse path doesn't flicker the overlay
  // in and out within a few hundred ms.
  _hideLoadingOverlay() {
    const overlay = this.el.querySelector(".byob-loading");
    if (!overlay) {
      // No overlay to remove, but still clean up the watchdog so an
      // orphaned interval doesn't keep polling after the final hide.
      if (this._loadingWatchdog) {
        clearInterval(this._loadingWatchdog);
        this._loadingWatchdog = null;
      }
      return;
    }

    const LOADING_MIN_LIFETIME_MS = 250;
    const elapsed = performance.now() - (this._loadingShownAt || 0);
    if (elapsed < LOADING_MIN_LIFETIME_MS) {
      if (this._loadingHideTimer) return;
      this._loadingHideTimer = setTimeout(
        () => this._hideLoadingOverlay(),
        LOADING_MIN_LIFETIME_MS - elapsed
      );
      return;
    }

    if (this._loadingHideTimer) {
      clearTimeout(this._loadingHideTimer);
      this._loadingHideTimer = null;
    }
    if (this._loadingWatchdog) {
      clearInterval(this._loadingWatchdog);
      this._loadingWatchdog = null;
    }
    overlay.remove();
  },

  // Tell the server we've loaded the current media item. Called
  // from each player adapter's onReady (which fires regardless of
  // whether autoplay succeeded) AND as a belt-and-suspenders signal
  // from the first stable state in _onPlayerStateChange. Idempotent
  // per item_id via _loadedReportedFor — autoplay-blocked peers
  // therefore still release the server's ready-then-play hold even
  // though they can't actually start playing until the user clicks.
  _signalLoaded() {
    const itemId = this._currentItemId;
    if (!itemId) return;
    if (this._loadedReportedFor === itemId) return;
    this._loadedReportedFor = itemId;
    this.pushEvent(LV_EVT.EV_VIDEO_LOADED, { item_id: itemId });
  },

  // Preconnect to the hosts a YouTube embed pulls from and kick off the
  // IFrame API load immediately, so the first video's player is created
  // against an already-warm connection + ready window.YT instead of a
  // cold start. The API loader is a page-level singleton, so this is a
  // no-op if a previous mount (or the first _loadVideo) already started
  // it. Idempotent: each preconnect link is added at most once.
  _warmUpPlayback() {
    try {
      const hosts = [
        "https://www.youtube.com",
        "https://s.ytimg.com",
        "https://i.ytimg.com",
      ];
      for (const href of hosts) {
        if (
          document.head.querySelector(
            `link[rel="preconnect"][data-byob-preconnect="${href}"]`
          )
        ) {
          continue;
        }
        const link = document.createElement("link");
        link.rel = "preconnect";
        link.href = href;
        link.dataset.byobPreconnect = href;
        document.head.appendChild(link);
      }
      // Fire-and-forget — we don't await; we just want the script fetch
      // happening now so it overlaps room render and the user's first
      // interaction. Swallow errors (non-YouTube rooms still benefit from
      // the preconnects; a failed API load is the same as the lazy path).
      loadYouTubeAPI().catch(() => {});
    } catch (_) {}
  },

  // Push the current tab visibility to the server, deduped so we only
  // emit on actual transitions (plus the initial mount report). Sent
  // synchronously from the visibilitychange handler — that fires at the
  // moment of transition, before the browser fully throttles this tab's
  // timers, so the "I'm now hidden" signal reliably gets out even though
  // subsequent drift reports will be throttled.
  _reportVisibility() {
    const hidden = !!document.hidden && !document.pictureInPictureElement;
    if (hidden === this._lastReportedHidden) return;
    this._lastReportedHidden = hidden;
    this.pushEvent(LV_EVT.EV_VIDEO_VISIBILITY, { hidden });
  },

  // Push a single drift report to the server. Called both by the
  // regular cadence interval AND immediately when a sync seek lands
  // (so SyncDecision can fire the next compensating seek without
  // waiting for the next cadence tick — typically ~250 ms shaved off
  // each cascade iteration). `observed_l_ms` and `_seekIssuedAt` are
  // cleared after sending so a stale value doesn't get re-applied.
  _pushDriftReport() {
    if (!this.player || !this.isReady) return;
    if (!this.clockSync?.isReady?.()) return;
    if (this._isLive) return;
    // Placeholder players (extension-required content with no real
    // <video> attached on this peer) have getCurrentTime = 0 forever.
    // Reporting that as drift would tell the server we're 136 s behind
    // a 136-s-into-the-video room, triggering an endless seek cascade
    // at a no-op shell. Stay silent — the extension peer in another
    // tab is the one actually playing and reporting drift.
    if (this.player?.isPlaceholder) return;
    const state = this.player.getState?.();
    const observedL = this._lastObservedL;
    this._lastObservedL = 0;
    this._seekIssuedAt = 0;

    // While paused the player position is frozen, but our expected
    // position calc (`serverPosition + wall-clock elapsed`) keeps
    // advancing — producing a sawtooth that ramps ever more
    // negative until the server fires a (pointless) sync seek to
    // "fix" it, which only resets the sawtooth and starts the cycle
    // over. Pin reported drift to 0 while paused so neither the
    // server's SyncDecision nor the panel sees fake drift.
    //
    // Same hazard during the post-ended → autoplay-advance window:
    // expectedPlayState is null and state is "ended" (neither matches
    // "paused"), but the player is sitting at ~duration while the
    // server may have collapsed expected back to 0 — reporting a
    // 200-second drift would trigger SyncDecision to "rewind to 0"
    // before the next video loads.
    const isPaused =
      this.expectedPlayState === "paused" ||
      state === "paused" ||
      state === "ended" ||
      this._endedFired;

    // Always recompute drift from the current player position. The
    // reconcile loop's `lastDriftMs` only refreshes every 100 ms, so
    // an out-of-cadence post-seek report could otherwise ship the
    // PRE-seek value and trigger a spurious SyncDecision cascade.
    const driftMs = isPaused
      ? 0
      : (this.reconcile.measureDriftMs?.() ?? this.reconcile.lastDriftMs ?? 0);

    // Tell the server when this tab is sitting on a press-to-play
    // overlay — peers' user-list rows show a pause glyph for users
    // who haven't unlocked autoplay yet, so they know not to wait.
    const gestureBlocked = !!(
      this.el.querySelector(".byob-join-ready") ||
      this.el.querySelector(".byob-click-to-play")
    );
    this.pushEvent(LV_EVT.EV_VIDEO_DRIFT_REPORT, {
      drift_ms: Math.round(driftMs),
      offset_ms: 0, // legacy passthrough (extension still computes one)
      rtt_ms: Math.round(this.clockSync.getMedianRttMs?.() || 0),
      noise_floor_ms: Math.round(this.reconcile.noiseFloorEmaMs || 0),
      observed_l_ms: Math.round(observedL),
      gesture_blocked: gestureBlocked,
      play_state: state || "unstarted",
      playing: state === "playing",
      hidden: !!document.hidden && !document.pictureInPictureElement,
    });
  },

  _pause() {
    this.player?.pause?.();
  },

  _setPlaybackRate(rate) {
    this.player?.setPlaybackRate?.(rate);
  },

  // ── Synced playback speed ────────────────────────────────────────────

  // Apply the room's canonical speed to the current player. Called on load
  // and on every `sync:rate`. The rate we ask for isn't always the rate we
  // get: YouTube honors only the values in getAvailablePlaybackRates(), so
  // a 0.9× picked on another client's fine-grained slider snaps to the
  // nearest supported step here. Both the requested and the snapped value
  // are remembered so `_onYTPlaybackRateChange` can recognize the snap as
  // our own doing instead of reading it as a fresh user action.
  _applyRoomRate() {
    const target = this._snapRate(this._roomRate || 1.0);
    this._appliedRate = target;
    this._appliedRateAt = Date.now();
    this._setPlaybackRate(target);
  },

  // Nearest rate the current player will actually accept. Players that
  // take any rate (direct <video>, Vimeo) report no list — pass through.
  _snapRate(rate) {
    const available = this.player?.getAvailablePlaybackRates?.();
    if (!available) return rate;
    return available.reduce(
      (best, r) => (Math.abs(r - rate) < Math.abs(best - rate) ? r : best),
      available[0],
    );
  },

  // Server pushed a new canonical speed (someone changed it). Apply it and
  // toast when it originated from another user.
  _onSyncRate(data) {
    const rate = typeof data?.rate === "number" ? data.rate : 1.0;
    if (typeof data.current_time === "number") {
      this.reconcile.setServerState(data.current_time, data.server_time, this.clockSync, { rate });
    } else {
      this.reconcile.setPlaybackRate(rate, data.server_time);
    }
    this._roomRate = rate;
    this._applyRoomRate();
    if (data?.user_id && data.user_id !== this.userId) {
      showToast(`Speed set to ${this._formatRate(rate)}`);
    }
  },

  // YouTube's native speed control changed the rate. Two things have to be
  // told apart here, or the room melts down into a rate-change storm:
  //
  //   1. The echo of a rate *we* just applied — including a snapped one
  //      (asked 0.9×, YouTube gave 1×). Broadcasting that would push the
  //      snapped value back to the room, every client would snap it again,
  //      and the room would ping-pong forever. Swallowed by the quiet
  //      window after our own apply.
  //   2. A genuine pick from the gear menu or speed slider. Broadcast —
  //      but debounced, because dragging YouTube's slider fires an event
  //      per 0.05 step and only the value it settles on matters.
  _onYTPlaybackRateChange(rate) {
    if (typeof rate !== "number") return;
    if (Date.now() - (this._appliedRateAt || 0) < RATE_ECHO_QUIET_MS) return;
    if (Math.abs(rate - (this._appliedRate ?? this._roomRate ?? 1.0)) < 0.001) return;

    this._appliedRate = rate;
    clearTimeout(this._rateBroadcastTimer);
    this._rateBroadcastTimer = setTimeout(() => {
      this._roomRate = rate;
      this.pushEvent(LV_EVT.EV_VIDEO_RATE, { rate });
    }, RATE_BROADCAST_DEBOUNCE_MS);
  },

  _formatRate(rate) {
    // 1 -> "1×", 1.5 -> "1.5×", 1.25 -> "1.25×"
    return `${parseFloat(Number(rate).toFixed(2))}×`;
  },

  // ── YouTube volume preference (per-browser, never synced) ────────────

  _loadYtVolumePref() {
    try {
      const pref = JSON.parse(localStorage.getItem("byob_yt_volume") || "null");
      if (!pref || typeof pref.volume !== "number") return null;
      return { volume: pref.volume, muted: !!pref.muted };
    } catch (_) {
      return null;
    }
  },

  // Restore the saved volume + mute state onto a freshly-loaded YT player.
  _applyYtVolumePref() {
    if (this.sourceType !== "youtube" || !this.player) return;
    const pref = this._loadYtVolumePref();
    if (!pref) return;
    try {
      this.player.setVolume?.(pref.volume);
      if (pref.muted) this.player.mute?.();
      else this.player.unMute?.();
      // Seed the de-dupe key so the poll doesn't immediately re-persist
      // the value we just applied.
      this._lastPersistedVolume = `${Math.round(pref.volume)}:${pref.muted ? 1 : 0}`;
    } catch (_) {}
  },

  // The YT IFrame API has no volume-change event, so poll and persist only
  // when the value actually changes. Idempotent — clears any prior timer.
  _startYtVolumePoll() {
    if (this.sourceType !== "youtube") return;
    if (this._ytVolumePollInterval) clearInterval(this._ytVolumePollInterval);
    this._ytVolumePollInterval = setInterval(() => this._saveYtVolumePref(), 3000);
  },

  _saveYtVolumePref() {
    if (this.sourceType !== "youtube" || !this.player) return;
    let volume, muted;
    try {
      volume = this.player.getVolume?.();
      muted = this.player.isMuted?.();
    } catch (_) {
      return;
    }
    if (typeof volume !== "number") return;
    const key = `${Math.round(volume)}:${muted ? 1 : 0}`;
    if (key === this._lastPersistedVolume) return;
    this._lastPersistedVolume = key;
    try {
      localStorage.setItem(
        "byob_yt_volume",
        JSON.stringify({ volume: Math.round(volume), muted: !!muted })
      );
    } catch (_) {}
  },

  _sizePlayer() {
    // Size player to fill width at 16:9, but cap by available height on desktop.
    // On mobile (stacked layout), just use 16:9 from width without height capping.
    const sizer = this.el.parentElement;
    const availW = sizer.clientWidth;
    if (sizer.hasAttribute("data-popout")) {
      this.el.style.width = availW + "px";
      this.el.style.height = sizer.clientHeight + "px";
      return;
    }
    const isDesktop = window.innerWidth >= 1024; // lg breakpoint
    let w = availW;
    let h = w * 9 / 16;
    if (this.el.closest(".theater-mode")) {
      this.el.style.width = availW + "px";
      this.el.style.height = window.innerHeight + "px";
      return;
    }
    if (isDesktop) {
      const availH = window.innerHeight - 80; // nav + padding
      if (h > availH && availH >= 300) {
        h = availH;
        w = h * 16 / 9;
      }
    }
    h = Math.max(150, h);
    if (!isDesktop) w = availW; // on mobile, always fill width
    this.el.style.width = w + "px";
    this.el.style.height = h + "px";
  },
};

export default VideoPlayer;
