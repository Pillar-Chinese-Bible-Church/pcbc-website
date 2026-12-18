// No iframe or YouTube player request until the visitor chooses Play.
for (const container of document.querySelectorAll("[data-sermon-video]")) {
  const button = container.querySelector("[data-video-load]");
  const id = container.dataset.videoId;
  if (!button || !/^[A-Za-z0-9_-]{11}$/.test(id || "")) continue;
  button.hidden = false;
  button.addEventListener("click", () => {
    const frame = document.createElement("iframe");
    frame.src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1`;
    frame.title = container.dataset.videoTitle;
    frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
    frame.allowFullscreen = true;
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    container.replaceChildren(frame);
    frame.focus();
  }, { once: true });
}

// Without dialog support the link still opens the full uncropped JPEG.
const viewer = document.querySelector(".bulletin-viewer");
if (viewer?.showModal) {
  const stage = viewer.querySelector(".bulletin-viewer-stage");
  const zoom = viewer.querySelector("[data-zoom]");
  function setZoom(active) {
    zoom.setAttribute("aria-pressed", String(active));
    stage.classList.toggle("is-zoomed", active);
    stage.scrollTo((stage.scrollWidth - stage.clientWidth) / 2, 0);
  }
  for (const link of document.querySelectorAll(".bulletin-photo")) {
    link.setAttribute("aria-haspopup", "dialog");
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const image = link.querySelector("img").cloneNode();
      image.loading = "eager";
      viewer.setAttribute("aria-label", link.getAttribute("aria-label"));
      stage.replaceChildren(image);
      viewer.showModal();
      setZoom(false);
    });
  }
  zoom.addEventListener("click", () => setZoom(zoom.getAttribute("aria-pressed") !== "true"));
  viewer.querySelector("[data-close]").addEventListener("click", () => viewer.close());
  viewer.addEventListener("click", event => {
    if (event.target === viewer || event.target === stage) viewer.close();
    else if (event.target.tagName === "IMG") zoom.click();
  });
  viewer.addEventListener("close", () => stage.replaceChildren());
}
