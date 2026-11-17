import test from 'node:test';
import assert from 'node:assert/strict';
import { create } from '../../assets/js/players/direct.js';

test('destroyed direct players cannot broadcast teardown or delayed native events', () => {
  const previous = globalThis.document;
  const video = Object.assign(new EventTarget(), {
    style: {}, paused: false, playbackRate: 1.5,
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); },
    removeAttribute() {},
    load() { this.playbackRate = 1; this.dispatchEvent(new Event('ratechange')); },
  });
  globalThis.document = { createElement: () => video };
  try {
    const events = [];
    const player = create({ appendChild() {} }, {
      onReady: () => events.push('ready'), onStateChange: () => events.push('state'),
      onSeeked: () => events.push('seek'), onPlaybackRateChange: () => events.push('rate'),
    }, { url: 'https://video.test/fixture.webm' });
    player.destroy();
    for (const event of ['loadedmetadata', 'play', 'pause', 'seeked', 'ratechange', 'ended']) video.dispatchEvent(new Event(event));
    assert.deepEqual(events, [], 'a destroyed player must not change the room rate or playback state');
  } finally { globalThis.document = previous; }
});
