const search = document.querySelector("[data-sermon-search]");
if (search) initializeSearch(search);

async function initializeSearch(search) {
  const base = search.dataset.sermonSearch;
  let entries;
  try {
    const response = await fetch(`${base}search.json`);
    if (!response.ok) return;
    entries = await response.json();
    if (!Array.isArray(entries) || !entries.length) return;
  } catch {
    // The static pages remain available if the index cannot be loaded.
    return;
  }

  const locale = document.documentElement.lang;
  const normalize = value => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLocaleLowerCase(locale);
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" });
  const speakers = new Map();
  for (const entry of entries) {
    entry.speakerKey = normalize(entry.speaker);
    entry.topic = entry.series ?? entry.scripture ?? "";
    entry.keywords = normalize(`${entry.title} ${entry.speaker} ${entry.topic}`);
    if (!speakers.has(entry.speakerKey)) speakers.set(entry.speakerKey, entry.speaker.trim());
  }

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

  for (const [key, label] of [...speakers].sort((a, b) => a[1].localeCompare(b[1], locale))) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = label;
    speaker.append(option);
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
    browse.hidden = active;
    clear.hidden = !active;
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
  form.addEventListener("submit", event => event.preventDefault());
  form.addEventListener("reset", event => {
    event.preventDefault();
    query.value = "";
    speaker.value = "";
    query.focus();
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
