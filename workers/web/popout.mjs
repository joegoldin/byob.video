// Keep one room connection and one active player, even across window boundaries.
export function createPopout({ host = window, element, placeholder, button, mount, changed, report }) {
  let view = null, media = null, timer = null, opening = false, stopped = false;
  const update = active => {
    placeholder.hidden = !active;
    element.style.visibility = active ? 'hidden' : '';
    element.inert = active;
    button.setAttribute('aria-pressed', String(active));
    button.textContent = active ? 'Close pop-out view' : 'Pop out';
    changed(active);
  };
  function restore() {
    const previous = view;
    view = null;
    clearInterval(timer);
    timer = null;
    if (previous?.attached) mount();
    if (previous && !previous.window.closed) previous.window.close();
    if (!stopped) update(false);
  }
  async function close() {
    if (media) {
      if (host.document.pictureInPictureElement === media) await host.document.exitPictureInPicture();
      media = null;
      update(false);
    }
    restore();
  }
  async function toggle() {
    if (view || media) { await close(); return; }
    if (opening || stopped) return;
    opening = true;
    try {
      const video = element.querySelector('video');
      // Native video PiP cannot display our autoplay-recovery HTML.
      if (video?.requestPictureInPicture && host.document.pictureInPictureEnabled && video.readyState > 0 && !video.paused) {
        try {
          await video.requestPictureInPicture();
          media = video;
          video.addEventListener('leavepictureinpicture', () => { media = null; if (!stopped) update(false); }, { once: true });
          update(true);
          return;
        } catch { /* Unsupported media or a denied native view can still use a popup. */ }
      }
      let popup;
      if (host.documentPictureInPicture?.requestWindow) {
        try { popup = await host.documentPictureInPicture.requestWindow({ width: 720, height: 405 }); }
        catch { /* Fall through to the ordinary browser popup when possible. */ }
      }
      popup ||= host.open('', '_blank', 'popup=yes,width=720,height=405,resizable=yes,scrollbars=no,menubar=no,toolbar=no,location=no,status=no');
      if (!popup) throw new Error('Your browser blocked the pop-out. Allow popups for this site and try again.');
      if (stopped) { popup.close(); return; }
      const current = view = { window: popup, attached: false };
      popup.document.title = 'byob — Pop-out player';
      popup.document.body.style.cssText = 'margin:0;background:#000;overflow:hidden';
      const frame = popup.document.createElement('iframe');
      frame.title = 'Video player';
      frame.allow = 'autoplay; fullscreen; picture-in-picture';
      frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0';
      popup.__byobMountPlayer = (source, create) => {
        if (view !== current || source !== frame.contentWindow || stopped) return;
        mount(create);
        current.attached = true;
        update(true);
      };
      frame.src = new URL('/popout.html', host.location.href).href;
      popup.document.body.replaceChildren(frame);
      popup.addEventListener('pagehide', () => { if (view === current) restore(); }, { once: true });
      const started = Date.now();
      timer = host.setInterval(() => {
        if (popup.closed) restore();
        else if (!current.attached && Date.now() - started > 15000) {
          restore();
          report('The pop-out player could not load. Please try again.');
        }
      }, 250);
    } catch (error) { report(error.message); }
    finally { opening = false; }
  }
  return { toggle, close, destroy() {
    stopped = true;
    if (media && host.document.pictureInPictureElement === media) void host.document.exitPictureInPicture().catch(() => {});
    media = null;
    const previous = view;
    view = null;
    clearInterval(timer);
    previous?.window.close();
  } };
}
