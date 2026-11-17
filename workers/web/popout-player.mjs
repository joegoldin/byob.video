import { mountHook } from './hooks.mjs';
import VideoPlayer from '../../assets/js/hooks/video_player.js';

// The opener owns the transport; this document owns provider SDKs and media.
// Loading SDKs here avoids cross-window iframe message routing problems.
const connect = window.parent !== window && window.parent.__byobMountPlayer;
if (connect) {
  connect(window, (channel, dataset) => {
    const element = document.getElementById('player');
    Object.assign(element.dataset, dataset);
    const player = mountHook(VideoPlayer, element, channel);
    window.addEventListener('pagehide', () => player.destroy(), { once: true });
    return player;
  });
} else {
  document.body.textContent = 'Open the pop-out player from your room.';
}
