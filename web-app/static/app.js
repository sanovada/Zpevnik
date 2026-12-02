// Songbook PWA – list, search, song view with chords. No dependencies, no build step.
import { CHORD_RE, chordHtml, parseChord, chordFrets, chordSvg, qualityLabel } from "./chords.js";

// ── Storage (localStorage can throw, e.g. in private windows) ──
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore quota / privacy errors */ }
  },
};

// ── Playlist API (server side: web-app/api/server.py) ──
async function call(method, path, body) {
  let res;
  try {
    res = await fetch(`api/${path}`, {
      method,
      cache: "no-store",
      credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw Object.assign(new Error("Server není dostupný – jsi online?"), { status: 0 });
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const message = typeof data?.error === "string" ? data.error : `Chyba serveru (HTTP ${res.status}).`;
    throw Object.assign(new Error(message), { status: res.status, data });
  }
  return data;
}
const api = {
  playlists: () => call("GET", "playlists"),
  session: () => call("GET", "session"),
  login: (password) => call("POST", "login", { password }),
  logout: () => call("POST", "logout"),
  create: (name, songs = []) => call("POST", "playlists", { name, songs }),
  update: (pl) => call("PUT", `playlists/${encodeURIComponent(pl.id)}`, { name: pl.name, songs: pl.songs, version: pl.version }),
  remove: (id) => call("DELETE", `playlists/${encodeURIComponent(id)}`),
};

const $ = (sel) => document.querySelector(sel);
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (str) => String(str).replace(/[&<>"']/g, (c) => ESC[c]);
const collator = new Intl.Collator("cs", { sensitivity: "base", numeric: true });
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Search normalisation: no diacritics, lower case, one output char per code point
// (so match positions map 1:1 back onto the original text for highlighting).
function fold(str) {
  let out = "";
  for (const ch of str) {
    const n = ch.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
    out += n.length === 1 ? n : " ";
  }
  return out;
}

// ── State (everything read from storage is validated) ──
const THEMES = { auto: "◐", light: "☀", dark: "☾" };
const THEME_LABELS = { auto: "Vzhled: podle systému", light: "Vzhled: světlý", dark: "Vzhled: tmavý" };
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const SCROLL_BASE = 7.7; // px per second at 1× (and 17px font)
const FONT_MIN = 11, FONT_MAX = 32;

function loadSettings() {
  const raw = store.get("settings", {});
  const s = isObject(raw) ? raw : {};
  return {
    font: Number.isInteger(s.font) ? Math.min(FONT_MAX, Math.max(FONT_MIN, s.font)) : 17,
    chords: typeof s.chords === "boolean" ? s.chords : true,
    speed: SPEEDS.includes(s.speed) ? s.speed : 1,
    theme: Object.hasOwn(THEMES, s.theme) ? s.theme : "auto",
    artist: typeof s.artist === "string" ? s.artist : "",
    onlyFavs: s.onlyFavs === true,
  };
}
function loadTranspose() {
  const raw = store.get("transpose", {});
  const out = Object.create(null);
  if (isObject(raw)) for (const [id, v] of Object.entries(raw)) if (Number.isInteger(v) && v >= -6 && v <= 6) out[id] = v;
  return out;
}

let songs = [];
const byId = new Map();
let current = null;   // song shown in the song view
let currentPl = null; // id of the playlist the song view / playlist view belongs to
const settings = loadSettings();
const favs = new Set((Array.isArray(store.get("favs", [])) ? store.get("favs", []) : []).filter((x) => typeof x === "string"));
const transpose = loadTranspose();
const saveSettings = () => store.set("settings", settings);

// Playlists: readable by everyone, editable after login
let playlists = [];
let plState = "loading"; // loading | ok | error
let auth = false;
let editing = false;     // edit mode in the playlist view
let pick = null;         // id of the playlist songs are being added to from the song list
const plById = (id) => playlists.find((p) => p.id === id) || null;
const isPlaylist = (p) => isObject(p) && typeof p.id === "string" && typeof p.name === "string"
  && Array.isArray(p.songs) && p.songs.every((x) => typeof x === "string") && Number.isInteger(p.version);

function songsLabel(n) {
  if (n === 1) return "1 píseň";
  return `${n} ${n >= 2 && n <= 4 ? "písně" : "písní"}`;
}

// ── Data loading ──
async function load() {
  const res = await fetch("songs.json");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  songs = Array.isArray(data.songs) ? data.songs : [];
  for (const s of songs) {
    s.lines = [];
    for (const block of s.blocks) {
      for (const line of block.lines) {
        const text = line.map((seg) => (typeof seg === "string" ? seg : seg[1])).join("").replace(/ /g, " ").trim();
        if (text) s.lines.push(text);
      }
    }
    s.fLines = s.lines.map(fold);
    s.fHead = fold(`${s.title} ${s.artist}`);
    s.fTitle = fold(s.title);
    s.key = firstChord(s);
    byId.set(s.id, s);
  }
  songs.sort((a, b) => collator.compare(a.title, b.title) || collator.compare(a.artist, b.artist));

  // artist filter with song counts
  const counts = new Map();
  for (const s of songs) if (s.artist) counts.set(s.artist, (counts.get(s.artist) || 0) + 1);
  const select = $("#artist");
  for (const artist of [...counts.keys()].sort(collator.compare)) {
    select.append(new Option(`${artist} (${counts.get(artist)})`, artist));
  }
  if (!counts.has(settings.artist)) settings.artist = "";
  setArtist(settings.artist);
}

// single place that changes the artist filter (keeps select + clear button in sync)
function setArtist(artist) {
  settings.artist = artist;
  saveSettings();
  $("#artist").value = artist;
  $("#artist-clear").hidden = !artist;
  $("#artist").classList.toggle("active", Boolean(artist));
}

function firstChord(song) {
  for (const block of song.blocks) for (const line of block.lines) for (const seg of line) {
    if (typeof seg === "string") continue;
    const token = seg[0].split(" ")[0];
    if (CHORD_RE.test(token)) return token;
  }
  return "";
}

// ── Song list ──
function letterOf(title) {
  const t = title.trim();
  if (/^ch/i.test(t)) return "Ch";
  const c = t.charAt(0).toUpperCase();
  if (/[0-9]/.test(c)) return "#";
  return "ÁÉÍÓÚŮÝĚ".includes(c) ? c.normalize("NFD")[0] : c;
}

function search(pool, words) {
  const rows = [];
  for (const s of pool) {
    let score = 0, hit = -1;
    if (words.every((w) => s.fHead.includes(w))) {
      score = s.fTitle.startsWith(words[0]) ? 3 : words.every((w) => s.fTitle.includes(w)) ? 2 : 1;
    } else {
      hit = s.fLines.findIndex((l) => words.every((w) => l.includes(w)));
      if (hit < 0 && words.every((w) => s.fLines.some((l) => l.includes(w)))) {
        hit = s.fLines.findIndex((l) => l.includes(words[0]));
      }
      if (hit < 0) continue;
    }
    rows.push({ s, score, hit });
  }
  return rows.sort((a, b) => b.score - a.score || collator.compare(a.s.title, b.s.title));
}

function renderList() {
  const words = fold($("#search").value.trim()).split(/\s+/).filter(Boolean);
  let pool = songs;
  if (settings.artist) pool = pool.filter((s) => s.artist === settings.artist);
  if (settings.onlyFavs) pool = pool.filter((s) => favs.has(s.id));
  const rows = words.length ? search(pool, words) : pool.map((s) => ({ s, hit: -1 }));
  const pickPl = pick && plById(pick);
  const picked = new Set(pickPl ? pickPl.songs : []);

  let html = "", last = "";
  const letters = [];
  for (const { s, hit } of rows) {
    if (!words.length) {
      const L = letterOf(s.title);
      if (L !== last) {
        html += `<li class="letter" data-l="${esc(L)}">${esc(L)}</li>`;
        letters.push(L);
        last = L;
      }
    }
    const snippet = hit >= 0 ? `<div class="hit">${highlight(s.lines[hit], s.fLines[hit], words)}</div>` : "";
    const inPl = picked.has(s.id);
    html += `<li${inPl ? ` class="picked"` : ""}><a href="#/s/${encodeURIComponent(s.id)}" data-id="${esc(s.id)}">`
      + (pickPl ? `<span class="pick" aria-hidden="true">${inPl ? "✓" : ""}</span>` : "")
      + `<div class="meta"><div class="t">${esc(s.title)}</div>`
      + (s.artist ? `<div class="a">${esc(s.artist)}</div>` : "") + snippet
      + (pickPl ? `<span class="visually-hidden">${inPl ? "(v playlistu)" : "(není v playlistu)"}</span>` : "") + "</div>"
      + (favs.has(s.id) ? `<span class="star" aria-label="oblíbená">★</span>` : "")
      + (s.key ? `<span class="key" title="První akord">${esc(s.key)}</span>` : "") + "</a></li>";
  }
  $("#list").innerHTML = html;
  $("#empty").hidden = rows.length > 0;
  $("#count").textContent = songsLabel(rows.length);
  renderPickBar();
  renderIndex(letters.length > 3 ? letters : []);
}

function renderPickBar() {
  const pl = pick && plById(pick);
  $("#pick-bar").hidden = !pl;
  if (pl) {
    $("#pick-name").textContent = `„${pl.name}“`;
    $("#pick-count").textContent = `(${pl.songs.length})`;
  }
}

function togglePick(songId) {
  const pl = plById(pick);
  if (!pl) return;
  const i = pl.songs.indexOf(songId);
  if (i >= 0) pl.songs.splice(i, 1); else pl.songs.push(songId);
  savePlaylist(pl.id);
  // update just the row – re-rendering the whole list would lose the finger position
  const link = [...$("#list").querySelectorAll("a[data-id]")].find((a) => a.dataset.id === songId);
  if (link) {
    const on = i < 0;
    link.parentElement.classList.toggle("picked", on);
    link.querySelector(".pick").textContent = on ? "✓" : "";
    link.querySelector(".meta .visually-hidden").textContent = on ? "(v playlistu)" : "(není v playlistu)";
  }
  renderPickBar();
}

function highlight(text, folded, words) {
  const chars = [...text];
  const marks = new Array(chars.length).fill(false);
  for (const w of words) {
    for (let i = folded.indexOf(w); i >= 0; i = folded.indexOf(w, i + w.length)) {
      for (let k = i; k < i + w.length; k++) marks[k] = true;
    }
  }
  let out = "", open = false;
  chars.forEach((ch, i) => {
    if (marks[i] !== open) { out += open ? "</mark>" : "<mark>"; open = marks[i]; }
    out += esc(ch);
  });
  return out + (open ? "</mark>" : "");
}

// ── A–Z index: tap or drag a finger along it ──
function renderIndex(letters) {
  const az = $("#az");
  az.innerHTML = letters.map((L) => `<button type="button" data-l="${esc(L)}" aria-label="Písmeno ${esc(L)}">${esc(L)}</button>`).join("");
  az.hidden = !letters.length;
  $("#list").classList.toggle("indexed", letters.length > 0);
  updateHeaderHeight();
}
function updateHeaderHeight() {
  document.documentElement.style.setProperty("--hdr", `${$("#view-list .bar").offsetHeight}px`);
}
function jumpTo(letter) {
  const li = document.querySelector(`#list .letter[data-l="${CSS.escape(letter)}"]`);
  if (li) window.scrollTo(0, li.getBoundingClientRect().top + window.scrollY - $("#view-list .bar").offsetHeight);
}
let endIndexDrag = () => {};
function bindIndex() {
  const az = $("#az");
  const bubble = document.createElement("div");
  bubble.id = "az-bubble";
  bubble.hidden = true;
  bubble.setAttribute("aria-hidden", "true");
  document.body.append(bubble);
  let lastLetter = "", safety = 0;
  const pick = (e) => {
    // Safety net: some mobile browsers occasionally drop pointerup/pointercancel.
    clearTimeout(safety);
    safety = setTimeout(end, 3000);
    const el = document.elementFromPoint(az.getBoundingClientRect().left + az.offsetWidth / 2, e.clientY);
    const letter = el?.parentNode === az ? el.dataset.l : null;
    if (!letter || letter === lastLetter) return;
    lastLetter = letter;
    jumpTo(letter);
    bubble.textContent = letter;
    bubble.hidden = false;
    for (const b of az.children) b.classList.toggle("on", b === el);
  };
  const end = () => {
    clearTimeout(safety);
    lastLetter = "";
    bubble.hidden = true;
    for (const b of az.children) b.classList.remove("on");
  };
  endIndexDrag = end;
  az.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return; // mouse uses plain clicks below
    az.setPointerCapture(e.pointerId);
    pick(e);
    e.preventDefault();
  });
  az.addEventListener("pointermove", (e) => { if (az.hasPointerCapture(e.pointerId)) pick(e); });
  az.addEventListener("pointerup", end);
  az.addEventListener("pointercancel", end);
  az.addEventListener("lostpointercapture", end);
  window.addEventListener("pointerup", end);
  window.addEventListener("blur", end);
  document.addEventListener("visibilitychange", end);
  az.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) jumpTo(b.dataset.l); });
  window.addEventListener("resize", updateHeaderHeight);
}

// ── Song view ──
const isBlank = (str) => !str.replace(/[\s |/:.]/g, "");
const isChordOnly = (line) => line.every((seg) => isBlank(typeof seg === "string" ? seg : seg[1]));

function renderSong() {
  hideChord();
  const s = current;
  const steps = transpose[s.id] || 0;
  let html = "";
  for (const block of s.blocks) {
    const first = block.lines[0];
    const hasChords = first?.some((seg) => typeof seg !== "string") && !isChordOnly(first);
    const cls = ["block", block.type, block.label ? "" : "nolabel", hasChords ? "chords" : "", block.lines.length ? "" : "ref"]
      .filter(Boolean).join(" ");
    const body = block.lines.length
      ? block.lines.map((line) => renderLine(line, steps)).join("")
      : `<div class="ln">${block.type === "chorus" ? "Refrén" : ""}</div>`;
    html += `<div class="${cls}"><div class="lab">${esc(block.label || "")}</div><div class="body">${body}</div></div>`;
  }
  const el = $("#song");
  el.innerHTML = html;
  el.style.setProperty("--fs", `${settings.font}px`);
  el.classList.toggle("nochords", !settings.chords);
  $("#tr").textContent = steps > 0 ? `+${steps}` : String(steps);
}

function renderLine(line, steps) {
  if (!line.length) return `<div class="ln gap"></div>`;
  const hasChord = line.some((seg) => typeof seg !== "string");
  const chordOnly = hasChord && isChordOnly(line);
  let html = "";
  for (const seg of line) {
    if (typeof seg === "string") { html += esc(seg); continue; }
    const [chord, text] = seg;
    const anchor = /^\S*/.exec(text)[0]; // syllable / word the chord sits on
    html += `<span class="an"><span class="c">${chordHtml(chord, steps)}</span>`
      + `<span class="w">${esc(anchor) || "​"}</span></span>${esc(text.slice(anchor.length))}`;
  }
  return `<div class="ln${hasChord ? " ch" : ""}${chordOnly ? " chordonly" : ""}">${html}</div>`;
}

// ── Chord diagram popover ──
let chordAnchor = null;
function showChord(el) {
  const pop = $("#chord-pop");
  if (chordAnchor === el && !pop.hidden) { hideChord(); return; }
  const name = el.dataset.ch;
  const chord = parseChord(name);
  const frets = chord && chordFrets(chord);
  const notes = [];
  if (chord) notes.push(qualityLabel(chord.quality));
  if (chord?.approx) notes.push("zjednodušeně");
  if (chord?.bass) notes.push(`basa ${chord.bass}`);
  pop.innerHTML = `<div class="cp-head"><strong>${esc(name)}</strong><span class="muted">${esc(notes.filter(Boolean).join(" · "))}</span></div>`
    + (frets ? chordSvg(frets) : `<p class="muted">Diagram není k dispozici.</p>`);
  pop.hidden = false;
  chordAnchor = el;
  // place under the chord (above it when there is no room), clamped to the viewport
  const r = el.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), document.documentElement.clientWidth - w - 8);
  const below = r.bottom + 6 + h < window.innerHeight;
  pop.style.left = `${left + window.scrollX}px`;
  pop.style.top = `${(below ? r.bottom + 6 : r.top - h - 6) + window.scrollY}px`;
}
function hideChord() {
  $("#chord-pop").hidden = true;
  chordAnchor = null;
}

const VIEWS = ["list", "song", "playlists", "playlist"];
function showView(name) {
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== name;
}

function openSong(id, plId) {
  const s = byId.get(id);
  if (!s) { goHome(); return; }
  current = s;
  currentPl = plId;
  $("#s-title").textContent = s.title;
  $("#s-artist").textContent = s.artist;
  $("#s-artist").disabled = !s.artist;
  document.title = `${s.title} – Zpěvník`;
  updateFav();
  renderSong();
  renderPlNav();
  renderAuth();
  showView("song");
  window.scrollTo(0, 0);
  wakeLock(true);
}
function showList() {
  current = null;
  document.title = "Zpěvník";
  showView("list");
  renderList();
}

// previous / next song when the song was opened from a playlist
function plNeighbours() {
  const pl = currentPl && plById(currentPl);
  const ids = pl ? pl.songs.filter((x) => byId.has(x)) : [];
  const i = current ? ids.indexOf(current.id) : -1;
  const href = (sid) => sid && `#/p/${encodeURIComponent(pl.id)}/s/${encodeURIComponent(sid)}`;
  return i < 0 ? null : { pl, ids, i, prev: href(ids[i - 1]), next: href(ids[i + 1]) };
}

function renderPlNav() {
  const nb = plNeighbours();
  $("#pl-nav").hidden = !nb;
  $("#pl-step").hidden = !nb;
  if (!nb) return;
  const { pl, ids, i } = nb;
  $("#pl-step-prev").disabled = !nb.prev;
  $("#pl-step-next").disabled = !nb.next;
  const base = `#/p/${encodeURIComponent(pl.id)}`;
  const link = (el, sid) => {
    el.hidden = !sid;
    if (!sid) return;
    el.href = `${base}/s/${encodeURIComponent(sid)}`;
    el.querySelector("span").textContent = byId.get(sid).title;
  };
  link($("#pl-prev"), ids[i - 1]);
  link($("#pl-next"), ids[i + 1]);
  $("#pl-pos").href = base;
  $("#pl-pos").textContent = `${pl.name} · ${i + 1}/${ids.length}`;
}

// ── Playlists view ──
function showPlaylists() {
  current = null;
  currentPl = null;
  document.title = "Playlisty – Zpěvník";
  showView("playlists");
  renderPlaylists();
  if (!saving.size) loadPlaylists();
}

function renderPlaylists() {
  const sorted = [...playlists].sort((a, b) => collator.compare(a.name, b.name));
  $("#pl-list").innerHTML = sorted.map((pl) => {
    const n = pl.songs.filter((x) => byId.has(x)).length;
    return `<li><a href="#/p/${encodeURIComponent(pl.id)}"><div class="meta"><div class="t">${esc(pl.name)}</div>`
      + `<div class="a">${songsLabel(n)}</div></div><span class="chev" aria-hidden="true">›</span></a></li>`;
  }).join("");
  const empty = $("#pl-empty");
  empty.hidden = sorted.length > 0;
  empty.textContent = plState === "loading" ? "Načítám…"
    : plState === "error" ? "Playlisty se nepodařilo načíst."
    : auth ? "Zatím tu nejsou žádné playlisty. Vytvoř první." : "Zatím tu nejsou žádné playlisty.";
  renderAuth();
}

// ── One playlist ──
function showPlaylist(id) {
  current = null;
  if (currentPl !== id) {
    editing = false;
    $("#p-search").value = "";
    $("#p-search-clear").hidden = true;
  }
  currentPl = id;
  showView("playlist");
  renderPlaylist();
  if (plState !== "loading" && !plById(id) && !saving.size) loadPlaylists(); // e.g. created by someone else meanwhile
}

function renderPlaylist() {
  const pl = plById(currentPl);
  document.title = `${pl ? pl.name : "Playlist"} – Zpěvník`;
  $("#p-title").textContent = pl ? pl.name : "Playlist";
  const ids = pl ? pl.songs : [];
  const known = ids.filter((x) => byId.has(x));
  $("#p-count").textContent = pl ? songsLabel(known.length) : "";
  const canEdit = auth && Boolean(pl);
  if (!canEdit) editing = false;
  $("#p-edit").hidden = !canEdit;
  $("#p-edit").textContent = editing ? "Hotovo" : "Upravit";
  setPressed($("#p-edit"), editing);
  $("#p-tools").hidden = !editing;

  // same search as the main list, but the playlist order is kept
  const words = fold($("#p-search").value.trim()).split(/\s+/).filter(Boolean);
  const hits = words.length ? new Map(search(known.map((x) => byId.get(x)), words).map((r) => [r.s.id, r.hit])) : null;

  const base = pl ? `#/p/${encodeURIComponent(pl.id)}` : "";
  let n = 0;
  $("#p-songs").innerHTML = ids.map((sid, i) => {
    const s = byId.get(sid);
    if (s) n += 1; // position in the playlist, also while filtering
    if (!s && (!editing || hits)) return ""; // song was removed from the songbook
    if (hits && !hits.has(sid)) return "";
    const controls = editing
      ? `<div class="row-edit">`
        + `<button type="button" data-mv="-1" data-i="${i}" aria-label="Posunout nahoru"${i === 0 ? " disabled" : ""}>↑</button>`
        + `<button type="button" data-mv="1" data-i="${i}" aria-label="Posunout dolů"${i === ids.length - 1 ? " disabled" : ""}>↓</button>`
        + `<button type="button" data-rm data-i="${i}" aria-label="Odebrat z playlistu">✕</button></div>`
      : "";
    if (!s) return `<li class="gone"><div class="row"><div class="meta"><div class="t">${esc(sid)}</div><div class="a">píseň už ve zpěvníku není</div></div></div>${controls}</li>`;
    const hit = hits ? hits.get(sid) : -1;
    const snippet = hit >= 0 ? `<div class="hit">${highlight(s.lines[hit], s.fLines[hit], words)}</div>` : "";
    return `<li><a href="${base}/s/${encodeURIComponent(sid)}"><span class="num">${n}.</span><div class="meta"><div class="t">${esc(s.title)}</div>`
      + (s.artist ? `<div class="a">${esc(s.artist)}</div>` : "") + snippet + "</div>"
      + (s.key ? `<span class="key" title="První akord">${esc(s.key)}</span>` : "") + `</a>${controls}</li>`;
  }).join("");

  $("#p-search-form").hidden = !pl || !known.length;
  const empty = $("#p-empty");
  const nothingFound = Boolean(hits && !hits.size);
  empty.hidden = Boolean(pl && ids.length) && !nothingFound;
  empty.textContent = !pl
    ? (plState === "loading" ? "Načítám…" : plState === "error" ? "Playlisty se nepodařilo načíst." : "Tento playlist neexistuje.")
    : nothingFound ? "Nic nenalezeno."
    : auth ? "Playlist je prázdný. Písně přidáš tlačítkem Upravit → Přidat písně." : "Playlist je prázdný.";
}

async function onPlaylistTool(e) {
  const action = e.target.closest("button")?.dataset.pact;
  const pl = plById(currentPl);
  if (!action || !pl) return;
  if (action === "add") {
    pick = pl.id;
    navigate("#/");
  } else if (action === "rename") {
    const name = await ask({ title: "Přejmenovat playlist", input: { value: pl.name, label: "Název", maxLength: 80 }, ok: "Uložit" });
    if (name === null || name.trim() === pl.name) return;
    pl.name = name.trim();
    renderPlaylist();
    savePlaylist(pl.id);
  } else if (action === "delete") {
    const ok = await ask({
      title: "Smazat playlist?",
      text: `Playlist „${pl.name}“ se smaže pro všechny. Písně ve zpěvníku zůstanou.`,
      ok: "Smazat",
      danger: true,
      submit: () => api.remove(pl.id),
    });
    if (!ok) return;
    playlists = playlists.filter((p) => p.id !== pl.id);
    toast("Playlist smazán");
    navigate("#/p", true);
  }
}

function onPlaylistRowEdit(e) {
  const btn = e.target.closest("button[data-i]");
  const pl = plById(currentPl);
  if (!btn || !pl) return;
  const i = Number(btn.dataset.i);
  let focus; // the control to keep keyboard focus on after re-rendering
  if (btn.dataset.rm !== undefined) {
    pl.songs.splice(i, 1);
    focus = `button[data-rm][data-i="${Math.min(i, pl.songs.length - 1)}"]`;
  } else {
    const j = i + Number(btn.dataset.mv);
    if (j < 0 || j >= pl.songs.length) return;
    [pl.songs[i], pl.songs[j]] = [pl.songs[j], pl.songs[i]];
    focus = `button[data-mv="${btn.dataset.mv}"][data-i="${j}"]`;
  }
  renderPlaylist();
  const next = $("#p-songs").querySelector(focus);
  if (next && !next.disabled) next.focus();
  savePlaylist(pl.id);
}

async function newPlaylist(songIds = []) {
  const name = await ask({ title: "Nový playlist", input: { placeholder: "např. Táborák 2026", label: "Název", maxLength: 80 }, ok: "Vytvořit" });
  if (name === null) return null;
  try {
    const { playlist } = await api.create(name.trim(), songIds);
    playlists.push(playlist);
    return playlist;
  } catch (err) {
    apiError(err);
    return null;
  }
}

// ── Add the open song to playlists ──
function openPlDialog() {
  if (!current) return;
  renderPlDialog();
  $("#pl-dlg").showModal();
}
function renderPlDialog() {
  const sorted = [...playlists].sort((a, b) => collator.compare(a.name, b.name));
  $("#pl-dlg-list").innerHTML = sorted.length
    ? sorted.map((pl) => `<label><input type="checkbox" data-pid="${esc(pl.id)}"${pl.songs.includes(current.id) ? " checked" : ""}>`
      + `<span>${esc(pl.name)}</span></label>`).join("")
    : `<p class="muted">Zatím žádné playlisty.</p>`;
}

// ── Saving (optimistic: local state changes first, saves run one after another per playlist) ──
const saving = new Map();  // playlist id -> running save
const dirty = new Set();
function savePlaylist(id) {
  dirty.add(id);
  if (saving.has(id)) return saving.get(id);
  const run = (async () => {
    try {
      while (dirty.has(id)) {
        dirty.delete(id);
        const pl = plById(id);
        if (!pl) return;
        const { playlist } = await api.update(pl);
        pl.version = playlist.version;
        pl.updated = playlist.updated;
      }
    } catch (err) {
      dirty.delete(id);
      apiError(err);
    } finally {
      saving.delete(id);
    }
  })();
  saving.set(id, run);
  return run;
}

function apiError(err) {
  if (err.status === 401) {
    auth = false;
    refreshView();
    toast("Přihlášení vypršelo – změna se neuložila.", "Přihlásit", () => { $("#toast").hidden = true; login(); });
    loadPlaylists();
  } else if (err.status === 409 && isPlaylist(err.data?.playlist)) {
    const fresh = err.data.playlist;
    playlists = playlists.map((p) => (p.id === fresh.id ? fresh : p));
    refreshView();
    toast("Playlist mezitím upravil někdo jiný – načetl jsem jeho verzi.");
  } else if (err.status === 404) {
    toast(err.message);
    loadPlaylists();
  } else {
    toast(err.message || "Něco se pokazilo.");
  }
}

async function loadPlaylists() {
  try {
    const data = await api.playlists();
    const list = Array.isArray(data?.playlists) ? data.playlists.filter(isPlaylist) : [];
    if (saving.size) return; // don't overwrite local changes that are still being saved
    playlists = list;
    plState = "ok";
  } catch {
    if (plState !== "ok") plState = "error";
  }
  refreshView();
}

// ── Login ──
function renderAuth() {
  $("#auth-btn").textContent = auth ? "Odhlásit" : "Přihlásit";
  $("#auth-btn").title = auth ? "Odhlásit (úpravy playlistů)" : "Přihlásit pro úpravy playlistů";
  $("#pl-actions").hidden = !auth;
  $("#add-pl").hidden = !auth || !current;
}
async function login() {
  const ok = await ask({
    title: "Přihlášení",
    text: "Vytvářet a upravovat playlisty může jen ten, kdo zná heslo.",
    input: { type: "password", autocomplete: "current-password", label: "Heslo" },
    ok: "Přihlásit",
    submit: (password) => api.login(password),
  });
  if (!ok) return false;
  auth = true;
  refreshView();
  toast("Přihlášeno");
  return true;
}
async function logout() {
  try { await api.logout(); } catch (err) { toast(err.message); return; }
  auth = false;
  editing = false;
  pick = null;
  refreshView();
  toast("Odhlášeno");
}

// re-render whatever is on screen after playlists or login state changed
function refreshView() {
  renderAuth();
  if (!$("#view-playlists").hidden) renderPlaylists();
  else if (!$("#view-playlist").hidden) renderPlaylist();
  else if (!$("#view-song").hidden) renderPlNav();
  else if (!$("#view-list").hidden && pick) {
    if (!auth || !plById(pick)) pick = null;
    renderList();
  }
  if ($("#pl-dlg").open) renderPlDialog();
}

// ── Dialog: prompt / confirm / login. Resolves with the value (or true), null when cancelled. ──
function ask({ title, text = "", input = null, ok = "OK", danger = false, submit = null }) {
  const dlg = $("#dlg"), form = $("#dlg-form"), inp = $("#dlg-input"), err = $("#dlg-error"), okBtn = $("#dlg-ok");
  $("#dlg-title").textContent = title;
  $("#dlg-text").textContent = text;
  $("#dlg-text").hidden = !text;
  inp.hidden = !input;
  if (input) {
    inp.type = input.type || "text";
    inp.value = input.value || "";
    inp.placeholder = input.placeholder || "";
    inp.autocomplete = input.autocomplete || "off";
    inp.maxLength = input.maxLength || 200;
    $("#dlg-label").textContent = input.label || title;
  }
  err.hidden = true;
  okBtn.textContent = ok;
  okBtn.classList.toggle("danger", danger);
  okBtn.disabled = false;
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      form.onsubmit = null;
      $("#dlg-cancel").onclick = null;
      dlg.onclose = null;
      if (dlg.open) dlg.close();
      inp.value = ""; // never keep a password in the DOM
      resolve(value);
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      const value = input ? inp.value : true;
      if (input && !value.trim()) { inp.focus(); return; }
      if (!submit) { finish(value); return; }
      okBtn.disabled = true;
      err.hidden = true;
      try {
        await submit(value);
        finish(true); // don't hand a password around
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
        okBtn.disabled = false;
        if (input) inp.select();
      }
    };
    $("#dlg-cancel").onclick = () => finish(null);
    dlg.onclose = () => finish(null); // Esc
    dlg.showModal();
    if (input) { inp.focus(); inp.select(); }
  });
}
function updateFav() {
  const on = favs.has(current.id);
  $("#fav").textContent = on ? "★" : "☆";
  $("#fav").setAttribute("aria-pressed", String(on));
}

// ── Auto-scroll ──
let scrollRAF = 0, scrollPos = 0, lastT = 0;
function startScroll() {
  setPressed($("#scroll-btn"), true);
  $("#scroll-btn").textContent = "❚❚";
  scrollPos = window.scrollY;
  lastT = 0;
  const step = (t) => {
    if (lastT) {
      scrollPos += ((t - lastT) / 1000) * SCROLL_BASE * settings.speed * (settings.font / 17);
      window.scrollTo(0, scrollPos);
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) { stopScroll(); return; }
    }
    lastT = t;
    scrollRAF = requestAnimationFrame(step);
  };
  scrollRAF = requestAnimationFrame(step);
}
function stopScroll() {
  cancelAnimationFrame(scrollRAF);
  scrollRAF = 0;
  setPressed($("#scroll-btn"), false);
  $("#scroll-btn").textContent = "▶";
}
// manual scrolling during auto-scroll takes over the position
window.addEventListener("touchend", () => { scrollPos = window.scrollY; }, { passive: true });
window.addEventListener("wheel", () => { scrollPos = window.scrollY; }, { passive: true });

// ── Keep the screen on while a song is open ──
let lock = null;
async function wakeLock(on) {
  try {
    if (on && !lock && "wakeLock" in navigator) {
      lock = await navigator.wakeLock.request("screen");
      lock.addEventListener("release", () => { lock = null; });
    } else if (!on && lock) {
      await lock.release();
      lock = null;
    }
  } catch { /* not supported or denied */ }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && current) wakeLock(true);
});

// ── Theme ──
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const root = document.documentElement;
  if (settings.theme === "auto") root.removeAttribute("data-theme");
  else root.dataset.theme = settings.theme;
  const btn = $("#theme-btn");
  btn.textContent = THEMES[settings.theme];
  btn.setAttribute("aria-label", THEME_LABELS[settings.theme]);
  btn.title = THEME_LABELS[settings.theme];
  const dark = settings.theme === "dark" || (settings.theme === "auto" && darkQuery.matches);
  $('meta[name="theme-color"]').content = dark ? "#1d1d1d" : "#d4622a";
}

// ── UI wiring ──
function toast(message, actionLabel, onAction) {
  const el = $("#toast");
  el.replaceChildren(message);
  if (actionLabel) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = actionLabel;
    btn.addEventListener("click", onAction);
    el.append(" ", btn);
  }
  el.hidden = false;
  clearTimeout(toast.timer);
  if (!actionLabel) toast.timer = setTimeout(() => { el.hidden = true; }, 2500);
}

const setPressed = (btn, on) => btn.setAttribute("aria-pressed", String(on));
const updateFavsBtn = () => setPressed($("#favs-btn"), settings.onlyFavs);
const updateChordBtn = () => setPressed($("#chords-btn"), settings.chords);
const updateSpeedBtn = () => { $("#speed-btn").textContent = `${String(settings.speed).replace(".", ",")}×`; };
const resetListScroll = () => window.scrollTo(0, 0);

function onToolClick(e) {
  const action = e.target.closest("button")?.dataset.act;
  if (!action || !current) return;
  const id = current.id;
  switch (action) {
    case "tr+":
    case "tr-": {
      const v = (((transpose[id] || 0) + (action === "tr+" ? 1 : -1) + 18) % 12) - 6; // range -6..+5
      if (v) transpose[id] = v; else delete transpose[id];
      store.set("transpose", transpose);
      if (v && !settings.chords) { settings.chords = true; saveSettings(); updateChordBtn(); }
      renderSong();
      break;
    }
    case "chords":
      settings.chords = !settings.chords;
      saveSettings(); updateChordBtn(); renderSong();
      break;
    case "font+":
    case "font-":
      settings.font = Math.min(FONT_MAX, Math.max(FONT_MIN, settings.font + (action === "font+" ? 1 : -1)));
      saveSettings(); renderSong();
      break;
    case "scroll":
      if (scrollRAF) stopScroll(); else startScroll();
      break;
    case "speed":
      settings.speed = SPEEDS[(SPEEDS.indexOf(settings.speed) + 1) % SPEEDS.length];
      saveSettings(); updateSpeedBtn();
      break;

  }
}

function bind() {
  let debounce;
  const syncSearchClear = () => { $("#search-clear").hidden = !$("#search").value; };
  $("#search").addEventListener("input", () => {
    syncSearchClear();
    clearTimeout(debounce);
    debounce = setTimeout(() => { renderList(); resetListScroll(); }, 120);
  });
  $("#search-clear").addEventListener("click", () => {
    $("#search").value = "";
    syncSearchClear();
    renderList(); resetListScroll();
    $("#search").focus();
  });
  $("#search-form").addEventListener("submit", (e) => { e.preventDefault(); $("#search").blur(); });
  $("#artist").addEventListener("change", (e) => {
    setArtist(e.target.value);
    renderList(); resetListScroll();
  });
  $("#artist-clear").addEventListener("click", () => {
    setArtist("");
    renderList(); resetListScroll();
  });
  $("#favs-btn").addEventListener("click", () => {
    settings.onlyFavs = !settings.onlyFavs;
    saveSettings(); updateFavsBtn(); renderList(); resetListScroll();
  });
  // tapping the artist in the song view lists all their songs
  $("#s-artist").addEventListener("click", () => {
    if (!current?.artist) return;
    settings.onlyFavs = false;
    setArtist(current.artist);
    $("#search").value = "";
    $("#search-clear").hidden = true;
    updateFavsBtn();
    scrollMem.set("#/", 0);
    navigate("#/");
  });
  bindIndex();
  $("#theme-btn").addEventListener("click", () => {
    const keys = Object.keys(THEMES);
    settings.theme = keys[(keys.indexOf(settings.theme) + 1) % keys.length];
    saveSettings(); applyTheme();
  });
  for (const btn of document.querySelectorAll(".back")) btn.addEventListener("click", goBack);
  $("#fav").addEventListener("click", () => {
    if (favs.has(current.id)) favs.delete(current.id); else favs.add(current.id);
    store.set("favs", [...favs]);
    updateFav();
    toast(favs.has(current.id) ? "Přidáno do oblíbených" : "Odebráno z oblíbených");
  });
  $(".tools").addEventListener("click", onToolClick);
  $("#song").addEventListener("click", (e) => {
    const chord = e.target.closest(".cn");
    if (chord) showChord(chord); else hideChord();
  });
  $("#song").addEventListener("keydown", (e) => {
    const chord = e.target.closest(".cn");
    if (chord && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showChord(chord); }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideChord(); });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#chord-pop, #song")) hideChord();
  });
  // while adding songs to a playlist, tapping a song toggles it instead of opening it
  $("#list").addEventListener("click", (e) => {
    const link = e.target.closest("a[data-id]");
    if (!link || !pick) return;
    e.preventDefault();
    togglePick(link.dataset.id);
  });
  $("#pick-done").addEventListener("click", () => {
    pick = null;
    goBack();
  });

  // playlists
  $("#auth-btn").addEventListener("click", () => (auth ? logout() : login()));
  $("#pl-new").addEventListener("click", async () => {
    const pl = await newPlaylist();
    if (!pl) return;
    editing = true;
    currentPl = pl.id;
    navigate(`#/p/${encodeURIComponent(pl.id)}`);
  });
  $("#p-edit").addEventListener("click", () => { editing = !editing; renderPlaylist(); });
  let pDebounce;
  $("#p-search").addEventListener("input", () => {
    $("#p-search-clear").hidden = !$("#p-search").value;
    clearTimeout(pDebounce);
    pDebounce = setTimeout(renderPlaylist, 120);
  });
  $("#p-search-clear").addEventListener("click", () => {
    $("#p-search").value = "";
    $("#p-search-clear").hidden = true;
    renderPlaylist();
    $("#p-search").focus();
  });
  $("#p-search-form").addEventListener("submit", (e) => { e.preventDefault(); $("#p-search").blur(); });
  $("#p-tools").addEventListener("click", onPlaylistTool);
  $("#p-songs").addEventListener("click", onPlaylistRowEdit);
  $("#add-pl").addEventListener("click", openPlDialog);
  // previous / next song of the playlist; replace, so "back" still returns to the playlist
  const step = (dir) => { const target = plNeighbours()?.[dir]; if (target) navigate(target, true); };
  $("#pl-step-prev").addEventListener("click", () => step("prev"));
  $("#pl-step-next").addEventListener("click", () => step("next"));
  $("#pl-dlg-close").addEventListener("click", () => $("#pl-dlg").close());
  $("#pl-dlg-new").addEventListener("click", async () => {
    if (!current) return;
    const pl = await newPlaylist([current.id]);
    if (pl) { renderPlDialog(); toast(`Přidáno do „${pl.name}“`); }
  });
  $("#pl-dlg-list").addEventListener("change", (e) => {
    const box = e.target.closest("input[data-pid]");
    const pl = box && plById(box.dataset.pid);
    if (!pl || !current) return;
    const i = pl.songs.indexOf(current.id);
    if (box.checked && i < 0) pl.songs.push(current.id);
    if (!box.checked && i >= 0) pl.songs.splice(i, 1);
    savePlaylist(pl.id);
    renderPlNav();
  });

  // in-app links push a history entry, so "back" returns to where you were
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest('a[href^="#/"]');
    if (!link) return;
    e.preventDefault();
    navigate(link.getAttribute("href"), link.hasAttribute("data-replace"));
  });
  window.addEventListener("hashchange", route);
  window.addEventListener("popstate", route);
  darkQuery.addEventListener("change", applyTheme);
}

// ── Routing: #/  #/s/<song>  #/p  #/p/<playlist>  #/p/<playlist>/s/<song> ──
let lastHash = null;
const scrollMem = new Map(); // hash -> scroll position, restored when coming back

function navigate(href, replace = false) {
  if (replace) history.replaceState(history.state, "", href);
  else history.pushState({ internal: true }, "", href);
  route();
}
function goHome() {
  history.replaceState(null, "", "#/");
  lastHash = null;
  route();
}
function parentOf(hash) {
  const m = /^#\/p\/([^/]+)\/s\//.exec(hash);
  if (m) return `#/p/${m[1]}`;
  if (/^#\/p\/./.test(hash)) return "#/p";
  return "#/";
}
function goBack() {
  if (history.state?.internal) history.back();
  else navigate(parentOf(location.hash), true);
}

function route() {
  const hash = location.hash || "#/";
  if (hash === lastHash) return; // popstate and hashchange both fire on "back"
  if (lastHash !== null) scrollMem.set(lastHash, window.scrollY);
  lastHash = hash;
  endIndexDrag();
  hideChord();
  stopScroll();
  if ($("#pl-dlg").open) $("#pl-dlg").close();

  const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };
  let m, view;
  if ((m = /^#\/p\/([^/]+)\/s\/(.+)$/.exec(hash))) view = () => openSong(dec(m[2]), dec(m[1]));
  else if ((m = /^#\/s\/(.+)$/.exec(hash))) view = () => openSong(dec(m[1]), null);
  else if ((m = /^#\/p\/([^/]+)$/.exec(hash))) view = () => showPlaylist(dec(m[1]));
  else if (hash === "#/p") view = showPlaylists;
  else view = showList;

  if (view !== showList) pick = null;
  if (!hash.includes("/s/")) wakeLock(false);
  view();
  if (!hash.includes("/s/")) window.scrollTo(0, scrollMem.get(hash) || 0);
}

// ── Service worker (offline + installable app) ──
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.register("sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (hadController) toast("Je k dispozici nová verze zpěvníku.", "Obnovit", () => location.reload());
  });
}

async function init() {
  applyTheme();
  updateChordBtn();
  updateSpeedBtn();
  updateFavsBtn();
  bind();
  registerServiceWorker();
  api.session().then((d) => { auth = d?.auth === true; refreshView(); }).catch(() => {});
  try {
    await load();
  } catch {
    $("#empty").textContent = "Nepodařilo se načíst písničky.";
    $("#empty").hidden = false;
    return;
  }
  route();
  loadPlaylists();
}

init();
