import test from 'node:test';
import assert from 'node:assert/strict';
import { createPopout } from '../web/popout.mjs';

function fixture({ native = false, documentPip = false, blocked = false, paused = false } = {}) {
  const events = new Map(), reports = [], mounts = [], changes = [];
  const video = { readyState: 4, paused, addEventListener: (event, fn) => events.set(event, fn) };
  const frame = { style: {}, contentWindow: {} };
  const popupEvents = new Map();
  const popup = { closed: false, close() { this.closed = true; popupEvents.get('pagehide')?.(); },
    addEventListener: (event, fn) => popupEvents.set(event, fn),
    document: { body: { style: {}, replaceChildren() {} }, createElement: () => frame } };
  const host = { location: { href: 'https://byob.video/room/abc' },
    document: { pictureInPictureEnabled: native },
    open: () => blocked ? null : popup, setInterval: () => 1 };
  if (native) {
    video.requestPictureInPicture = async () => { host.document.pictureInPictureElement = video; };
    host.document.exitPictureInPicture = async () => { host.document.pictureInPictureElement = null; events.get('leavepictureinpicture')?.(); };
  }
  if (documentPip) host.documentPictureInPicture = { requestWindow: async () => popup };
  const element = { style: {}, querySelector: () => native ? video : null };
  const placeholder = {}, button = { setAttribute() {} };
  const controller = createPopout({ host, element, placeholder, button, mount: create => mounts.push(create), changed: active => changes.push(active), report: error => reports.push(error) });
  return { controller, element, placeholder, button, popup, frame, mounts, changes, reports, events };
}

test('native video PiP keeps the existing player and restores on browser close', async () => {
  const f = fixture({ native: true });
  await f.controller.toggle();
  assert.equal(f.placeholder.hidden, false);
  assert.equal(f.button.textContent, 'Close pop-out view');
  assert.deepEqual(f.mounts, []);
  f.events.get('leavepictureinpicture')();
  assert.equal(f.element.style.visibility, '');
  assert.equal(f.button.textContent, 'Pop out');
  f.controller.destroy();
});

test('paused media uses the document fallback so autoplay recovery controls stay visible', async () => {
  const f = fixture({ native: true, paused: true });
  await f.controller.toggle();
  assert.equal(f.frame.src, 'https://byob.video/popout.html');
  f.controller.destroy();
});

for (const documentPip of [true, false]) test(`${documentPip ? 'document PiP' : 'popup'} transfers only to its own frame and restores once`, async () => {
  const f = fixture({ documentPip });
  await f.controller.toggle();
  assert.equal(f.frame.src, 'https://byob.video/popout.html');
  const create = () => {};
  f.popup.__byobMountPlayer({}, create);
  assert.deepEqual(f.mounts, []);
  f.popup.__byobMountPlayer(f.frame.contentWindow, create);
  assert.deepEqual(f.mounts, [create]);
  assert.equal(f.element.style.visibility, 'hidden');
  await f.controller.close();
  assert.deepEqual(f.mounts, [create, undefined]);
  assert.equal(f.placeholder.hidden, true);
  f.controller.destroy();
});

test('blocked popup leaves the original player alone and explains recovery', async () => {
  const f = fixture({ blocked: true });
  await f.controller.toggle();
  assert.match(f.reports[0], /Allow popups/);
  assert.deepEqual(f.mounts, []);
  assert.deepEqual(f.changes, []);
});

test('closing the browser popup restores the room player; teardown does not remount', async () => {
  const f = fixture();
  await f.controller.toggle();
  f.popup.__byobMountPlayer(f.frame.contentWindow, () => {});
  f.popup.close();
  assert.equal(f.mounts.length, 2);
  await f.controller.toggle();
  f.popup.__byobMountPlayer(f.frame.contentWindow, () => {});
  const before = f.mounts.length;
  f.controller.destroy();
  assert.equal(f.mounts.length, before);
});
