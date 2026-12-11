import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from 'playwright-core';
import { build } from 'esbuild';
import { landingSlice } from '../src/round.mjs';
import { alignSample } from './browser-timing.mjs';
import '../scripts/build-web.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp(join(tmpdir(), 'byob-browser-'));
const origin = 'http://127.0.0.1:18791';
const engine = process.env.BYOB_BROWSER || 'chromium';
assert.ok(['chromium', 'firefox'].includes(engine), 'BYOB_BROWSER must be chromium or firefox');
let worker, browser, media;
let logs = '';
try {
  await writeFile(join(temp, '.env'), `TOKEN_SECRET=${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '180', '-c:v', 'libvpx', '-g', '10', '-b:v', '40k', '-c:a', 'libopus', join(temp, 'fixture.webm')]);
  // Leave headroom for popup/autoplay UI tests without naturally ending the queue.
  const video = await readFile(join(temp, 'fixture.webm'));
  media = createServer((request, response) => {
    const headers = { 'Content-Type': 'video/webm', 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes' };
    // Chromium otherwise treats corrective seeks as unseekable and jumps to
    // zero, falsely making the synchronization loop look increasingly late.
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), video.length - 1) : video.length - 1;
    if ((request.headers.range && !range) || start > end) {
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${video.length}` }); response.end(); return;
    }
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${video.length}`;
    response.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
    response.end(request.method === 'HEAD' ? undefined : video.subarray(start, end + 1));
  });
  await new Promise(resolve => media.listen(0, '127.0.0.1', resolve));
  worker = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--local', '--ip', '127.0.0.1', '--port', '18791', '--persist-to', join(temp, 'storage'), '--env-file', join(temp, '.env')], {
    cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Browser Worker startup timeout\n${logs}`)), 30000);
    const receive = chunk => { logs = (logs + chunk).slice(-12000); if (logs.includes('Ready on http://127.0.0.1:18791')) { clearTimeout(timeout); resolve(); } };
    worker.stdout.on('data', receive); worker.stderr.on('data', receive);
    worker.once('error', error => { clearTimeout(timeout); reject(error); });
    worker.once('exit', code => { clearTimeout(timeout); reject(new Error(`Browser Worker exited ${code}\n${logs}`)); });
  });
  browser = await (engine === 'firefox' ? firefox : chromium).launch({
    executablePath: engine === 'firefox' ? process.env.FIREFOX_PATH : process.env.CHROMIUM_PATH || execFileSync('which', ['chromium'], { encoding: 'utf8' }).trim(),
    headless: true,
  });
  console.log(`Browser: ${engine} ${browser.version()}`);
  const errors = [];
  const contexts = await Promise.all([browser.newContext({ viewport: { width: 1280, height: 800 } }), browser.newContext({ viewport: { width: 390, height: 844 } })]);
  for (const context of contexts) context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  for (const context of contexts) await context.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
    const trace = window.__mediaTrace = [];
    const record = (video, event, target) => {
      if (!video.closest('#player')) return;
      trace.push({ event, target, position: video.currentTime, at: Date.now(), seeking: video.seeking, paused: video.paused, rate: video.playbackRate });
      if (trace.length > 60) trace.shift();
    };
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { ...descriptor, set(value) { record(this, 'set', value); descriptor.set.call(this, value); } });
    for (const event of ['seeking', 'seeked', 'loadedmetadata', 'play', 'pause', 'ratechange']) document.addEventListener(event, e => { if (e.target instanceof HTMLMediaElement) record(e.target, event); }, true);
  });
  if (process.env.BYOB_NETWORK_PROFILE === 'delayed') {
    assert.notEqual(process.env.BYOB_HTTP_ONLY, '1', 'the delayed WebSocket profile must not silently test HTTP instead');
    for (const context of contexts) await context.addInitScript(() => {
      const NativeSocket = window.WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(...args) {
          super(...args);
          this.outboundDue = this.inboundDue = 0;
          this.outboundCount = this.inboundCount = 0;
        }
        send(data) {
          // Preserve ordered transport while varying latency deterministically.
          const now = performance.now();
          const delay = 100 + [0, 35, 10, 45, 20][this.outboundCount++ % 5];
          this.outboundDue = Math.max(now + delay, this.outboundDue + 1);
          setTimeout(() => { if (this.readyState === NativeSocket.OPEN) super.send(data); }, this.outboundDue - now);
        }
        addEventListener(type, listener, options) {
          if (type !== 'message') return super.addEventListener(type, listener, options);
          return super.addEventListener(type, event => {
            const now = performance.now();
            const delay = 150 + [45, 10, 20, 0, 35][this.inboundCount++ % 5];
            this.inboundDue = Math.max(now + delay, this.inboundDue + 1);
            setTimeout(() => {
              if (this.readyState === NativeSocket.OPEN) listener.call(this, event);
            }, this.inboundDue - now);
          }, options);
        }
      };
    });
    console.log('Acceptance impairment: ordered WebSocket sends +100–145ms, message callbacks +150–195ms');
  }
  if (process.env.BYOB_HTTP_ONLY === '1') {
    for (const context of contexts) await context.addInitScript(() => {
      window.WebSocket = class { constructor() { throw new DOMException('WebSockets blocked for HTTP acceptance', 'SecurityError'); } };
      const dispatch = EventTarget.prototype.dispatchEvent;
      EventTarget.prototype.dispatchEvent = function (event) {
        if (event.type === 'message' && this.url instanceof URL && this.url.pathname === '/socket/websocket') void window.__httpFrame?.(event.data);
        return dispatch.call(this, event);
      };
    });
    console.log('Acceptance transport: HTTP only; browser WebSocket construction blocked');
  }
  for (const context of contexts) await context.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const mediaCheck = await contexts[0].newPage();
  await mediaCheck.setContent(`<video muted autoplay src="http://127.0.0.1:${media.address().port}/fixture.webm"></video>`);
  await mediaCheck.waitForFunction(() => document.querySelector('video').readyState >= 2);
  const seekPosition = await mediaCheck.evaluate(() => new Promise(resolve => {
    const video = document.querySelector('video');
    video.addEventListener('seeked', () => resolve(video.currentTime), { once: true });
    video.currentTime = 20;
  }));
  assert.ok(Math.abs(seekPosition - 20) < 0.1, `Media fixture cannot seek: ${seekPosition}`);
  const directFixture = await build({ entryPoints: [fileURLToPath(new URL('../../assets/js/players/direct.js', import.meta.url))], bundle: true, format: 'iife', globalName: 'DirectFixture', write: false });
  await mediaCheck.addScriptTag({ content: directFixture.outputFiles[0].text });
  const seekReports = await mediaCheck.evaluate(async url => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const reports = [];
    let ready;
    const loaded = new Promise(resolve => { ready = resolve; });
    const player = DirectFixture.create(container, { onReady: ready, onStateChange() {}, onSeeked: position => reports.push(position) }, { url });
    await loaded;
    // Start another seek before the older completion reaches the adapter.
    // This deterministically exposes stale completion ownership in a real player.
    player.raw.addEventListener('seeked', () => player.seek(12), { capture: true, once: true });
    await new Promise(resolve => {
      const completed = () => {
        if (player.raw.seeking || Math.abs(player.raw.currentTime - 12) > 0.1) return;
        player.raw.removeEventListener('seeked', completed);
        resolve();
      };
      player.raw.addEventListener('seeked', completed);
      player.seek(10);
    });
    const programmatic = [...reports];
    await new Promise(resolve => {
      player.raw.addEventListener('seeked', resolve, { once: true });
      player.raw.currentTime = 14;
    });
    player.destroy();
    return { programmatic, all: reports };
  }, `http://127.0.0.1:${media.address().port}/fixture.webm`);
  assert.deepEqual(seekReports.programmatic, [], 'a stale completion must not turn the newer programmatic seek into a user command');
  assert.equal(seekReports.all.length, 1, 'a subsequent native seek must still reach the room');
  assert.ok(Math.abs(seekReports.all[0] - 14) < 0.1);
  console.log('PASS: overlapping direct seeks retain ownership without swallowing subsequent native seeks');
  const recoveryFixture = await build({ entryPoints: [fileURLToPath(new URL('../../assets/js/hooks/video_player.js', import.meta.url))], bundle: true, format: 'iife', globalName: 'RecoveryFixture', write: false });
  await mediaCheck.addScriptTag({ content: recoveryFixture.outputFiles[0].text });
  await mediaCheck.addStyleTag({ url: `${origin}/assets/app.css` });
  await mediaCheck.evaluate(() => {
    const el = document.createElement('div');
    el.id = 'recovery-fixture';
    el.style.cssText = 'position:relative;width:min(100%,640px);height:360px;background:black;';
    document.body.append(el);
    let state = 'buffering', position = 600;
    const events = [], seeks = [];
    const hook = Object.assign(Object.create(RecoveryFixture.default), {
      el, sourceType: 'youtube', isReady: true, _playerSettled: true,
      expectedPlayState: 'playing', _roomRate: 2,
      clockSync: { isReady: () => true, serverNow: () => 3000 },
      reconcile: { serverPosition: 600, serverTime: 1000, pauseFor() {} },
      suppression: { suppress() {}, shouldSuppress: () => true, cancelSettle() {} },
      _hideSyncingOverlayNow() {}, _hideLoadingOverlay() {}, _hideSyncingOverlay() {},
      pushEvent: (...args) => events.push(args),
      player: { getState: () => state, getCurrentTime: () => position,
        seek(target) { position = target; seeks.push(target); },
        play() { state = 'playing'; hook._onPlayerStateChange('playing'); },
      },
    });
    window.recoveryFixture = { hook, events, seeks };
    hook._showClickToPlay(600);
    hook._onPlayerStateChange('buffering');
  });
  await mediaCheck.getByRole('group', { name: 'Playback recovery' }).waitFor();
  const recoveryScreenshots = await mkdtemp(join(tmpdir(), 'byob-recovery-review-'));
  await mediaCheck.locator('#recovery-fixture').screenshot({ path: join(recoveryScreenshots, 'desktop.png') });
  await mediaCheck.setViewportSize({ width: 390, height: 844 });
  await mediaCheck.locator('#recovery-fixture').screenshot({ path: join(recoveryScreenshots, 'mobile.png') });
  assert.ok(await mediaCheck.getByRole('button', { name: 'Start playback', exact: true }).isEnabled());
  await mediaCheck.getByRole('button', { name: 'Start playback', exact: true }).focus();
  await mediaCheck.keyboard.press('Enter');
  assert.deepEqual(await mediaCheck.evaluate(() => recoveryFixture.events), [], 'local recovery must not broadcast room playback controls');
  assert.deepEqual(await mediaCheck.evaluate(() => recoveryFixture.seeks), [604], 'recovery must use the current canonical position and rate');
  assert.equal(await mediaCheck.locator('.byob-click-to-play').count(), 0, 'actual playback dismisses recovery');
  await mediaCheck.evaluate(() => {
    clearTimeout(recoveryFixture.hook._playRetryTimer);
    recoveryFixture.hook.isReady = false;
    recoveryFixture.hook.player = null;
    recoveryFixture.hook._showClickToPlay(600);
  });
  assert.equal(await mediaCheck.getByRole('button', { name: 'Start playback', exact: true }).isDisabled(), true);
  assert.equal(await mediaCheck.getByRole('button', { name: 'Reload player', exact: true }).isEnabled(), true);
  await Promise.all([
    mediaCheck.waitForEvent('framenavigated', frame => frame === mediaCheck.mainFrame()),
    mediaCheck.getByRole('button', { name: 'Reload player', exact: true }).press('Enter'),
  ]);
  console.log(`PASS: keyboard-accessible buffering/black-player recovery stays local; screenshots: ${recoveryScreenshots}`);
  const liveFixture = await build({ stdin: { contents: `export { default as hook } from './assets/js/hooks/video_player.js'; export { create } from './assets/js/players/youtube.js';`, resolveDir: fileURLToPath(new URL('../../', import.meta.url)) }, bundle: true, format: 'iife', globalName: 'LiveFixture', write: false });
  await mediaCheck.addScriptTag({ content: liveFixture.outputFiles[0].text });
  await mediaCheck.addStyleTag({ url: `${origin}/assets/app.css` });
  await mediaCheck.evaluate(async () => {
    const el = document.createElement('div');
    el.id = 'live-fixture';
    el.style.cssText = 'position:relative;width:min(100%,640px);aspect-ratio:16/9;background:black;';
    document.body.append(el);
    const fixture = window.liveFixture = { seeks: [], reports: [], loads: [], duration: 0, position: 0, state: 1, videoId: 'previous', live: false, playerInfo: {} };
    window.YT = { Player() {} };
    const player = await LiveFixture.create(el, { onLoadStart() {}, onReady() {} }, {
      videoId: 'stream', shouldPlay: true, startSeconds: 0,
      reuse: {
        playerInfo: fixture.playerInfo,
        loadVideoById: args => fixture.loads.push(args),
        getVideoData: () => ({ video_id: fixture.videoId, isLive: fixture.live }),
        getDuration: () => fixture.duration,
        getCurrentTime: () => fixture.position,
        getPlayerState: () => fixture.state,
        seekTo(target) { fixture.seeks.push(target); fixture.position = target - 3; },
        playVideo() { fixture.state = 1; },
      },
    });
    const hook = fixture.hook = Object.assign(Object.create(LiveFixture.hook), {
      el, player, isReady: true, sourceType: 'youtube', _currentItemId: 'stream-item',
      _isLive: true, expectedPlayState: 'playing', userId: 'local',
      clockSync: { isReady: () => true, serverNow: () => 2000 },
      reconcile: { stop() {}, start() {}, setServerState() {}, pauseFor() {} }, suppression: { suppress() {} },
      _retryPlayOrShowOverlay() {}, pushEvent: (...args) => fixture.reports.push(args),
    });
    // Use the real polling callback, but advance it at specific iframe states.
    const nativeInterval = window.setInterval;
    try {
      window.setInterval = (fn, ms) => { if (ms === 500) fixture.tick = fn; };
      hook._startSeekDetector();
    } finally { window.setInterval = nativeInterval; }
    fixture.tick();
    fixture.duration = 900;
    fixture.live = true;
    fixture.tick(); // Still the wrong video in the reused iframe.
    fixture.videoId = 'stream';
    fixture.live = false;
    fixture.duration = 0;
    fixture.tick(); // Correct video, but not yet seekable.
  });
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.loads), [{ videoId: 'stream' }]);
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.seeks), []);
  const resync = mediaCheck.getByRole('button', { name: 'Resync to live' });
  await mediaCheck.evaluate(() => {
    liveFixture.duration = 900;
    liveFixture.tick(); // A /live/ URL alone is not enough to jump to the end.
  });
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.seeks), []);
  await mediaCheck.evaluate(() => {
    const { hook } = liveFixture;
    hook._onServerLiveStatus({ item_id: 'stream-item', is_live: false });
    // A watch URL without YouTube's optional live flag is identified by the
    // growing duration after playback starts.
    hook._lastDurationSample = { dur: 897, at: performance.now() - 3000 };
    hook._sampleLiveStatus();
    liveFixture.tick();
  });
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.seeks), [900]);
  assert.equal(await resync.count(), 0);
  await mediaCheck.evaluate(() => {
    liveFixture.position = 30;
    liveFixture.duration = 920;
    liveFixture.tick();
    liveFixture.hook._onSyncPlay({ user_id: 'peer', time: 0, server_time: 1000 });
    liveFixture.tick();
  });
  await resync.waitFor({ state: 'visible' });
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.seeks), [900], 'DVR rewind must survive remote resume');
  const videoBox = await mediaCheck.locator('#live-fixture').boundingBox();
  const buttonBox = await resync.boundingBox();
  assert.ok(buttonBox.x > videoBox.x + videoBox.width / 2 && buttonBox.x + buttonBox.width < videoBox.x + videoBox.width);
  assert.ok(buttonBox.y > videoBox.y && buttonBox.y + buttonBox.height < videoBox.y + videoBox.height / 2);
  assert.notEqual(await resync.evaluate(button => getComputedStyle(button).backgroundColor), 'rgba(0, 0, 0, 0)');
  await mediaCheck.locator('#live-fixture').screenshot({ path: join(recoveryScreenshots, 'live-resync.png') });
  await mediaCheck.evaluate(() => { liveFixture.duration = 925; });
  await resync.press('Enter');
  await mediaCheck.evaluate(() => liveFixture.tick());
  assert.equal(await resync.count(), 0);
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.seeks), [900, 925], 'resync must use the latest live edge');
  assert.deepEqual(await mediaCheck.evaluate(() => liveFixture.reports), [['video:live_status', { is_live: true, item_id: 'stream-item' }]], 'local DVR controls must not send room seeks');
  await mediaCheck.evaluate(() => {
    liveFixture.playerInfo.progressState = { isAtLiveHead: false };
    liveFixture.position = 50;
    liveFixture.tick();
  });
  await resync.waitFor();
  await mediaCheck.evaluate(() => {
    // The native Live control can report a playable live edge even though
    // elapsed stream duration is still far ahead of the playhead.
    liveFixture.position = liveFixture.duration - 26;
    liveFixture.playerInfo.progressState = { isAtLiveHead: true };
    liveFixture.tick();
    liveFixture.tick();
  });
  assert.equal(await resync.count(), 0, 'YouTube’s native live state must override the raw duration gap');
  await mediaCheck.evaluate(() => {
    liveFixture.playerInfo.progressState = { isAtLiveHead: false };
    liveFixture.position -= 60;
    liveFixture.tick();
  });
  await resync.waitFor();
  await mediaCheck.evaluate(() => liveFixture.hook._onServerLiveStatus({ item_id: 'stream-item', is_live: false }));
  assert.equal(await resync.count(), 0, 'a stream that became a recording must lose the live control');
  await mediaCheck.locator('#live-fixture').evaluate(el => el.remove());
  console.log('PASS: YouTube iframe fixture joins the live edge and keyboard-operable DVR resync stays local');
  const previewFixture = await build({ stdin: { contents: `export { create } from './assets/js/players/extension.js'; export { mountPlayerPreview } from './assets/js/ui/player_preview.js';`, resolveDir: fileURLToPath(new URL('../../', import.meta.url)) }, bundle: true, format: 'iife', globalName: 'PreviewFixture', write: false });
  await mediaCheck.addScriptTag({ content: previewFixture.outputFiles[0].text });
  await mediaCheck.evaluate(() => {
    const container = document.createElement('div');
    container.id = 'external-preview-fixture';
    container.style.cssText = 'position:relative;width:640px;max-width:100%;height:360px;background:var(--color-base-300)';
    document.body.append(container);
    const player = PreviewFixture.create(container, { onReady() {} }, {
      title: '<img src=x onerror=alert(1)>', thumbnailUrl: 'javascript:alert(1)', url: 'https://video.test/movie',
    });
    window.externalPreviewFixture = player;
  });
  assert.equal(await mediaCheck.locator('#external-preview-fixture [data-preview-title]').innerText(), '<img src=x onerror=alert(1)>');
  assert.equal(await mediaCheck.locator('#external-preview-fixture img').count(), 0, 'Shared preview must not render executable thumbnail URLs or HTML titles');
  assert.equal(await mediaCheck.locator('#ext-status').innerText(), 'Waiting for external player...');
  assert.equal(await mediaCheck.locator('#ext-install-btn-inline').isVisible(), true);
  await mediaCheck.evaluate(origin => {
    const container = document.createElement('div'); document.body.append(container);
    const preview = PreviewFixture.mountPlayerPreview(container, { prefix: 'fixture', title: 'Preview title', thumbnailUrl: `${origin}/images/logo.svg` });
    preview.updatePlayback({ status: 'Playing in pop-out window', position: 62, duration: 180 });
  }, origin);
  assert.equal(await mediaCheck.locator('#fixture-time-current').innerText(), '1:02');
  assert.equal(await mediaCheck.locator('#fixture-time-duration').innerText(), '3:00');
  assert.equal(await mediaCheck.locator('[data-preview-image] img').getAttribute('src'), `${origin}/images/logo.svg`);
  await mediaCheck.evaluate(() => externalPreviewFixture.destroy());
  console.log('PASS: shared external/pop-out preview escapes titles, validates thumbnails and formats the live timeline');
  await mediaCheck.close();
  const [alice, bob] = await Promise.all(contexts.map(context => context.newPage()));
  const traces = new Map(), references = new Map();
  for (const page of [alice, bob]) {
    const trace = [], anchors = []; traces.set(page, trace); references.set(page, anchors);
    const recordFrame = (direction, message) => {
        const [, , , event, payload] = JSON.parse(String(message));
        if (direction === 'framereceived' && ['sync:play', 'sync:rate', 'sync:correction', 'sync:heartbeat'].includes(event)) {
          const position = payload.current_time ?? payload.expected_time ?? payload.time;
          if (Number.isFinite(position) && Number.isFinite(payload.server_time)) {
            anchors.push({ position, at: payload.server_time });
            if (anchors.length > 20) anchors.shift();
          }
        }
        if (!['video:seek', 'sync:seek', 'sync:seek_command', 'video:pause', 'sync:pause', 'video:play', 'sync:play', 'sync:rate'].includes(event)) return;
        trace.push({ direction, event, position: payload.position, time: payload.time, rate: payload.rate, current_time: payload.current_time, server_time: payload.server_time });
        if (trace.length > 30) trace.shift();
    };
    await page.exposeFunction('__httpFrame', message => recordFrame('framereceived', message));
    page.on('websocket', socket => {
      for (const direction of ['framesent', 'framereceived']) socket.on(direction, frame => recordFrame(direction, frame.payload));
    });
  }
  const screenshots = await mkdtemp(join(tmpdir(), 'byob-browser-review-'));
  console.log(`Screenshots: ${screenshots}`);
  for (const page of [alice, bob]) {
    await page.goto(origin);
    await page.locator('[data-action="create-room"]').waitFor();
    assert.match(await page.evaluate(() => localStorage.getItem('watchparty_username')), /^[A-Z][a-z]+[A-Z][a-z]+[0-9]{2}$/, 'new visitors receive friendly legacy-style names');
    const homeGap = await page.evaluate(() => document.querySelector('section').getBoundingClientRect().top - document.querySelector('nav').getBoundingClientRect().bottom);
    assert.ok(homeGap >= 24, 'Home information card must be padded below the navigation on desktop and mobile');
    await page.screenshot({ path: join(screenshots, page === alice ? 'home.png' : 'home-mobile.png'), fullPage: true });
  }
  await alice.locator('[data-action="create-room"]').click();
  await alice.waitForURL(/\/room\/[a-z0-9]{8}$/);
  const roomUrl = alice.url();
  await bob.goto(roomUrl);
  for (const page of [alice, bob]) {
    try { await page.waitForFunction(() => document.getElementById('connection-status')?.textContent === ''); }
    catch (error) { throw new Error(`${error.message}; ${JSON.stringify({ errors, page: await page.locator('body').innerText() })}`); }
    assert.ok((await page.locator('#url-input').boundingBox()).width >= 160, 'URL input must remain usable on mobile');
    if (page === bob) {
      const input = await page.locator('#url-input').boundingBox();
      assert.ok(input.height >= 48, 'Mobile URL entry must have a comfortable touch height');
      assert.ok(await page.locator('#url-input').evaluate(element => parseFloat(getComputedStyle(element).fontSize) >= 16), 'Mobile URL text must be readable without focus zoom');
      assert.ok(await page.locator('#room-nav').evaluate(element => parseFloat(getComputedStyle(element).paddingTop) >= 12), 'Mobile toolbar needs top breathing room');
      for (const width of [320, 390, 480]) {
        await page.setViewportSize({ width, height: 844 });
        await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
        assert.ok((await page.locator('#url-input').boundingBox()).width >= width - 32, 'Mobile URL entry must use the available width');
        for (const button of await page.locator('#room-nav button:visible').all()) {
          const target = await button.boundingBox();
          // Firefox can report a 44px DOMRect as 43.999996px.
          assert.ok(Math.round(target.width * 1000) >= 44000 && Math.round(target.height * 1000) >= 44000, `Mobile ${await button.getAttribute('data-action')} needs a 44px target at ${width}px: ${JSON.stringify(target)}`);
        }
        await page.screenshot({ path: join(screenshots, `toolbar-mobile-${width}.png`), fullPage: true });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
      await page.locator('#url-input').fill('https://example.invalid/video');
      const clear = await page.locator('#url-clear-btn').boundingBox();
      assert.ok(clear.width >= 44 && clear.height >= 44, 'Clear URL must also have a comfortable touch target');
      await page.locator('#url-clear-btn').click();
      assert.equal(await page.locator('#url-input').inputValue(), '');
    }
    assert.equal(await page.locator('#theater-label').innerText(), 'Theater mode');
    const label = await page.locator('#theater-label').boundingBox();
    assert.ok(label && label.width > 40 && label.height > 0, 'Theater mode label must remain visibly rendered');
    const toggle = await page.locator('#theater-toggle').boundingBox();
    for (const action of ['round-roulette', 'round-voting', 'settings', 'theme']) {
      const icon = await page.locator(`#room-nav [data-action="${action}"]`).boundingBox();
      assert.ok(toggle.x + toggle.width <= icon.x, `Theater mode must be left of ${action}`);
    }
    assert.equal(await page.locator('[data-action="pause"]').count(), 0, 'No duplicate controls below the player');
    assert.equal(await page.locator('#video-tabs').isVisible(), false);
    assert.equal(await page.locator('#video-toolbar').isVisible(), false);
    assert.equal(await page.locator('#comments-panel').isVisible(), false);
    assert.equal(await page.locator('#description-panel').isVisible(), false);
    assert.equal(await page.locator('#player').innerText(), 'Paste a URL above to start watching');
    const originalPlayer = await page.locator('#player').boundingBox();
    await page.evaluate(() => { window.__originalPlayer = document.getElementById('player'); });
    await page.locator('#theater-toggle').click();
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    const theaterPlayer = await page.locator('#player').boundingBox();
    assert.equal(theaterPlayer.width, page.viewportSize().width);
    assert.equal(theaterPlayer.height, page.viewportSize().height);
    if (theaterPlayer.y !== 0) {
      await page.screenshot({ path: join(screenshots, 'theater-failure.png'), fullPage: true });
      console.log('Theater layout diagnostics', JSON.stringify(await page.evaluate(() => ({ viewport: [innerWidth, innerHeight], scrollY, scrollHeight: document.documentElement.scrollHeight, sizer: document.getElementById('player-sizer').getBoundingClientRect().toJSON(), placeholder: { hidden: document.getElementById('popout-placeholder').hidden, display: getComputedStyle(document.getElementById('popout-placeholder')).display } }))));
    }
    assert.equal(theaterPlayer.y, 0);
    assert.equal(await page.locator('#player').innerText(), `Paste a URL ${page === alice ? 'above' : 'below'} to start watching`);
    if (page === alice) {
      assert.ok((await page.locator('#room-nav').boundingBox()).y < 0, 'Desktop titlebar stays just above the viewport');
      await page.evaluate(() => window.scrollTo(0, 0));
      assert.equal((await page.locator('#room-nav').boundingBox()).y, 0, 'Scroll up reveals the desktop titlebar');
      await page.locator('#player-sizer').evaluate(element => element.scrollIntoView());
      await page.mouse.move(500, 400);
      await page.evaluate(() => window.scrollBy(0, 180));
      await page.mouse.wheel(0, -110);
      await page.waitForFunction(() => document.getElementById('app').dataset.theaterDetent === 'held');
      assert.ok(Math.abs((await page.locator('#player-sizer').boundingBox()).y) < 1, 'A small wheel return settles at the player detent');
      await page.waitForFunction(() => document.getElementById('app').dataset.theaterDetent === 'ready');
      await page.mouse.wheel(0, 700);
      await page.waitForFunction(() => document.getElementById('player-sizer').getBoundingClientRect().top < -300);
      await page.mouse.wheel(0, -1200);
      await page.waitForFunction(() => document.getElementById('app').dataset.theaterDetent === 'held');
      assert.ok(Math.abs((await page.locator('#player-sizer').boundingBox()).y) < 1, 'A large return gesture must stop at the player, not reveal the titlebar');
      await page.waitForFunction(() => document.getElementById('app').dataset.theaterDetent === 'ready');
      await page.mouse.wheel(0, -100);
      await page.waitForFunction(() => document.getElementById('room-nav').getBoundingClientRect().top === 0);
      await page.locator('#player-sizer').evaluate(element => {
        const iframe = document.createElement('iframe');
        iframe.id = 'theater-provider-fixture'; iframe.sandbox = '';
        iframe.srcdoc = '<body style="margin:0;overflow:hidden;background:#111;color:white">Provider iframe</body>';
        iframe.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:40';
        element.append(iframe);
        window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY + 300);
      });
      await page.mouse.move(500, 200);
      await page.mouse.wheel(0, -1200);
      await page.waitForFunction(() => document.getElementById('app').dataset.theaterDetent === 'held');
      assert.ok(Math.abs((await page.locator('#player-sizer').boundingBox()).y) < 1, 'Scroll from an isolated provider iframe must also hit the detent');
      await page.waitForFunction(() => document.getElementById('app').dataset.theaterDetent === 'ready');
      await page.locator('#theater-provider-fixture').evaluate(element => element.remove());
      await page.evaluate(() => window.scrollTo(0, 0));
      assert.equal(await page.locator('#room-nav #theater-toggle').count(), 1);
      assert.ok((await page.locator('#theater-toggle').boundingBox()).height <= 26);
      await page.locator('#player-sizer').evaluate(element => element.scrollIntoView());
    } else {
      assert.equal((await page.locator('#room-nav').boundingBox()).y, theaterPlayer.height, 'Mobile titlebar follows the player');
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollSnapType), 'none');
    }
    for (const selector of ['#room-sidebar']) {
      assert.ok((await page.locator(selector).boundingBox()).y >= theaterPlayer.height, `${selector} must be below the theater player`);
    }
    await page.screenshot({ path: join(screenshots, page === alice ? 'theater-desktop.png' : 'theater-mobile.png'), fullPage: true });
    await page.locator('#theater-toggle').click();
    await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
    assert.equal(await page.evaluate(() => window.__originalPlayer === document.getElementById('player')), true);
    assert.equal((await page.locator('#player').boundingBox()).width, originalPlayer.width);
    assert.equal(await page.locator('#player').innerText(), 'Paste a URL above to start watching');
    await page.evaluate(() => window.scrollTo(0, 0));

    assert.ok(await page.locator('#users-panel .bg-success').count(), 'Connected users have a green status dot');
    await page.screenshot({ path: join(screenshots, page === alice ? 'empty-desktop.png' : 'empty-mobile.png'), fullPage: true });
    await page.locator('[data-action="settings"]').click();
    if (page === alice) await page.waitForFunction(() => document.getElementById('room-api-key')?.value.length > 20);
    assert.ok((await page.locator('#settings-modal .modal-box').boundingBox()).width <= 448);
    assert.equal(await page.locator('#settings-attribution').count(), 1, 'Settings must restore a consolidated attribution footer');
    assert.equal(await page.locator('#settings-attribution #random-video-attribution').count(), 1, 'HackerTube credit belongs in the footer');
    assert.equal(await page.locator('#random-video-attribution').count(), 1, 'Do not duplicate the dataset credit');
    assert.equal(await page.evaluate(() => !!(document.getElementById('stats-for-nerds').compareDocumentPosition(document.getElementById('settings-attribution')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
    for (const [id, href] of [['sponsorblock-attribution', 'https://sponsor.ajay.app'], ['sponsorblock-author', 'https://ajay.app'], ['byob-license', 'https://github.com/joegoldin/byob.video/blob/main/LICENSE'], ['hackertube-attribution', 'https://hackertube.org'], ['hacker-news-attribution', 'https://huggingface.co/datasets/open-index/hacker-news'], ['hackertube-license', 'https://opendatacommons.org/licenses/by/1-0/']]) {
      assert.equal(await page.locator(`#${id}`).getAttribute('href'), href);
      assert.match(await page.locator(`#${id}`).getAttribute('rel'), /noopener/);
    }
    await page.screenshot({ path: join(screenshots, page === alice ? 'settings.png' : 'settings-mobile.png'), fullPage: true, animations: 'disabled' });
    await page.locator('#settings-attribution').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(screenshots, page === alice ? 'settings-credits.png' : 'settings-credits-mobile.png'), fullPage: true, animations: 'disabled' });
    await page.locator('[aria-label="Close settings"]').click();
    await page.locator('[data-action="theme"]').click();
  }
  if (process.env.BYOB_THEATER_ONLY !== '1') {
  await alice.locator('#url-input').fill('not a video URL');
  await alice.waitForFunction(() => document.getElementById('url-preview').textContent.includes('Preview unavailable:'));
  assert.equal(await alice.locator('#notice').isVisible(), false, 'Optional preview failures must not report a rejected room action');
  assert.ok(await alice.locator('#url-preview button[value="queue"]').isVisible(), 'Metadata failure must not remove queue controls');
  await alice.locator('#url-input').fill(`http://localhost:${media.address().port}/fixture.webm`);
  await alice.locator('#url-preview button[value="queue"]').click();
  for (const page of [alice, bob]) {
    try { await page.waitForFunction(() => { const video = document.querySelector('#player video'); return video && !video.paused && video.currentTime > 0.3; }, null, { timeout: 15000 }); }
    catch (error) { throw new Error(`${error.message}; ${JSON.stringify(await page.evaluate(() => { const video = document.querySelector('#player video'); return { body: document.body.innerText, media: video && { source: video.currentSrc, error: video.error?.message, network: video.networkState, ready: video.readyState, paused: video.paused, time: video.currentTime, duration: video.duration }, activated: navigator.userActivation.hasBeenActive }; }))}`); }
  }
  for (const page of [alice, bob]) {
    assert.equal(await page.locator('#comments-tab').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#video-tabs').isVisible(), true);
    assert.equal(await page.locator('#video-toolbar').isVisible(), true);
    await page.locator('#description-tab').click();
    assert.equal(await page.locator('#description-panel').isVisible(), true);
    assert.equal(await page.locator('#comments-panel').isVisible(), false);
    await page.locator('#comments-tab').click();
  }
  await alice.locator('#player video').evaluate(video => video.pause());
  for (const page of [alice, bob]) await page.waitForFunction(() => document.querySelector('#player video')?.paused === true);
  await alice.locator('#player video').evaluate(video => { video.playbackRate = 1.5; });
  for (const page of [alice, bob]) await page.waitForFunction(() => document.querySelector('#player video')?.playbackRate === 1.5);
  const resume = alice.getByRole('button', { name: 'Play video', exact: true });
  await resume.waitFor();
  const [control, playerBox] = await Promise.all([resume.boundingBox(), alice.locator('#player').boundingBox()]);
  assert.ok(Math.abs(control.x + control.width / 2 - playerBox.x - playerBox.width / 2) < 2);
  assert.ok(Math.abs(control.y + control.height / 2 - playerBox.y - playerBox.height / 2) < 2);
  await resume.click();
  for (const page of [alice, bob]) {
    try { await page.waitForFunction(() => document.querySelector('#player video')?.paused === false); }
    catch (error) { throw new Error(`${error.message}; ${JSON.stringify({ traces: [...traces.values()], media: await Promise.all([alice, bob].map(page => page.evaluate(() => ({ trace: window.__mediaTrace, body: document.body.innerText })))) })}`); }
  }
  for (const page of [alice, bob]) await page.waitForFunction(() => {
    const activity = document.getElementById('activity-panel').textContent;
    return activity.includes('paused') && activity.includes('resumed') && activity.includes('changed speed: 1× → 1.5×');
  });
  for (const page of [alice, bob]) assert.equal(await page.locator('#paused-play-button').isVisible(), false, 'Paused overlay must disappear when the room resumes');
  console.log('PASS: centered paused-play control resumes both clients and disappears during playback');
  await alice.evaluate(() => { window.__playingMedia = document.querySelector('#player video'); });
  await alice.locator('#theater-toggle').click();
  assert.equal(await alice.evaluate(() => window.__playingMedia === document.querySelector('#player video') && !window.__playingMedia.paused), true);
  await alice.locator('#theater-toggle').click();
  assert.equal(await alice.evaluate(() => window.__playingMedia === document.querySelector('#player video') && !window.__playingMedia.paused), true);
  await alice.evaluate(() => window.scrollTo(0, 0));

  const popoutSessions = [];
  contexts[0].on('request', request => { if (new URL(request.url()).pathname.startsWith('/session/')) popoutSessions.push(request.url()); });
  if (engine === 'chromium') {
    await alice.evaluate(() => { window.__pipMedia = document.querySelector('#player video'); });
    await alice.getByRole('button', { name: 'Pop out', exact: true }).click();
    await alice.waitForFunction(() => document.pictureInPictureElement === window.__pipMedia);
    assert.equal(await alice.locator('#popout-placeholder').isVisible(), true);
    assert.equal(await alice.evaluate(() => !window.__pipMedia.paused), true);
    await alice.locator('#popout-placeholder button').click();
    await alice.waitForFunction(() => !document.pictureInPictureElement && !document.getElementById('player-sizer').hidden);
    assert.equal(await alice.evaluate(() => document.querySelector('#player video') === window.__pipMedia), true);
    console.log('PASS: native video Picture-in-Picture preserves the playing media element');

    // Exercise the native document window with an actual isolated player realm.
    await alice.evaluate(() => { document.querySelector('#player video').requestPictureInPicture = undefined; });
    await alice.getByRole('button', { name: 'Pop out', exact: true }).click();
    await alice.waitForFunction(() => documentPictureInPicture.window?.document.querySelector('iframe')?.contentDocument?.querySelector('video')?.readyState >= 2);
    await alice.evaluate(() => documentPictureInPicture.window.document.querySelector('iframe').contentDocument.querySelector('video').play());
    assert.equal(await alice.locator('#popout-placeholder').isVisible(), true);
    await alice.locator('#popout-placeholder button').click();
    await alice.waitForFunction(() => document.querySelector('#player video')?.readyState >= 2);
    await alice.locator('#player video').evaluate(video => video.play());
    console.log('PASS: native Document Picture-in-Picture player and close recovery');
  }

  // Force the real popup path even on Chromium, which also supports native PiP.
  await alice.evaluate(() => {
    window.__nativePip = document.querySelector('#player video').requestPictureInPicture;
    document.querySelector('#player video').requestPictureInPicture = undefined;
    Object.defineProperty(window, 'documentPictureInPicture', { configurable: true, value: undefined });
  });
  await contexts[0].addInitScript(() => {
    // Firefox injects into an iframe's initial about:blank document before its URL changes.
    if (window.parent === window && !window.opener) return;
    const play = HTMLMediaElement.prototype.play;
    let unlocked = false;
    HTMLMediaElement.prototype.play = function () {
      // That initial document is replaced, so do not attach the unlock listener to it.
      if (navigator.userActivation.isActive && document.activeElement?.textContent === 'Start playback') unlocked = true;
      if (!unlocked) return Promise.reject(new DOMException('Autoplay blocked for acceptance', 'NotAllowedError'));
      return play.call(this);
    };
  });
  for (const closeInRoom of [true, false]) {
    const originalPlayer = await alice.locator('#player').boundingBox();
    const popupReady = alice.waitForEvent('popup');
    await alice.getByRole('button', { name: 'Pop out', exact: true }).click();
    const popup = await popupReady;
    const frame = popup.frameLocator('iframe');
    await frame.locator('#player video').waitFor();
    try { await frame.getByRole('group', { name: 'Playback recovery' }).waitFor(); }
    catch (error) {
      const diagnostics = await frame.locator('body').evaluate(() => {
        const video = document.querySelector('video'), overlay = document.querySelector('.byob-click-to-play');
        return { path: location.pathname, paused: video?.paused, time: video?.currentTime, ready: video?.readyState,
          play: HTMLMediaElement.prototype.play.toString(),
          overlay: overlay && { rect: overlay.getBoundingClientRect().toJSON(), display: getComputedStyle(overlay).display }, text: document.body.innerText };
      });
      throw new Error(`${error.message}; popup autoplay diagnostics: ${JSON.stringify(diagnostics)}; page errors: ${JSON.stringify(errors)}`);
    }
    assert.equal(await bob.locator('#player video').evaluate(video => video.paused), false, 'Blocked popup autoplay must not pause the room');
    await frame.getByRole('button', { name: 'Autoplay help', exact: true }).click();
    await frame.getByRole('heading', { name: 'Enable playback for this room' }).waitFor();
    if (closeInRoom) await popup.screenshot({ path: join(screenshots, 'popout-autoplay-help.png') });
    await frame.getByRole('button', { name: 'Got it', exact: true }).click();
    await frame.getByRole('button', { name: 'Start playback', exact: true }).press('Enter');
    await frame.getByRole('group', { name: 'Playback recovery' }).waitFor({ state: 'detached' });
    assert.equal(await bob.locator('#player video').evaluate(video => video.paused), false, 'Local recovery must not change room playback');
    await alice.locator('#popout-placeholder').waitFor();
    await alice.waitForFunction(() => document.getElementById('popout-time-duration').textContent === '3:00' && document.getElementById('popout-status').textContent.startsWith('Playing in pop-out'));
    assert.ok(await alice.locator('#popout-preview [data-preview-title]').innerText());
    assert.match(await alice.locator('#popout-status').innerText(), /Playing in pop-out/);
    const placeholder = await alice.locator('#popout-placeholder').boundingBox();
    assert.ok(Math.abs(placeholder.width - originalPlayer.width) < 1 && Math.abs(placeholder.height - originalPlayer.height) < 1, 'Placeholder retains the exact original player rectangle');
    await alice.locator('#theater-toggle').click();
    const theaterPlaceholder = await alice.locator('#popout-placeholder').boundingBox();
    assert.ok(Math.abs(theaterPlaceholder.width - alice.viewportSize().width) < 1);
    assert.ok(Math.abs(theaterPlaceholder.height - alice.viewportSize().height) < 1);
    await alice.locator('#theater-toggle').click();
    await alice.setViewportSize({ width: 1100, height: 800 });
    const resizedPlaceholder = await alice.locator('#popout-placeholder').boundingBox();
    assert.ok(Math.abs(resizedPlaceholder.width / resizedPlaceholder.height - 16 / 9) < 0.01, 'Resized placeholder keeps the standard video aspect ratio');
    await alice.setViewportSize({ width: 390, height: 844 });
    try {
      await alice.waitForFunction(() => {
        const preview = document.getElementById('popout-placeholder');
        return preview.scrollHeight <= preview.clientHeight + 1;
      });
    } catch (error) {
      await alice.screenshot({ path: join(screenshots, 'popout-mobile-overflow.png'), fullPage: true });
      throw new Error(`${error.message}; mobile preview: ${JSON.stringify(await alice.locator('#popout-placeholder').evaluate(preview => ({ height: preview.clientHeight, content: preview.scrollHeight, children: [...preview.querySelectorAll('.player-preview, .alert')].map(child => child.getBoundingClientRect().toJSON()) })))}`);
    }
    const mobilePlaceholder = await alice.locator('#popout-placeholder').boundingBox();
    assert.ok(Math.abs(mobilePlaceholder.width / mobilePlaceholder.height - 16 / 9) < 0.01, 'Mobile preview retains the player aspect ratio');
    if (closeInRoom) await alice.screenshot({ path: join(screenshots, 'popout-placeholder-mobile.png'), fullPage: true });
    await alice.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await alice.locator('#player video').count(), 0, 'Only the pop-out should own a media player');
    assert.equal(await frame.locator('nav').count(), 0, 'The popup must contain only the player');
    const popupPlayer = await frame.locator('#player').boundingBox();
    assert.ok(popupPlayer.width > 300 && popupPlayer.height > 150, 'Player fills the popup');
    if (closeInRoom) {
      await alice.screenshot({ path: join(screenshots, 'popout-placeholder.png'), fullPage: true });
      await popup.screenshot({ path: join(screenshots, 'popout-player.png') });
    }
    const progressBefore = Number.parseFloat(await alice.locator('#popout-progress-fill').evaluate(fill => fill.style.width));
    const before = await frame.locator('video').evaluate(video => video.currentTime);
    await popup.waitForTimeout(1200);
    assert.ok(await frame.locator('video').evaluate((video, before) => video.currentTime > before, before), 'Popup video keeps advancing');
    assert.ok(Number.parseFloat(await alice.locator('#popout-progress-fill').evaluate(fill => fill.style.width)) > progressBefore, 'Room preview timeline advances with the popup');
    if (closeInRoom) await alice.locator('#popout-placeholder button').click();
    else await popup.close();
    await alice.locator('#player-sizer').waitFor();
    await alice.waitForFunction(() => document.querySelector('#player video')?.readyState >= 2);
    await alice.locator('#player video').evaluate(video => video.play());
    for (const page of [alice, bob]) await page.waitForFunction(() => document.querySelector('#player video')?.playbackRate === 1.5);
    await alice.evaluate(() => { document.querySelector('#player video').requestPictureInPicture = undefined; });
  }
  assert.equal(popoutSessions.length, 0, 'Pop-out views must reuse the existing room session, not join again');
  assert.ok((await alice.locator('#player').boundingBox()).width > 300, 'Restored player is sized after revealing its container');
  console.log('PASS: popup autoplay refusal, shared help and keyboard click-to-play recovery remain local');
  console.log('PASS: player-only popup playback, same room connection, close control and browser-close recovery');

  console.log('PASS: both clients render attributed pause, resume and rate activity');
  bob.once('dialog', dialog => dialog.accept('<img src=x onerror=alert(1)>'));
  await bob.locator('[data-action="rename"]').click();
  await alice.locator('[data-action="settings"]').click();
  await alice.waitForFunction(() => document.getElementById('room-api-key')?.value.length > 20);
  assert.equal(await alice.locator('#room-api-key').getAttribute('type'), 'password');
  await alice.locator('[data-action="autoplay-help"]').click();
  await alice.locator('#byob-autoplay-help-dont-show').check();
  await alice.getByRole('button', { name: 'Got it', exact: true }).click();
  await alice.waitForFunction(() => localStorage.getItem('byob_autoplay_help_dismissed') === '1', null, { timeout: 5000 });
  await alice.locator('[data-action="autoplay-help"]').click();
  assert.equal(await alice.locator('#byob-autoplay-help-dont-show').isChecked(), false);
  assert.equal(await alice.evaluate(() => localStorage.getItem('byob_autoplay_help_dismissed')), null);
  await alice.getByRole('button', { name: 'Got it', exact: true }).click();
  await alice.getByText('Stats for nerds', { exact: true }).click();
  await alice.waitForFunction(() => document.getElementById('byob-local-sync-chart')?.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.equal(await alice.locator('#byob-local-sync-chart img').count(), 0, 'peer names must remain text in the rendered chart');
  const startPosition = await alice.locator('#player video').evaluate(video => video.currentTime);
  await alice.waitForFunction(start => document.querySelector('#player video').currentTime > start + 3, startPosition);
  const key = await alice.locator('#room-api-key').inputValue();
  const roomState = async () => {
    const response = await fetch(roomUrl.replace('/room/', '/api/rooms/'), { headers: { Authorization: `Bearer ${key}` } });
    assert.equal(response.status, 200);
    return (await response.json()).data;
  };
  async function measureDrift(rate) {
    const samples = await Promise.all([alice, bob].map(async page => {
      const sample = await page.locator('#player video').evaluate(video => ({ position: video.currentTime, at: Date.now(), rate: video.playbackRate, paused: video.paused, hidden: document.hidden }));
      const reference = references.get(page).findLast(anchor => anchor.at <= sample.at);
      assert.ok(reference, 'a timestamped room reference must precede the media sample');
      // Workerd and both browsers run on this host's clock. Align their
      // timestamps rather than comparing samples taken a slow HTTP RPC apart.
      return alignSample(sample, reference, rate);
    }));
    for (const sample of samples) assert.ok(Math.abs(sample.drift) < 0.35, `${rate}x player drift exceeded 350ms: ${JSON.stringify({ samples, traces: [...traces.values()], nativeEvents: await Promise.all([alice, bob].map(page => page.evaluate(() => window.__mediaTrace))), stats: await alice.locator('#connection-stats').textContent() })}`);
    console.log(`PASS: ${rate}x canonical drift ${samples.map(sample => Math.round(sample.drift * 1000)).join('/')}ms`);
  }
  if (process.env.BYOB_TRACE_SEEKS === '1') console.log('Initial native seek trace:', JSON.stringify(await Promise.all([alice, bob].map(page => page.evaluate(() => window.__mediaTrace)))));
  await measureDrift(1.5);
  await bob.locator('[data-action="settings"]').click();
  await alice.locator('[data-sponsor-category="sponsor"]').selectOption('show_bar');
  await bob.waitForFunction(() => document.querySelector('[data-sponsor-category="sponsor"]')?.value === 'show_bar', null, { timeout: 5000 });
  await bob.locator('[aria-label="Close settings"]').click();
  await alice.locator('[aria-label="Close settings"]').click();
  await alice.locator('[data-action="history-tab"]').click();
  await alice.locator('[data-action="queue-tab"]').click();
  assert.equal(await alice.locator('[data-queue-idx]').count(), 1);
  for (const page of [alice, bob]) assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'room layout must not overflow horizontally');
  assert.deepEqual(errors, []);
  await alice.screenshot({ path: join(screenshots, 'desktop.png'), fullPage: true, animations: 'disabled' });
  await bob.screenshot({ path: join(screenshots, 'mobile.png'), fullPage: true, animations: 'disabled' });
  console.log(`Screenshots: ${screenshots}`);
  for (const rate of [0.25, 0.5, 0.75, 1, 1.25, 1.75, 2]) {
    await alice.locator('#player video').evaluate((video, rate) => { video.playbackRate = rate; }, rate);
    for (const page of [alice, bob]) await page.waitForFunction(rate => document.querySelector('#player video')?.playbackRate === rate, rate);
    const anchor = await alice.locator('#player video').evaluate(video => video.currentTime);
    await alice.waitForFunction(anchor => document.querySelector('#player video').currentTime > anchor + 3, anchor, { timeout: 16000 });
    await measureDrift(rate);
  }
  await alice.locator('#player video').evaluate(video => video.pause());
  for (const page of [alice, bob]) await page.waitForFunction(() => document.querySelector('#player video')?.paused === true);
  await alice.locator('#player video').evaluate(video => { video.currentTime = 20; });
  for (const page of [alice, bob]) {
    try { await page.waitForFunction(() => Math.abs(document.querySelector('#player video').currentTime - 20) < 0.1, null, { timeout: 5000 }); }
    catch (error) {
      const samples = await Promise.all([alice, bob].map(async page => ({ trace: traces.get(page), media: await page.locator('#player video').evaluate(video => ({ position: video.currentTime, paused: video.paused, seeking: video.seeking })) })));
      throw new Error(`Paused seek failed: ${JSON.stringify({ server: await roomState(), samples })}`, { cause: error });
    }
  }
  assert.ok(Math.abs((await roomState()).current_time - 20) < 0.1, 'native video seeking must update the room');
  bob.once('dialog', dialog => dialog.accept('Persistent Otter'));
  await bob.locator('[data-action="rename"]').click();
  await bob.waitForFunction(() => document.getElementById('player').dataset.username === 'Persistent Otter');
  const guestBefore = await bob.evaluate(() => ({
    user: document.getElementById('player').dataset.userId,
    tab: sessionStorage.getItem('byob_tab_id'), browser: localStorage.getItem('byob_browser_id'),
    username: localStorage.getItem('watchparty_username'),
  }));
  const manifest = await fetch(`${origin}/build.json`);
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('cache-control'), /no-store/);
  assert.match((await manifest.json()).build, /^[a-f0-9]{64}$/);
  await bob.evaluate(() => {
    window._byobPlayerWindow = { close() { sessionStorage.setItem('test-popup-closed', '1'); } };
  });
  await bob.evaluate(() => localStorage.removeItem('watchparty_username'));
  await bob.route('**/build.json', route => route.fulfill({ json: { build: 'f'.repeat(64) } }));
  await Promise.all([
    bob.waitForEvent('framenavigated', frame => frame === bob.mainFrame()),
    bob.evaluate(() => window.dispatchEvent(new Event('online'))),
  ]);
  await bob.waitForFunction(() => {
    const video = document.querySelector('#player video');
    return document.getElementById('connection-status')?.textContent === '' && video?.paused && video.playbackRate === 2 && Math.abs(video.currentTime - 20) < 0.1;
  });
  assert.deepEqual(await bob.evaluate(() => ({
    user: document.getElementById('player').dataset.userId,
    tab: sessionStorage.getItem('byob_tab_id'), browser: localStorage.getItem('byob_browser_id'),
    username: localStorage.getItem('watchparty_username'),
  })), guestBefore, 'automatic deploy refresh must retain the same guest identity');
  assert.equal(await bob.evaluate(() => sessionStorage.getItem('test-popup-closed')), null, 'deploy reload must not close extension playback');
  const loadedAt = await bob.evaluate(() => performance.timeOrigin);
  await Promise.all([
    bob.waitForResponse(response => new URL(response.url()).pathname === '/build.json'),
    bob.evaluate(() => window.dispatchEvent(new Event('online'))),
  ]);
  assert.equal(await bob.evaluate(() => performance.timeOrigin), loadedAt, 'stale assets after refresh must not cause a reload loop');
  await bob.unroute('**/build.json');
  await bob.evaluate(() => {
    window._byobPlayerWindow = { close() { sessionStorage.setItem('test-popup-closed', '1'); } };
  });
  await bob.reload();
  await bob.waitForFunction(() => document.getElementById('connection-status')?.textContent === '' && document.querySelector('#player video')?.paused);
  assert.equal(await bob.evaluate(() => sessionStorage.getItem('test-popup-closed')), '1', 'ordinary user reloads must retain external-window cleanup');
  assert.equal((await roomState()).play_state, 'paused', 'rejoining must not resume a paused room');
  assert.equal((await roomState()).user_count, 2, 'reload must retain the same tab identity');
  await bob.locator('[data-action="theme"]').click();
  await alice.locator('#player video').evaluate(video => { video.playbackRate = 1.5; });
  await alice.locator('#player video').evaluate(video => video.play());
  for (const page of [alice, bob]) await page.waitForFunction(() => { const video = document.querySelector('#player video'); return !video.paused && video.currentTime > 23 && video.playbackRate === 1.5; });
  await measureDrift(1.5);
  console.log('PASS: deployment-triggered reload preserves guest identity, membership, paused position and rate without reload loops');
  const anotherRoom = await contexts[1].newPage();
  await anotherRoom.goto(`${origin}/room/namecheck`);
  await anotherRoom.waitForFunction(() => document.getElementById('connection-status')?.textContent === '');
  assert.equal(await anotherRoom.locator('#player').getAttribute('data-username'), 'Persistent Otter', 'preferred names must survive opening another room');
  await anotherRoom.close();
  console.log('PASS: friendly generated names and renamed preferences survive cleared localStorage, reloads and another room');
  const roundPage = await contexts[1].newPage();
  roundPage.on('pageerror', error => errors.push(error.message));
  await roundPage.setContent(`<link rel="stylesheet" href="${origin}/assets/app.css"><div id="round-panel" style="max-width:360px"></div>`);
  for (const page of [alice, bob]) {
    await page.locator('[data-queue-idx="0"]').click({ button: 'right' });
    const menu = page.locator('#queue-context-menu');
    await menu.getByRole('menuitem', { name: 'Restart', exact: true }).waitFor();
    const bounds = await menu.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
    await page.keyboard.press('Escape');
    assert.equal(await menu.count(), 0);
  }
  await alice.locator('[data-action="history-tab"]').click();
  await alice.locator('[data-context-kind="history"]').first().click({ button: 'right' });
  await alice.getByRole('menuitem', { name: 'Add to Queue', exact: true }).click();
  await alice.locator('[data-action="queue-tab"]').click();
  await alice.waitForFunction(() => document.querySelectorAll('[data-queue-idx]').length === 2);
  await alice.locator('[data-queue-idx="1"]').click({ button: 'right' });
  assert.ok(await alice.getByRole('menuitem', { name: 'Play Now', exact: true }).isVisible());
  await alice.getByRole('menuitem', { name: 'Remove from Queue', exact: true }).click();
  await alice.waitForFunction(() => document.querySelectorAll('[data-queue-idx]').length === 1);
  for (const page of [alice, bob]) {
    await page.locator('#url-input').fill(`http://localhost:${media.address().port}/fixture.webm`);
    const buttons = page.locator('#url-preview button[value="now"]');
    await buttons.waitFor();
    const play = await buttons.boundingBox();
    const queue = await page.locator('#url-preview button[value="queue"]').boundingBox();
    const title = await page.locator('#url-preview strong').boundingBox();
    assert.ok(play.x >= title.x + title.width - 1, 'Play/Queue must align to the right of the title');
    assert.ok(play.y < title.y + title.height && play.y + play.height > title.y, 'Preview actions must share the title row');
    assert.ok(queue.x + queue.width <= page.viewportSize().width, 'Preview actions must fit on mobile');
    await page.screenshot({ path: join(screenshots, page === alice ? 'inline-preview-desktop.png' : 'inline-preview-mobile.png'), fullPage: true });
    await page.locator('[data-action="clear-url"]').click();
  }
  console.log('PASS: desktop/mobile context menus, Escape dismissal, history requeue, queue removal and right-aligned inline preview actions');
  const fixture = await build({ entryPoints: [join(root, 'web/rounds.mjs')], bundle: true, format: 'iife', globalName: 'RoundFixture', write: false });
  await roundPage.addScriptTag({ content: fixture.outputFiles[0].text });
  const seed = 123456, winningIndex = landingSlice(seed, 12);
  await roundPage.evaluate(({ seed, winningIndex }) => {
    const listeners = new Map();
    const channel = { on(event, callback) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(callback); return () => listeners.get(event).delete(callback); }, emit(event, value) { for (const callback of listeners.get(event) || []) callback(value); } };
    const round = { id: 'fixture-round', mode: 'roulette', phase: 'active', started_by: 'alice', expires_at: Date.now() + 6500, server_time: Date.now(), candidates: Array.from({ length: 12 }, (_, index) => ({ external_id: `candidate${index}`, title: `Candidate ${index}` })) };
    window.roundView = RoundFixture.mountRounds(document.getElementById('round-panel'), channel);
    roundView.update(round, 'alice');
    const originalWheel = document.getElementById('roulette-wheel');
    roundView.update({ ...round }, 'alice');
    if (originalWheel !== document.getElementById('roulette-wheel')) throw new Error('A snapshot restarted the roulette animation');
    roundView.update({ ...round, phase: 'revealing', seed, winner_external_id: `candidate${winningIndex}` }, 'alice');
    if (document.getElementById('round-timer-label').textContent) throw new Error('The active countdown remained visible during reveal');
  }, { seed, winningIndex });
  await roundPage.waitForFunction(() => document.getElementById('roulette-status')?.textContent === 'winner!', null, { timeout: 20000 });
  assert.equal(await roundPage.locator(`.slice-winner-outline[data-slice-index="${winningIndex}"]`).evaluate(element => element.style.opacity), '1');
  await roundPage.screenshot({ path: join(screenshots, 'roulette-mobile.png'), fullPage: true, animations: 'disabled' });
  await roundPage.evaluate(() => roundView.update(null, 'alice'));
  assert.equal(await roundPage.locator('#roulette-wheel').count(), 0);
  const commentPage = await contexts[1].newPage();
  commentPage.on('pageerror', error => errors.push(error.message));
  await commentPage.setContent(`<link rel="stylesheet" href="${origin}/assets/app.css"><div id="comments-fixture"></div>`);
  const commentFixture = await build({ stdin: { contents: 'export { createCommentReplies } from "./comment-replies.mjs"; export { createCommentsRenderer } from "./comments-panel.mjs"; export { commentsPanel, descriptionPanel } from "./views.mjs"; export { render } from "./html.mjs";', resolveDir: join(root, 'web'), loader: 'js' }, bundle: true, format: 'iife', globalName: 'CommentFixture', write: false });
  await commentPage.addScriptTag({ content: commentFixture.outputFiles[0].text });
  for (const width of [390, 1280]) {
    await commentPage.setViewportSize({ width, height: 844 });
    await commentPage.evaluate(() => {
      const target = document.getElementById('comments-fixture');
      const update = CommentFixture.createCommentsRenderer();
      const page = { comments: Array.from({ length: 40 }, (_, id) => ({ id: String(id), author: 'Viewer', text: `Comment ${id}`, likes: 0, reply_count: 2 })) };
      update(target, 'first', page);
      const list = target.querySelector('[data-comments-list]');
      list.scrollTop = 300;
      if (list.scrollTop !== 300) throw new Error('Comments fixture did not overflow');
      update(target, 'first', structuredClone(page));
      if (target.querySelector('[data-comments-list]') !== list) throw new Error('Room snapshot replaced unchanged comments');
      const replies = new Map([['0', { expanded: true, comments: [{ id: 'reply', text: 'A reply', likes: 0 }] }]]);
      update(target, 'first', page, { replies });
      if (target.querySelector('[data-comments-list]').scrollTop !== 300) throw new Error('Replies reset comments scroll');
      update(target, 'first', { ...page, comments: [...page.comments, { id: 'more', text: 'Next page', likes: 0 }] });
      if (target.querySelector('[data-comments-list]').scrollTop !== 300) throw new Error('Pagination reset comments scroll');
      target.style.maxHeight = '400px';
      target.style.overflow = 'auto';
      update(target, 'first', page, { expanded: true });
      target.scrollTop = 300;
      update(target, 'first', { ...page, total_count: 41 }, { expanded: true });
      if (target.scrollTop !== 300) throw new Error('Expanded comments reset panel scroll');
      update(target, 'second', page);
      if (target.scrollTop || target.querySelector('[data-comments-list]').scrollTop) throw new Error('New video retained old comments scroll');
      target.removeAttribute('style');
    });
  }
  console.log('PASS: mobile/desktop comments retain scroll across snapshots, replies and pagination; new videos reset scroll');
  await commentPage.setViewportSize({ width: 390, height: 844 });
  await commentPage.evaluate(() => {
    const target = document.getElementById('comments-fixture');
    const page = { comments: [{ id: 'parent', author: 'Viewer', text: 'A distinct comment with replies.', likes: 12, reply_count: 2 }, { id: 'other', author: 'Another viewer', text: 'A separate thread.', likes: 3, reply_count: 0 }], total_count: 2 };
    window.replyCalls = [];
    const response = (id, next = null) => ({ video_id: 'video', parent_id: 'parent', comments: [{ id, author: 'Reply author', text: id === 'first' ? '<img src=x onerror=alert(1)>' : 'Second reply', likes: 1 }], next_page_token: next });
    const controller = CommentFixture.createCommentReplies({ getVideo: () => 'video', changed: () => CommentFixture.render(target, CommentFixture.commentsPanel(page, { replies: controller.entries })), request: async payload => {
      replyCalls.push(payload);
      if (replyCalls.length === 1) return new Promise(resolve => { window.finishReplies = () => resolve(response('first', 'next')); });
      if (replyCalls.length === 2) throw new Error('upstream_unavailable');
      return response('second');
    } });
    CommentFixture.render(target, CommentFixture.commentsPanel(page, { replies: controller.entries }));
    target.addEventListener('click', event => {
      const button = event.target.closest('[data-action]');
      if (!button) return;
      const action = button.dataset.action;
      if (action === 'comment-replies') void controller.toggle(button.dataset.commentId);
      if (action === 'more-replies') void controller.more(button.dataset.commentId);
      if (action === 'retry-replies') void controller.retry(button.dataset.commentId);
    });
  });
  assert.equal(await commentPage.evaluate(() => replyCalls.length), 0);
  await commentPage.getByRole('button', { name: /View 2 replies/ }).click();
  await commentPage.getByRole('status').filter({ hasText: 'Loading replies' }).waitFor();
  await commentPage.getByRole('button', { name: /Hide replies/ }).click();
  await commentPage.evaluate(() => finishReplies());
  await commentPage.getByRole('button', { name: /View 2 replies/ }).click();
  await commentPage.getByText('<img src=x onerror=alert(1)>', { exact: true }).waitFor();
  assert.equal(await commentPage.locator('img[src="x"]').count(), 0);
  assert.equal(await commentPage.evaluate(() => replyCalls.length), 1);
  await commentPage.getByRole('button', { name: 'Load more replies', exact: true }).click();
  await commentPage.getByRole('alert').waitFor();
  await commentPage.getByRole('button', { name: 'Retry replies', exact: true }).click();
  await commentPage.getByText('Second reply', { exact: true }).waitFor();
  assert.equal(await commentPage.evaluate(() => replyCalls.length), 3);
  await commentPage.screenshot({ path: join(screenshots, 'comments-mobile.png'), fullPage: true });
  await commentPage.setViewportSize({ width: 1280, height: 800 });
  await commentPage.screenshot({ path: join(screenshots, 'comments-desktop.png'), fullPage: true });
  console.log('PASS: lazy reply clicks, loading/collapse/cache, pagination retry and escaped threaded comments');
  await commentPage.evaluate(() => CommentFixture.render(document.getElementById('comments-fixture'), CommentFixture.descriptionPanel({
    source_type: 'youtube', title: 'An evening in the mountains', author_name: 'Trail Notes', channel_id: 'UC123',
    description: 'A quiet walk through the valley.\n\n0:00 Setting out\n1:23 The overlook\n\n<img src=x onerror=alert(1)>',
    view_count: 12345, like_count: 456, comment_count: 78, published_at: '2026-11-02T00:00:00Z', url: 'https://youtu.be/fixture',
  })));
  await commentPage.getByRole('heading', { name: 'An evening in the mountains' }).waitFor();
  assert.equal(await commentPage.getByRole('link', { name: 'Trail Notes' }).getAttribute('href'), 'https://www.youtube.com/channel/UC123');
  assert.equal(await commentPage.getByRole('button', { name: '1:23', exact: true }).getAttribute('data-seconds'), '83');
  assert.equal(await commentPage.locator('img[src="x"]').count(), 0);
  await commentPage.screenshot({ path: join(screenshots, 'description-desktop.png'), fullPage: true });
  await commentPage.setViewportSize({ width: 390, height: 844 });
  assert.equal(await commentPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await commentPage.screenshot({ path: join(screenshots, 'description-mobile.png'), fullPage: true });
  console.log('PASS: description metadata, safe channel link, chapter timestamps and mobile layout');

  await alice.locator('#url-input').fill(`http://localhost:${media.address().port}/fixture.webm?next=paused-removal`);
  await alice.locator('#url-preview button[value="queue"]').click();
  for (const page of [alice, bob]) await page.waitForFunction(() => document.querySelectorAll('[data-queue-idx]').length === 2);
  await alice.locator('#player video').evaluate(video => video.pause());
  for (const page of [alice, bob]) {
    try { await page.waitForFunction(() => document.querySelector('#player video')?.paused); }
    catch (error) { throw new Error(`${error.message}; pause-before-removal: ${JSON.stringify(await Promise.all([alice, bob].map(page => page.evaluate(() => { const video = document.querySelector('#player video'); return { media: video && { paused: video.paused, ended: video.ended, time: video.currentTime, duration: video.duration }, trace: window.__mediaTrace, activity: document.getElementById('activity-panel').textContent }; }))))}`); }
  }
  assert.equal((await roomState()).play_state, 'paused');
  await bob.locator('[data-queue-idx="0"] [data-action="queue-remove"]').click();
  for (const page of [alice, bob]) {
    await page.waitForFunction(() => {
      const video = document.querySelector('#player video');
      return document.querySelectorAll('[data-queue-idx]').length === 1 && video?.currentSrc.includes('next=paused-removal') && !video.paused && video.currentTime > 0;
    }, null, { timeout: 10000 });
  }
  assert.equal((await roomState()).play_state, 'playing');
  console.log('PASS: removing the paused current item starts its successor on both real players');
  for (const [suffix, keyboard] of [['thumbnail-click', false], ['thumbnail-keyboard', true]]) {
    await alice.locator('#url-input').fill(`http://localhost:${media.address().port}/fixture.webm?next=${suffix}`);
    await alice.locator('#url-preview button[value="queue"]').click();
    await bob.waitForFunction(() => document.querySelectorAll('[data-queue-idx]').length === 2);
    const target = bob.locator('[data-queue-idx="1"] button[data-action="queue-play"][aria-label]');
    if (keyboard) await target.press('Enter');
    else await target.locator('span, img').click();
    for (const page of [alice, bob]) await page.waitForFunction(suffix => {
      const video = document.querySelector('#player video');
      return video?.currentSrc.includes(suffix) && !video.paused && video.currentTime > 0;
    }, suffix);
  }
  console.log('PASS: queue thumbnail image/fallback activates the correct item by pointer or keyboard');

  const stalledPage = await contexts[0].newPage();
  await stalledPage.goto(origin);
  const channelFixture = await build({ entryPoints: [fileURLToPath(new URL('../web/channel.mjs', import.meta.url))], bundle: true, format: 'iife', globalName: 'ChannelFixture', write: false });
  await stalledPage.addScriptTag({ content: channelFixture.outputFiles[0].text });
  const healthyPositions = await Promise.all([alice, bob].map(page => page.locator('#player video').evaluate(video => video.currentTime)));
  const stalledCommands = await stalledPage.evaluate(async roomUrl => {
    const commands = [];
    const channel = window.stalledChannel = new ChannelFixture.RoomChannel({ origin: location.origin, roomId: new URL(roomUrl).pathname.split('/').at(-1), tabId: crypto.randomUUID(), username: () => 'StalledPeer' });
    channel.on('sync:seek_command', command => commands.push(command));
    await channel.start();
    await channel.request('video:play', { position: 1 });
    for (const drift_ms of [-9000, -10000, -11000]) await channel.request('video:drift_report', { playing: false, play_state: 'buffering', drift_ms });
    return commands;
  }, roomUrl);
  assert.deepEqual(stalledCommands, [], 'a third unstarted client must not receive an endless correction cascade');
  for (const [index, page] of [alice, bob].entries()) {
    const position = await page.locator('#player video').evaluate(video => video.currentTime);
    assert.ok(position >= healthyPositions[index] - 0.1, 'a stale duplicate PLAYING at 1s must not rewind a healthy peer');
  }
  await stalledPage.evaluate(() => stalledChannel.stop());
  await stalledPage.close();
  console.log('PASS: a third stalled client cannot rewind the two healthy players or trigger a correction loop');

  }
  assert.deepEqual(errors, []);
  console.log(process.env.BYOB_THEATER_ONLY === '1' ? 'PASS: desktop/mobile theater layout, compact toolbar and wheel detent' : 'PASS: rendered home/create/join, two real direct-video players, play/pause/rate propagation, private settings and desktop/mobile layout');
} finally {
  await browser?.close();
  if (worker && worker.exitCode === null && worker.signalCode === null) await new Promise(resolve => {
    const timer = setTimeout(() => { try { process.kill(-worker.pid, 'SIGKILL'); } catch {} }, 5000);
    worker.once('exit', () => { clearTimeout(timer); resolve(); });
    process.kill(-worker.pid, 'SIGTERM');
  });
  if (media) await new Promise(resolve => media.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
