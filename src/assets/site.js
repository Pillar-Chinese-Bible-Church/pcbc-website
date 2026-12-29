(function () {
  function normalClick(event) {
    return !event.defaultPrevented && !event.button && !event.ctrlKey && !event.shiftKey && !event.metaKey && !event.altKey;
  }

  var nav = document.getElementById("nav");
  var btn = document.getElementById("menuBtn");
  if (nav && btn) {
    var resources = nav.querySelector(".resources");
    function dismissResources(event) {
      if (resources && !resources.contains(event.target)) resources.open = false;
    }
    document.addEventListener("click", dismissResources);
    document.addEventListener("focusin", function (event) {
      // Collapsing an in-flow mobile submenu on focus moves the tapped link before click.
      if (nav.classList.contains("open") && nav.contains(event.target)) return;
      dismissResources(event);
    });
    // Enhance only after the handler exists: navigation remains usable without JavaScript.
    function setOpen(open) {
      if (!open && resources) resources.open = false;
      nav.classList.toggle("open", open);
      btn.setAttribute("aria-expanded", String(open));
      btn.setAttribute("aria-label", open ? btn.dataset.open : btn.dataset.closed);
    }
    btn.addEventListener("click", function () { setOpen(!nav.classList.contains("open")); });
    nav.addEventListener("click", function (e) { if (e.target.closest("a")) setOpen(false); });
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      if (resources && resources.open) {
        resources.open = false;
        resources.querySelector("summary").focus();
      } else if (nav.classList.contains("open")) {
        setOpen(false);
        btn.focus();
      }
    });
    var sectionLinks = nav.querySelectorAll("[data-nav-section]");
    if (sectionLinks.length) {
      function updateCurrentSection() {
        sectionLinks.forEach(function (link) {
          var id = link.dataset.navSection;
          if (window.location.hash === "#" + id && document.getElementById(id)) {
            link.setAttribute("aria-current", "location");
          } else {
            link.removeAttribute("aria-current");
          }
        });
      }
      updateCurrentSection();
      window.addEventListener("hashchange", updateCurrentSection);
    }
    nav.classList.add("enhanced");
    btn.classList.add("enhanced");
  }

  var section = document.querySelector("[data-upcoming-events]");
  var track = document.getElementById("event-track");
  var controls = document.querySelector("[data-event-controls]");
  var previous = document.querySelector("[data-event-prev]");
  var next = document.querySelector("[data-event-next]");
  var more = document.querySelector("[data-event-more]");
  var eventStatus = document.querySelector("[data-event-status]");
  var loadingEvents, eventObserver, refreshEvents = false;
  function updateCarousel() {
    if (!track || !controls) return;
    var overflow = track.scrollWidth > track.clientWidth + 2;
    controls.hidden = !overflow;
    previous.disabled = track.scrollLeft <= 2;
    next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 2;
  }
  function scrollEvents(direction) {
    track.scrollBy({ left: direction * track.clientWidth,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  if (track && controls) {
    previous.addEventListener("click", function () { scrollEvents(-1); });
    next.addEventListener("click", function () { scrollEvents(1); });
    track.addEventListener("scroll", function () {
      updateCarousel();
      if (more && !more.hidden && !more.dataset.failed && next.disabled && !previous.disabled) loadEvents(false);
    }, { passive: true });
    track.addEventListener("keydown", function (event) {
      if (event.target !== track) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault(); scrollEvents(event.key === "ArrowLeft" ? -1 : 1);
      }
    });
    window.addEventListener("resize", updateCarousel, { passive: true });
    window.addEventListener("load", updateCarousel, { once: true });
  }

  // The same localized links work without JavaScript. Parse the next page
  // off-document and copy just its server-rendered cards, never the page shell.
  async function eventBatch(href, signal) {
    var url = new URL(href, location.href);
    if (url.origin !== location.origin) throw new Error("Invalid event page");
    url.searchParams.set("view", "full");
    var response = await fetch(url, { signal, redirect: "error", cache: "no-store" });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Events unavailable");
    var page = document.createElement("template");
    page.innerHTML = await response.text();
    var batch = page.content.querySelector("[data-upcoming-events]");
    if (!batch || !batch.dataset.eventRevision || batch.hasAttribute("data-event-pending") ||
        batch.dataset.eventFirst !== section.dataset.eventFirst) throw new Error("Invalid event list");
    return batch;
  }

  function showPlaceholders(advance) {
    if (track.querySelector(".event-skeleton")) return;
    var template = section.querySelector("[data-event-placeholder]");
    var first;
    for (var i = 0; i < Number(more.dataset.eventBatchSize); i++) {
      var card = template.content.firstElementChild.cloneNode(true);
      track.append(card);
      if (!first) first = card;
    }
    if (advance && first) first.scrollIntoView({ block: "nearest", inline: "start" });
  }
  function clearPlaceholders() {
    track.querySelectorAll(".event-skeleton").forEach(function (card) { card.remove(); });
  }

  async function loadEvents(advance) {
    if (loadingEvents || more.hidden) return;
    if (eventObserver) eventObserver.disconnect();
    var controller = new AbortController();
    loadingEvents = controller;
    var timeout = setTimeout(function () { controller.abort(); }, 10000);
    var progress = setTimeout(function () { eventStatus.textContent = section.dataset.eventLoading; }, 200);
    track.setAttribute("aria-busy", "true");
    track.hidden = false;
    more.setAttribute("aria-disabled", "true");
    var initial = section.hasAttribute("data-event-pending");
    try {
      showPlaceholders(advance);
      var replace = initial || refreshEvents;
      var href = refreshEvents ? section.dataset.eventFirst : more.getAttribute("href");
      var batch = await eventBatch(href, controller.signal);
      if ((!batch && href !== section.dataset.eventFirst) ||
          (batch && !replace && (refreshEvents || batch.dataset.eventRevision !== section.dataset.eventRevision))) {
        // Expiry and edits can shift page boundaries. Never combine two lists.
        replace = true;
        batch = await eventBatch(section.dataset.eventFirst, controller.signal);
      }
      if (!batch || loadingEvents !== controller) throw new Error("Missing event page");
      var cards = batch.querySelectorAll("#event-track > .event-card[data-event-end]");
      var following = batch.querySelector("[data-event-more]");
      // A cached response or a clock skew must not create a refill loop.
      if ((!cards.length && (following || !replace)) ||
          Array.from(cards).some(card => !(Date.parse(card.dataset.eventEnd) > Date.now()))) {
        throw new Error("Expired event page");
      }
      if (replace) track.replaceChildren();
      else clearPlaceholders();
      track.append(...cards);
      section.dataset.eventRevision = batch.dataset.eventRevision;
      section.removeAttribute("data-event-pending");
      document.querySelectorAll("[data-events-nav]").forEach(function (link) {
        link.dataset.lastEventEnd = batch.dataset.eventLastEnd;
        link.hidden = !cards.length;
      });
      if (following) {
        more.href = following.getAttribute("href");
        more.dataset.eventBatchSize = following.dataset.eventBatchSize;
      }
      more.textContent = section.dataset.eventMoreLabel;
      delete more.dataset.failed;
      refreshEvents = false;
      var count = track.childElementCount;
      eventStatus.textContent = !count ? section.dataset.eventEmpty :
        replace && !initial ? section.dataset.eventRefreshed : section.dataset.eventCount.replace("{count}", count);
      if (advance && cards.length) {
        if (!following && document.activeElement === more) cards[0].querySelector("h3 a").focus({ preventScroll: true });
        cards[0].scrollIntoView({ block: "nearest", inline: "start" });
      }
      more.hidden = !following;
    } catch {
      if (loadingEvents !== controller) return;
      clearPlaceholders();
      eventStatus.textContent = section.dataset.eventError;
      more.textContent = section.dataset.eventRetry;
      more.dataset.failed = "true";
    } finally {
      clearTimeout(timeout);
      clearTimeout(progress);
      if (loadingEvents === controller) {
        loadingEvents = null;
        more.removeAttribute("aria-disabled");
        track.removeAttribute("aria-busy");
        updateEvents();
      }
    }
  }

  function updateEvents() {
    var now = Date.now(), expired = false;
    document.querySelectorAll("[data-event-end]").forEach(function (item) {
      var ended = Date.parse(item.dataset.eventEnd) <= now;
      if (ended && !item.hidden) expired = true;
      item.hidden = ended;
    });
    document.querySelectorAll("[data-ended-notice]").forEach(function (notice) {
      notice.hidden = Date.parse(notice.dataset.endedNotice) > now;
    });
    document.querySelectorAll("[data-events-nav]").forEach(function (link) {
      link.hidden = !link.dataset.lastEventEnd || Date.parse(link.dataset.lastEventEnd) <= now;
      if (section && section.hasAttribute("data-event-pending")) link.hidden = false;
    });
    if (section && track) {
      var empty = !track.querySelector(".event-card:not([hidden])");
      var hasMore = more && !more.hidden;
      section.hidden = empty && !hasMore && !section.hasAttribute("data-event-listing");
      track.hidden = empty && !loadingEvents;
      if (eventStatus && empty && !hasMore) eventStatus.textContent = section.dataset.eventEmpty;
      else if (eventStatus && expired && !hasMore) eventStatus.textContent = "";
      if (expired && hasMore) {
        refreshEvents = true;
        loadEvents(false);
      }
    }
    updateCarousel();
  }
  if (more) {
    more.addEventListener("click", function (event) {
      if (!normalClick(event)) return;
      event.preventDefault();
      loadEvents(true);
    });
    // A page saved for Back/Forward keeps its skeletons. Ignore the
    // cancelled request and resume that batch when the page is restored.
    var resumeEvents = false;
    window.addEventListener("pagehide", function () {
      if (!loadingEvents) return;
      resumeEvents = true;
      loadingEvents.abort();
      loadingEvents = null;
    });
    window.addEventListener("pageshow", function (event) {
      if (!event.persisted || !resumeEvents) return;
      resumeEvents = false;
      loadEvents(false);
    });
    if (section.hasAttribute("data-event-pending")) {
      // A direct listing or an explicit jump should not wait for a scroll.
      if (section.hasAttribute("data-event-listing") || location.hash === "#events" ||
          !("IntersectionObserver" in window)) loadEvents(false);
      else {
        function startEvents() {
          if (section.hasAttribute("data-event-pending") && !more.dataset.failed) loadEvents(false);
        }
        requestAnimationFrame(function () {
          requestAnimationFrame(function () {
            if (loadingEvents || !section.hasAttribute("data-event-pending") || more.dataset.failed) return;
            eventObserver = new IntersectionObserver(function (entries) {
              if (entries.some(entry => entry.isIntersecting)) startEvents();
            }, { rootMargin: "60px 0px" });
            eventObserver.observe(section);
          });
        });
        window.addEventListener("hashchange", function () {
          if (location.hash === "#events") startEvents();
        });
      }
    }
  }
  if (more || document.querySelector("[data-event-end], [data-ended-notice], [data-events-nav]")) {
    updateEvents();
    window.setInterval(updateEvents, 60000);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) updateEvents(); });
  }

  var viewer = document.getElementById("photo-viewer");
  var photos = Array.from(document.querySelectorAll("[data-photo-strip] .photo-open"));
  if (viewer && typeof viewer.showModal === "function" && photos.length) {
    var activePhoto = 0;
    var opener;
    var stage = viewer.querySelector("[data-photo-stage]");
    var count = viewer.querySelector("[data-photo-count]");
    var touchStart;
    function showPhoto(index) {
      activePhoto = (index + photos.length) % photos.length;
      var thumbnail = photos[activePhoto].querySelector("img");
      // Reuse the build's optimized sources, including its larger responsive sizes.
      var photo = (thumbnail.closest("picture") || thumbnail).cloneNode(true);
      var image = photo.matches("img") ? photo : photo.querySelector("img");
      image.sizes = "100vw";
      image.loading = "eager";
      photo.querySelectorAll("source").forEach(function (source) { source.sizes = "100vw"; });
      stage.replaceChildren(photo);
      count.textContent = (activePhoto + 1) + " / " + photos.length;
    }
    photos.forEach(function (button, index) {
      button.disabled = false;
      button.addEventListener("click", function () {
        opener = button;
        showPhoto(index);
        viewer.showModal();
        document.documentElement.classList.add("photo-viewer-open");
      });
    });
    viewer.querySelector("[data-photo-close]").addEventListener("click", function () { viewer.close(); });
    viewer.querySelector("[data-photo-prev]").addEventListener("click", function () { showPhoto(activePhoto - 1); });
    viewer.querySelector("[data-photo-next]").addEventListener("click", function () { showPhoto(activePhoto + 1); });
    viewer.querySelectorAll("[data-photo-prev], [data-photo-next]").forEach(function (button) { button.hidden = photos.length < 2; });
    viewer.addEventListener("keydown", function (event) {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        showPhoto(activePhoto + (event.key === "ArrowLeft" ? -1 : 1));
      }
    });
    viewer.addEventListener("click", function (event) { if (event.target === viewer) viewer.close(); });
    stage.addEventListener("touchstart", function (event) {
      touchStart = event.touches.length === 1 ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
    }, { passive: true });
    stage.addEventListener("touchend", function (event) {
      if (!touchStart || !event.changedTouches.length) return;
      var dx = event.changedTouches[0].clientX - touchStart.x;
      var dy = event.changedTouches[0].clientY - touchStart.y;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) showPhoto(activePhoto + (dx < 0 ? 1 : -1));
      touchStart = null;
    }, { passive: true });
    stage.addEventListener("touchcancel", function () { touchStart = null; });
    viewer.addEventListener("close", function () {
      document.documentElement.classList.remove("photo-viewer-open");
      stage.replaceChildren();
      touchStart = null;
      if (opener) opener.focus({ preventScroll: true });
    });
  }

  document.querySelectorAll("[data-lang]").forEach(function (a) {
    a.addEventListener("click", function () {
      try { localStorage.setItem("pcbc-lang", a.dataset.lang); } catch (e) {
        // Simplified Chinese shares its path with automatic selection. Let the
        // manual choice win on this visit even when the browser blocks storage.
        if (a.dataset.lang === "zh-Hans") {
          var url = new URL(a.href);
          url.searchParams.set("lang", "zh-Hans");
          a.href = url.href;
        }
      }
    });
  });
})();
