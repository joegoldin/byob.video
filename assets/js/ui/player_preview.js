// Shared by external-site players and the room's native pop-out placeholder.
export function mountPlayerPreview(container, { prefix, title, thumbnailUrl, status }) {
  const element = document.createElement("div");
  element.className = "player-preview flex-1 flex flex-col items-center justify-center gap-3 min-h-0 w-full";
  element.innerHTML = `
    <div data-preview-image class="shrink-0"></div>
    <p data-preview-title class="text-sm font-medium text-base-content/70 max-w-md text-center line-clamp-2"></p>
    <p data-preview-status role="status" class="text-xs text-center"></p>
    <div data-preview-progress class="w-3/4 max-w-md" style="display:none">
      <div class="relative h-1 rounded bg-base-content/10 overflow-hidden">
        <div data-preview-fill class="absolute left-0 top-0 h-full bg-primary rounded transition-all motion-reduce:transition-none" style="width:0%"></div>
      </div>
      <div class="flex justify-between mt-1">
        <span data-preview-current class="text-xs text-base-content/40 tabular-nums">0:00</span>
        <span data-preview-duration class="text-xs text-base-content/40 tabular-nums">0:00</span>
      </div>
    </div>`;
  const image = element.querySelector("[data-preview-image]");
  const heading = element.querySelector("[data-preview-title]");
  const label = element.querySelector("[data-preview-status]");
  const progress = element.querySelector("[data-preview-progress]");
  const fill = element.querySelector("[data-preview-fill]");
  const current = element.querySelector("[data-preview-current]");
  const total = element.querySelector("[data-preview-duration]");
  for (const [node, name] of [[label, "status"], [progress, "progress-container"], [fill, "progress-fill"], [current, "time-current"], [total, "time-duration"]]) node.id = `${prefix}-${name}`;
  let lastThumbnail;
  function updateMedia({ title = "", thumbnailUrl } = {}) {
    if (heading.textContent !== title) heading.textContent = title;
    if (heading.title !== title) heading.title = title;
    let thumbnail = null;
    try {
      const url = new URL(thumbnailUrl);
      if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) thumbnail = url.href;
    } catch { /* Missing or unsafe thumbnails use the shared player icon. */ }
    if (lastThumbnail === thumbnail) return;
    lastThumbnail = thumbnail;
    if (thumbnail) {
      const img = document.createElement("img");
      img.src = thumbnail;
      img.alt = "";
      img.className = "w-32 h-20 object-cover rounded opacity-80";
      image.replaceChildren(img);
    } else {
      image.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" class="h-12 w-12 opacity-20" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" /></svg>`;
    }
  }
  const format = seconds => {
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
  };
  function updatePlayback({ status = "", position = 0, duration = 0, isLive = false, showProgress = true } = {}) {
    if (label.textContent !== status) label.textContent = status;
    progress.style.display = showProgress ? "block" : "none";
    fill.style.width = `${duration > 0 && !isLive ? Math.min(100, Math.max(0, position / duration * 100)) : 0}%`;
    const elapsed = format(position), length = isLive ? "LIVE" : format(duration);
    if (current.textContent !== elapsed) current.textContent = elapsed;
    if (total.textContent !== length) total.textContent = length;
  }
  updateMedia({ title, thumbnailUrl });
  updatePlayback({ status, showProgress: false });
  container.appendChild(element);
  return { updateMedia, updatePlayback };
}
