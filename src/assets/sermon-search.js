// On an archive shell this script runs asynchronously in the head.
// Start the component independently of render-blocking stylesheets.
// A cached shell from the previous build still loads this script deferred.
if (document.currentScript?.hasAttribute("data-archive-loader") || document.querySelector("main [data-archive-pending]")) loadArchive();
else {
  const search = document.querySelector("[data-sermon-search]");
  if (search) initializeSearch(search);
}

function loadArchive() {
  const ready = document.readyState === "loading"
    ? new Promise(resolve => document.addEventListener("DOMContentLoaded", resolve, { once: true }))
    : Promise.resolve();
  let active;
  async function populate() {
    if (active) return;
    const request = new AbortController();
    active = request;
    const timeout = setTimeout(() => request.abort(), 12000);
    try {
      const url = new URL("?view=full", location.href);
      const response = await fetch(url, { signal: request.signal, redirect: "error", priority: "high" });
      if (!response.ok) throw new Error("Archive unavailable");
      const template = document.createElement("template");
      template.innerHTML = await response.text();
      if (active !== request) return;
      const populated = template.content.querySelector("main#main");
      const title = populated?.querySelector(".page-heading");
      if (!title || populated.querySelector("[data-archive-pending]")) throw new Error("Unexpected archive");
      const first = populated.querySelector('img[src^="https://i.ytimg.com/"]');
      if (first) {
        first.loading = "eager";
        first.fetchPriority = "high";
        if (document.readyState === "loading") {
          const preload = document.createElement("link");
          preload.rel = "preload";
          preload.as = "image";
          preload.href = first.src;
          preload.fetchPriority = "high";
          document.head.append(preload);
        }
      }
      await ready;
      if (active !== request) return;
      const main = document.querySelector("main#main");
      const heading = main.querySelector(".page-heading");
      if (populated.className !== main.className || title.textContent.trim() !== heading.textContent.trim())
        throw new Error("Archive heading mismatch");
      const restoreFocus = main.contains(document.activeElement) && !heading.contains(document.activeElement);
      title.remove();
      main.replaceChildren(heading, ...populated.children);
      const search = main.querySelector("[data-sermon-search]");
      if (search) initializeSearch(search);
      if (restoreFocus) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      }
      const anchor = document.getElementById(location.hash.slice(1));
      if (anchor && main.contains(anchor) && !window.scrollY) anchor.scrollIntoView();
    } catch {
      if (active !== request) return;
      await ready;
      if (active !== request) return;
      document.querySelector("[data-archive-error]").hidden = false;
      document.querySelector("[data-archive-retry]").hidden = false;
    } finally {
      clearTimeout(timeout);
      if (active === request) active = null;
    }
  }
  ready.then(() => {
    document.querySelector("[data-archive-retry]")?.addEventListener("click", event => {
      event.currentTarget.hidden = true;
      document.querySelector("[data-archive-error]").hidden = true;
      populate();
    });
  });
  window.addEventListener("pagehide", () => {
    active?.abort();
    active = null;
  });
  window.addEventListener("pageshow", event => { if (event.persisted && document.querySelector("[data-archive-pending]")) populate(); });
  populate();
}

function initializeSearch(search) {
  const base = search.dataset.sermonSearch;
  let entries;
  const locale = document.documentElement.lang;
  const normalize = value => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase(locale);
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" });
  const form = search.querySelector("form");
  const query = form.querySelector('input[name="query"]');
  const speaker = form.querySelector('select[name="speaker"]');
  const clear = form.querySelector('button[type="reset"]');
  const status = search.querySelector("[data-search-status]");
  const results = search.querySelector("[data-search-results]");
  const more = search.querySelector("[data-search-more]");
  const template = search.querySelector("template");
  const browse = search.parentElement.querySelector("[data-sermon-browse]");
  const pageSize = 6;
  let matches = [];

  const retry = search.querySelector("[data-search-retry]");
  let pending;
  async function loadIndex() {
    if (entries || pending) return;
    const controller = new AbortController();
    pending = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    const progress = setTimeout(() => {
      if (controller === pending) status.textContent = status.dataset.loading;
    }, 200);
    results.setAttribute("aria-busy", "true");
    retry.hidden = true;
    status.textContent = "";
    try {
      const response = await fetch(`${base}search.json`, { signal: controller.signal });
      if (!response.ok) throw new Error("Search unavailable");
      const rows = await response.json();
      if (controller !== pending) return;
      if (!Array.isArray(rows)) throw new Error("Invalid search index");
      const speakers = new Map();
      for (const entry of rows) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.date) || !Number.isFinite(Date.parse(entry.date)) ||
            (entry.id != null && !/^[a-z0-9_-]+$/.test(entry.id))) throw new Error("Invalid search result");
        entry.speakerKey = normalize(entry.speaker);
        entry.topic = entry.series ?? entry.scripture ?? "";
        entry.keywords = normalize(`${entry.title} ${entry.speaker} ${entry.topic}`);
        if (!speakers.has(entry.speakerKey)) speakers.set(entry.speakerKey, entry.speaker.trim());
      }
      for (const [key, label] of [...speakers].sort((a, b) => a[1].localeCompare(b[1], locale))) {
        speaker.add(new Option(label, key));
      }
      entries = rows;
      // The visitor may have edited the query several times during the request.
      updateResults();
    } catch {
      if (controller !== pending) return;
      status.textContent = status.dataset.error;
      retry.hidden = false;
      browse.hidden = false;
    } finally {
      clearTimeout(progress);
      clearTimeout(timeout);
      if (controller === pending) {
        pending = null;
        results.removeAttribute("aria-busy");
      }
    }
  }

  function renderLesson(row, entry, url) {
    const art = row.querySelector("[data-result-art]");
    art.href = url;
    art.setAttribute("aria-label", entry.title);
    art.querySelector("strong").textContent = entry.title;
    if (entry.series) art.querySelector("small").textContent = entry.series;
    else art.querySelector("small").remove();
    const play = art.querySelector(".sermon-play");
    if (!entry.video) play.remove();
    else if (/^[A-Za-z0-9_-]{11}$/.test(entry.youtube_id || "")) {
      const thumbnail = new Image();
      thumbnail.alt = "";
      thumbnail.loading = "lazy";
      thumbnail.src = `https://i.ytimg.com/vi/${entry.youtube_id}/hqdefault.jpg`;
      play.before(thumbnail);
    }
    const video = row.querySelector("[data-result-video]");
    const slides = row.querySelector("[data-result-slides]");
    video.hidden = !entry.video;
    slides.hidden = !entry.slides;
    if (entry.video) video.href = url + "#recording";
    if (entry.slides) slides.href = url + "#slides";
  }

  function appendResults() {
    const offset = results.childElementCount;
    for (const entry of matches.slice(offset, offset + pageSize)) {
      const row = template.content.cloneNode(true);
      const url = `${base}${entry.id ?? entry.date}/`;
      const date = row.querySelector("time");
      date.dateTime = entry.date;
      date.textContent = dateFormat.format(new Date(`${entry.date}T00:00:00Z`));
      const title = row.querySelector("[data-result-title]");
      title.href = url;
      title.textContent = entry.title;
      row.querySelector("[data-result-speaker]").textContent = entry.speaker;
      const topic = row.querySelector("[data-result-topic]");
      topic.hidden = !entry.topic;
      topic.firstElementChild.textContent = entry.topic;
      const bulletin = row.querySelector("[data-result-bulletin]");
      if (bulletin) {
        bulletin.hidden = !entry.bulletin;
        if (entry.bulletin) bulletin.href = `${url}bulletin/`;
      } else {
        renderLesson(row, entry, url);
      }
      results.append(row);
    }
    more.hidden = results.childElementCount >= matches.length;
  }

  function updateResults() {
    const keywords = normalize(query.value);
    const selected = speaker.value;
    const active = !!(keywords || selected);
    clear.hidden = !active;
    if (!entries) {
      if (active && retry.hidden) loadIndex();
      return;
    }
    browse.hidden = active;
    results.replaceChildren();
    if (!active) {
      more.hidden = true;
      status.textContent = "";
      return;
    }
    const terms = keywords ? keywords.split(" ") : [];
    matches = entries.filter(entry => (!selected || selected === entry.speakerKey) && terms.every(term => entry.keywords.includes(term)));
    status.textContent = matches.length ? status.dataset.count.replace("{count}", matches.length.toLocaleString(locale)) : status.dataset.empty;
    appendResults();
  }

  query.addEventListener("input", updateResults);
  speaker.addEventListener("change", updateResults);
  form.addEventListener("focusin", event => {
    if ((event.target === query || event.target === speaker) && retry.hidden) loadIndex();
  });
  speaker.addEventListener("pointerdown", () => { if (retry.hidden) loadIndex(); });
  form.addEventListener("submit", event => {
    event.preventDefault();
    loadIndex();
  });
  retry.addEventListener("click", () => {
    query.focus({ preventScroll: true });
    loadIndex();
  });
  function cancelSearch() {
    if (!pending) return;
    pending.abort();
    pending = null;
    status.textContent = "";
    results.removeAttribute("aria-busy");
  }
  window.addEventListener("pagehide", cancelSearch);
  window.addEventListener("pageshow", event => { if (event.persisted) updateResults(); });
  form.addEventListener("reset", event => {
    event.preventDefault();
    query.value = "";
    speaker.value = "";
    query.focus();
    cancelSearch();
    retry.hidden = true;
    status.textContent = "";
    updateResults();
  });
  more.addEventListener("click", () => {
    const offset = results.childElementCount;
    appendResults();
    results.children[offset]?.querySelector("a").focus();
  });
  updateResults();
  search.hidden = false;
}
