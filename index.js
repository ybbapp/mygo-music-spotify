const api = "https://api.spotify.com/v1";
const accounts = "https://accounts.spotify.com";
const redirectPort = 43110;
const redirectURI = `http://127.0.0.1:${redirectPort}/callback`;
const scopes = [
  "streaming",
  "app-remote-control",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-recently-played",
  "user-read-playback-position",
  "user-top-read",
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
].join(" ");

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// Sign-in: Authorization Code with PKCE, so no client secret is needed.

function clientId() {
  const id = (host.setting("clientId") || "").trim();
  if (!id) throw fail("setup", "Paste the Client ID of your Spotify app in the plugin's settings");
  return id;
}

const session = () => host.storage.get("session");

function endSession() {
  host.storage.remove("session");
  host.storage.remove("me");
}

async function tokenRequest(params) {
  const res = await fetch(`${accounts}/api/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId(), ...params }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(body.error_description || body.error || `token: ${res.status}`);
    e.oauth = body.error;
    throw e;
  }
  return body;
}

function keep(tokens, previous = {}) {
  const s = {
    access: tokens.access_token,
    refresh: tokens.refresh_token || previous.refresh,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    scope: tokens.scope || previous.scope,
  };
  host.storage.set("session", s);
  return s;
}

// Requests made together find the token expired together. One refresh serves
// them all: Spotify may rotate the refresh token and turn the old one down.
let refreshing = null;
function refresh(s) {
  refreshing ||= tokenRequest({ grant_type: "refresh_token", refresh_token: s.refresh })
    .then(
      (tokens) => keep(tokens, s),
      (e) => {
        if (e.oauth !== "invalid_grant") throw e;
        endSession();
        throw fail("signIn", "Your Spotify session has ended: sign in again");
      },
    )
    .finally(() => (refreshing = null));
  return refreshing;
}

async function accessToken(force) {
  let s = session();
  if (!s) throw fail("signIn");
  if (force || Date.now() > s.expiresAt - 60000) s = await refresh(s);
  return s.access;
}

const unreserved = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

function randomString(length) {
  let out = "";
  for (let i = 0; i < length; i++) out += unreserved[Math.floor(Math.random() * unreserved.length)];
  return out;
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

// The plugin runtime has no crypto.subtle, and PKCE needs SHA-256.
function sha256(input) {
  const bytes = [...input];
  const bits = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bits >>> (i * 8)) & 0xff);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const h = [...H];
  const w = new Array(64);
  for (let at = 0; at < bytes.length; at += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = (bytes[at + i * 4] << 24) | (bytes[at + i * 4 + 1] << 16) | (bytes[at + i * 4 + 2] << 8) | bytes[at + i * 4 + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, k] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (k + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [k, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
    }
    [a, b, c, d, e, f, g, k].forEach((v, i) => (h[i] = (h[i] + v) | 0));
  }
  return h.flatMap((v) => [v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function base64url(bytes) {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.ceil((Math.min(3, bytes.length - i) * 4) / 3);
    for (let j = 0; j < chars; j++) out += abc[(n >>> (18 - 6 * j)) & 63];
  }
  return out;
}

export async function signIn() {
  const id = clientId();
  const verifier = randomString(64);
  const state = randomString(16);
  // Listen before the browser opens: Spotify redirects an app it already
  // approved straight back.
  const back = host.waitForRedirect({
    port: redirectPort,
    path: "/callback",
    timeout: 3 * 60 * 1000,
    page: "Signed in to Spotify. You can close this page.",
  });
  const query = new URLSearchParams({
    client_id: id,
    response_type: "code",
    redirect_uri: redirectURI,
    scope: scopes,
    state,
    code_challenge_method: "S256",
    code_challenge: base64url(sha256(new TextEncoder().encode(verifier))),
  });
  host.signInPrompt({ text: "Approve access in your browser" });
  host.openURL(`${accounts}/authorize?${query}`);
  const answer = await back;
  if (answer.state !== state) throw new Error("That sign-in wasn't this one: try again");
  if (answer.error) {
    throw new Error(answer.error === "access_denied" ? "Spotify sign-in was cancelled" : `Spotify: ${answer.error}`);
  }
  keep(await tokenRequest({ grant_type: "authorization_code", code: answer.code, redirect_uri: redirectURI, code_verifier: verifier }));
  // Start the local audio sign-in now, so the browser pairing page is ready
  // when the listener first plays. It must not make Web API sign-in fail.
  const who = await account();
  try {
    let status = await startHelper();
    if (!status.ready && ["error", "signed_out"].includes(status.auth?.state)) status = await restartAudio();
    if (!status.ready && status.auth?.state === "login_required") promptAudioAuth(status.auth);
  } catch {}
  return who;
}

export async function signOut() {
  endSession();
  host.storage.remove("device");
  try {
    await Promise.race([
      fetch(helperURL("/logout"), { method: "POST" }),
      sleep(500),
    ]);
  } catch {}
  if (helperProcess) {
    try {
      helperProcess.kill();
    } catch {}
    helperProcess = null;
  }
  helperStarting = null;
}

export async function setSetting({ key }) {
  if (key === "clientId") await signOut();
}

export async function account() {
  if (!session()) return null;
  let me;
  try {
    me = await call("GET", "/me");
  } catch (e) {
    if (e.status !== 403) throw e;
    endSession();
    throw fail(
      "signIn",
      "Spotify won't let this account in: add it under User Management in your app's dashboard, and check the app's owner has Premium",
    );
  }
  host.storage.set("me", me.id);
  return { id: me.id, name: me.display_name || me.id, imageUrl: imageOf(me.images) };
}

// Requests.

const noDevice = "Open Spotify on this computer, your phone or a speaker, then play again";

function apiError(res, data, path) {
  const err = data?.error || {};
  let e;
  if (res.status === 429) {
    e = new Error("Spotify is limiting requests: try again in a moment");
    e.retryAfter = Number(res.headers.get("retry-after")) || 5;
  } else if (err.reason === "PREMIUM_REQUIRED") {
    e = new Error("Playing through Spotify needs Premium");
  } else if (err.reason === "NO_ACTIVE_DEVICE") {
    e = new Error(noDevice);
  } else {
    e = new Error(err.message ? `Spotify: ${err.message}` : `${path}: ${res.status}`);
  }
  e.status = res.status;
  return e;
}

async function call(method, path, { query, body } = {}) {
  const url = new URL(path.startsWith("https://") ? path : api + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { authorization: `Bearer ${await accessToken(attempt > 0)}` };
    if (body) headers["content-type"] = "application/json";
    res = await fetch(url.href, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status !== 401) break;
  }
  if (res.status === 401) {
    endSession();
    throw fail("signIn", "Your Spotify session has ended: sign in again");
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    // Some writes answer with plain text, which says nothing more than the status.
  }
  if (!res.ok) throw apiError(res, data, url.pathname);
  return data;
}

async function pages(path, query, pick, atMost) {
  const out = [];
  let next = path;
  for (let i = 0; next && i < atMost; i++) {
    const page = await call("GET", next, i === 0 ? { query } : {});
    out.push(...page.items.map(pick).filter(Boolean));
    next = page.next;
  }
  return out;
}

async function contains(uris) {
  const out = [];
  for (let i = 0; i < uris.length; i += 40) {
    out.push(...(await call("GET", "/me/library/contains", { query: { uris: uris.slice(i, i + 40).join(",") } })));
  }
  return out;
}

const setSaved = (uri, on) => call(on ? "PUT" : "DELETE", "/me/library", { query: { uris: uri } });

// What Spotify answers, as the app has it. A podcast episode is a track whose
// ID says so, as playing it takes its URI.

const imageOf = (images) => images?.[0]?.url;
const artistsOf = (list) => (list || []).map((a) => ({ id: a.id || "", name: a.name }));
const episodeId = (id) => `episode:${id}`;
const uriOf = (id) => (id.startsWith("episode:") ? `spotify:${id}` : `spotify:track:${id}`);

const artistOf = (a) => (a ? { id: a.id, name: a.name, imageUrl: imageOf(a.images) } : null);

function albumOf(a) {
  if (!a) return null;
  return { id: a.id, name: a.name, imageUrl: imageOf(a.images), artists: artistsOf(a.artists), released: a.release_date };
}

function trackOf(t, album) {
  if (!t?.id) return null;
  if (t.type === "episode") return episodeOf(t);
  return {
    id: t.id,
    name: t.name,
    artists: artistsOf(t.artists),
    album: albumOf(album || t.album) || { id: "", name: "" },
    duration: t.duration_ms,
    url: t.external_urls?.spotify,
    unavailable: t.is_playable === false || undefined,
  };
}

function episodeOf(e, show = e?.show || {}) {
  if (!e?.id) return null;
  return {
    id: episodeId(e.id),
    name: e.name,
    artists: [{ id: "", name: show.name || "" }],
    album: { id: "", name: show.name || "", imageUrl: imageOf(e.images) || imageOf(show.images) },
    duration: e.duration_ms,
    url: e.external_urls?.spotify,
    showId: show.id,
    description: e.description,
    published: e.release_date,
  };
}

function playlistOf(p) {
  if (!p) return null;
  const mine = p.owner?.id === host.storage.get("me") || p.collaborative;
  return {
    id: p.id,
    name: p.name,
    imageUrl: imageOf(p.images),
    description: p.description || undefined,
    owner: p.owner?.display_name || p.owner?.id,
    trackCount: (p.items || p.tracks)?.total,
    mine: mine || undefined,
  };
}

const showOf = (s) =>
  s ? { id: s.id, name: s.name, imageUrl: imageOf(s.images), description: s.description, episodeCount: s.total_episodes } : null;

const unique = (tracks) => [...new Map(tracks.map((t) => [t.id, t])).values()];

// Pages.

async function recentTracks() {
  const r = await call("GET", "/me/player/recently-played", { query: { limit: 50 } });
  return unique(r.items.map((i) => trackOf(i.track)).filter(Boolean));
}

// Spotify gives apps like this one no editorial or personalized shelves, so
// Home is made of the listener's own history and library.
export async function home() {
  const [recent, topTracks, topArtists, albums] = await Promise.all([
    recentTracks(),
    call("GET", "/me/top/tracks", { query: { limit: 20, time_range: "short_term" } }),
    call("GET", "/me/top/artists", { query: { limit: 20 } }),
    call("GET", "/me/albums", { query: { limit: 20 } }),
  ]);
  const sections = [
    { title: "Recently Played", tracks: recent.slice(0, 20) },
    { title: "Your Top Tracks", tracks: topTracks.items.map((t) => trackOf(t)).filter(Boolean) },
    { title: "Your Top Artists", artists: topArtists.items.map(artistOf).filter(Boolean) },
    { title: "Saved Albums", albums: albums.items.map((i) => albumOf(i.album)).filter(Boolean) },
  ];
  return { title: "Home", sections: sections.filter((s) => (s.tracks || s.artists || s.albums).length) };
}

export async function recent() {
  return session() ? recentTracks() : [];
}

const searchPick = {
  tracks: (t) => trackOf(t),
  albums: albumOf,
  artists: artistOf,
  playlists: playlistOf,
  shows: showOf,
};

export async function search({ query, kind, offset }) {
  const pick = searchPick[kind];
  if (!pick) return { more: false };
  const type = kind.slice(0, -1);
  const r = await call("GET", "/search", { query: { q: query, type, limit: 10, offset } });
  const page = r[kind];
  return { [kind]: page.items.map(pick).filter(Boolean), more: Boolean(page.next) };
}

export async function album({ id }) {
  const [a, [saved]] = await Promise.all([call("GET", `/albums/${id}`), contains([`spotify:album:${id}`])]);
  const items = [...a.tracks.items];
  for (let next = a.tracks.next, i = 0; next && i < 20; i++) {
    const page = await call("GET", next);
    items.push(...page.items);
    next = page.next;
  }
  return { album: { ...albumOf(a), saved }, tracks: items.map((t) => trackOf(t, a)).filter(Boolean) };
}

export async function artist({ id }) {
  const a = await call("GET", `/artists/${id}`);
  const [albums, found] = await Promise.all([
    pages(`/artists/${id}/albums`, { include_groups: "album,single", limit: 10 }, albumOf, 5),
    // Spotify took an artist's top tracks away from apps like this one. Its
    // search ranks by popularity, which comes close.
    call("GET", "/search", { query: { q: `artist:"${a.name}"`, type: "track", limit: 10 } }),
  ]);
  const tracks = found.tracks.items.filter((t) => t?.artists?.some((x) => x.id === id)).map((t) => trackOf(t));
  return { artist: artistOf(a), tracks, albums };
}

// Playlists and the library.

export async function playlists() {
  if (!session()) return [];
  const queue = host.storage.get("queue")?.id;
  return pages("/me/playlists", { limit: 50 }, (p) => {
    const out = p?.id !== queue && playlistOf(p);
    return out && { ...out, saved: !out.mine || undefined };
  }, 20);
}

export async function playlist({ id }) {
  const p = await call("GET", `/playlists/${id}`);
  let tracks;
  try {
    tracks = await pages(`/playlists/${id}/items`, { limit: 50, additional_types: "track,episode" }, (i) => trackOf(i.item || i.track), 40);
  } catch (e) {
    if (e.status !== 403) throw e;
    throw new Error("Spotify only lets this plugin open playlists you own or collaborate on");
  }
  return { ...playlistOf(p), trackCount: tracks.length, tracks };
}

export async function createPlaylist({ name }) {
  return playlistOf(await call("POST", "/me/playlists", { body: { name, public: false } }));
}

export async function renamePlaylist({ id, name }) {
  await call("PUT", `/playlists/${id}`, { body: { name } });
}

export async function deletePlaylist({ id }) {
  await setSaved(`spotify:playlist:${id}`, false);
}

export async function savePlaylist({ id, on }) {
  await setSaved(`spotify:playlist:${id}`, on);
}

export async function addToPlaylist({ id, trackIds }) {
  for (let i = 0; i < trackIds.length; i += 100) {
    await call("POST", `/playlists/${id}/items`, { body: { uris: trackIds.slice(i, i + 100).map(uriOf) } });
  }
}

export async function removeFromPlaylist({ id, trackIds }) {
  for (let i = 0; i < trackIds.length; i += 100) {
    const items = trackIds.slice(i, i + 100).map((t) => ({ uri: uriOf(t) }));
    await call("DELETE", `/playlists/${id}/items`, { body: { items } });
  }
}

// Spotify inserts before an index of the list as it was, the app names where
// the track ends up.
export async function movePlaylistTrack({ id, from, to }) {
  await call("PUT", `/playlists/${id}/items`, { body: { range_start: from, insert_before: to > from ? to + 1 : to } });
}

export async function liked({ offset }) {
  const r = await call("GET", "/me/tracks", { query: { limit: 50, offset } });
  return { tracks: r.items.map((i) => trackOf(i.track)).filter(Boolean), more: Boolean(r.next) };
}

export async function isLiked({ ids }) {
  const saved = session() ? await contains(ids.map(uriOf)) : [];
  return Object.fromEntries(ids.map((id, i) => [id, Boolean(saved[i])]));
}

export async function like({ id, on }) {
  await setSaved(uriOf(id), on);
}

export async function savedAlbums({ offset }) {
  const r = await call("GET", "/me/albums", { query: { limit: 50, offset } });
  return { albums: r.items.map((i) => albumOf(i.album)).filter(Boolean).map((a) => ({ ...a, saved: true })), more: Boolean(r.next) };
}

export async function saveAlbum({ id, on }) {
  await setSaved(`spotify:album:${id}`, on);
}

// Podcasts.

export async function shows() {
  if (!session()) return [];
  return pages("/me/shows", { limit: 50 }, (i) => {
    const s = showOf(i.show);
    return s && { ...s, subscribed: true };
  }, 10);
}

export async function show({ id, offset }) {
  const [s, page, [subscribed]] = await Promise.all([
    call("GET", `/shows/${id}`),
    call("GET", `/shows/${id}/episodes`, { query: { limit: 50, offset } }),
    contains([`spotify:show:${id}`]),
  ]);
  return {
    show: { ...showOf(s), subscribed },
    episodes: page.items.map((e) => episodeOf(e, s)).filter(Boolean),
    more: Boolean(page.next),
  };
}

export async function subscribeShow({ id, on }) {
  await setSaved(`spotify:show:${id}`, on);
}

// Lyrics, from LRCLIB: the Web API has none. A translation may come from
// another LRCLIB entry, or from the listener's AI service when enabled.

export async function lyrics({ id }) {
  if (id.startsWith("episode:")) return {};
  const t = await call("GET", `/tracks/${id}`);
  const query = new URLSearchParams({
    track_name: t.name,
    artist_name: t.artists[0]?.name || "",
    album_name: t.album?.name || "",
    duration: String(Math.round(t.duration_ms / 1000)),
  });
  let found;
  try {
    const res = await timedFetch(`https://lrclib.net/api/get?${query}`, { headers: { "user-agent": "mygo-music-spotify/0.4.2" } }, 8000);
    if (!res.ok) return {};
    found = await res.json();
  } catch {
    return {};
  }
  if (!found.syncedLyrics) return {};

  const lang = (host.language() || "en").toLowerCase();
  const lrc = found.syncedLyrics;
  if (lang.startsWith("zh") && isMostlyCJK(lrc)) return { lrc };

  const cached = cachedTranslation(id, lang);
  if (cached) return { lrc, translation: cached };

  // A translation is a bonus: anything that goes wrong leaves the original
  // lyrics alone, and never breaks the player.
  try {
    const libraryTranslation = lang.startsWith("zh") ? await lrclibChinese(t) : "";
    if (libraryTranslation) {
      rememberTranslation(id, lang, libraryTranslation);
      return { lrc, translation: libraryTranslation };
    }
    const translated = await aiTranslation(id, lang, lrc);
    if (translated) return { lrc, translation: translated };
  } catch {}
  return { lrc };
}

async function timedFetch(url, options, ms) {
  return Promise.race([
    fetch(url, options),
    sleep(ms).then(() => {
      throw new Error("lyrics request timed out");
    }),
  ]);
}

function isCJK(ch) {
  const code = ch.codePointAt(0);
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

function isMostlyCJK(text) {
  let total = 0;
  for (const ch of text) {
    if (/\s/.test(ch) || /[\[\]0-9:.\-]/.test(ch)) continue;
    total++;
  }
  if (total === 0) return false;
  let cjk = 0;
  for (const ch of text) {
    if (isCJK(ch)) cjk++;
  }
  return cjk / total >= 0.3;
}

const lrcLine = /^(\[[^\]]+\])+(.*)$/;

function lrcEntries(lrc) {
  return lrc
    .split(/\r?\n/)
    .map((line, i) => {
      const m = line.match(lrcLine);
      return m ? { i, prefix: line.slice(0, line.length - m[2].length), text: m[2] } : { i, prefix: "", text: "" };
    })
    .filter((e) => e.text.trim() !== "");
}

function rebuildLRC(lrc, translated) {
  const lines = lrc.split(/\r?\n/);
  for (const [i, text] of translated) {
    const m = lines[i]?.match(lrcLine);
    if (m) lines[i] = lines[i].slice(0, lines[i].length - m[2].length) + text;
  }
  return lines.join("\n");
}

function cacheKey(id, lang, model) {
  return `lyrics:${id}:${lang}:${model || "default"}`;
}

function cachedTranslation(id, lang) {
  const model = (host.setting("aiModel") || "").trim();
  let value = host.storage.get(cacheKey(id, lang, model));
  if (!value && model) {
    // Lyrics found in LRCLIB are cached before a model is chosen; reuse them.
    value = host.storage.get(cacheKey(id, lang, ""));
  }
  return typeof value === "string" && value.includes("[") ? value : "";
}

function rememberTranslation(id, lang, lrc) {
  const model = (host.setting("aiModel") || "").trim();
  try {
    host.storage.set(cacheKey(id, lang, model), lrc);
  } catch {}
}

async function lrclibChinese(t) {
  const q = `${t.name} ${t.artists[0]?.name || ""}`.trim();
  const res = await timedFetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
    headers: { "user-agent": "mygo-music-spotify/0.4.2" },
  }, 8000);
  if (!res.ok) return "";
  const found = await res.json();
  for (const item of Array.isArray(found) ? found.slice(0, 10) : []) {
    if (item?.syncedLyrics && isMostlyCJK(item.syncedLyrics)) return item.syncedLyrics;
  }
  return "";
}

const modelCatalogURL = "https://models.dev/api.json";
const modelCatalogKey = "ai-model-catalog:v1";
const modelCatalogVersion = 2;
const modelCatalogTTL = 24 * 60 * 60 * 1000;
const modelProviderPrefix = /^(openai|anthropic|google|deepseek|mistral|meta-llama|x-ai|qwen|openrouter|models)\//i;
let modelCatalog;
let modelCatalogRequest;

function aiBaseURL() {
  return ((host.setting("aiBaseUrl") || "").trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
}

export async function settingOptions({ key }) {
  if (key !== "aiModel") return [];
  const base = aiBaseURL();
  const apiKey = host.setting("aiApiKey") || "";
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const models = parseModelList(await modelJSON(`${base}/models`, headers, 10000, "AI model list"));
  if (!models.length) return [];

  const catalog = await loadModelCatalog();
  const hostname = modelHostname(base);
  return models.map(({ id, owner, name }) => {
    const model = catalog && matchCatalogModel(catalog, id, owner, hostname);
    return {
      value: id,
      label: model?.name || name || id,
      detail: catalogModelDetail(model) || owner,
    };
  });
}

async function modelJSON(url, headers, timeout, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let response;
    try {
      response = await fetch(url, { headers, signal: controller.signal });
    } catch {
      throw new Error(`Could not reach the ${label}. Check the server address and connection.`);
    }
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? " Check the AI API key." : "";
      throw new Error(`${label} returned HTTP ${response.status}.${hint}`);
    }
    try {
      return await response.json();
    } catch {
      throw new Error(`${label} did not return valid JSON.`);
    }
  } catch (err) {
    if (controller.signal.aborted) throw new Error(`${label} timed out.`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function parseModelList(data) {
  const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : data?.models;
  if (!Array.isArray(rows)) throw new Error("The AI model list did not contain an array of models.");
  const models = new Map();
  for (const row of rows) {
    const id = typeof row === "string" ? row : row?.id;
    if (typeof id !== "string" || !id.trim()) continue;
    const previous = models.get(id);
    models.set(id, {
      id,
      owner: previous?.owner || (typeof row.owned_by === "string" ? row.owned_by : ""),
      name: previous?.name || (typeof row.name === "string" ? row.name : ""),
    });
  }
  if (rows.length && !models.size) throw new Error("The AI model list contained no model IDs.");
  return [...models.values()].sort((a, b) => a.id.localeCompare(b.id, "en") || (a.id < b.id ? -1 : 1));
}

function loadModelCatalog() {
  if (modelCatalog?.expires > Date.now()) return modelCatalog.index;
  modelCatalogRequest ||= refreshModelCatalog().finally(() => { modelCatalogRequest = null; });
  return modelCatalogRequest;
}

async function refreshModelCatalog() {
  try {
    const saved = host.storage.get(modelCatalogKey);
    if (saved?.version === modelCatalogVersion && saved.expires > Date.now() && Array.isArray(saved.providers)) {
      modelCatalog = { expires: saved.expires, index: indexModelCatalog(saved.providers) };
      return modelCatalog.index;
    }
  } catch {}
  try {
    const data = await modelJSON(modelCatalogURL, {}, 7000, "models.dev catalog");
    const providers = compactModelCatalog(data);
    if (!providers.length) return null;
    const expires = Date.now() + modelCatalogTTL;
    modelCatalog = { expires, index: indexModelCatalog(providers) };
    try {
      host.storage.set(modelCatalogKey, { version: modelCatalogVersion, expires, providers });
    } catch {}
    return modelCatalog.index;
  } catch {
    // Retry on a later refresh. The endpoint's own IDs are already available.
    return null;
  }
}

function compactModelCatalog(data) {
  const providers = [];
  for (const [key, provider] of Object.entries(data || {})) {
    if (!provider?.models) continue;
    const id = provider.id || key;
    const models = [];
    for (const [modelKey, model] of Object.entries(provider.models)) {
      if (!model || typeof model !== "object") continue;
      const price = Number.isFinite(model.cost?.input) && Number.isFinite(model.cost?.output)
        ? `$${model.cost.input}/$${model.cost.output} per 1M (${provider.name || id})`
        : undefined;
      models.push({
        id: model.id || modelKey,
        name: model.name,
        context: model.limit?.context,
        output: model.limit?.output,
        price,
      });
    }
    providers.push({ id, hostname: modelHostname(provider.api), models });
  }
  return providers;
}

function modelHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function stripModelProvider(id) {
  let prefix;
  while ((prefix = id.match(modelProviderPrefix))) id = id.slice(prefix[0].length);
  return id;
}

function normalizeModelID(id) {
  return stripModelProvider(id).toLowerCase().replace(/[._ -]+/g, "-")
    .replace(/(?::(?:free|paid|latest)|@(?:latest|\d{8}|\d{4}-\d{2}-\d{2}))$/, "")
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest)$/, "");
}

function indexModelCatalog(providers) {
  const exact = new Map();
  const stripped = new Map();
  const normalized = new Map();
  function add(index, key, model) {
    if (!key) return;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(model);
  }
  for (const { id: provider, hostname, models } of providers) {
    for (const model of models) {
      const entry = { ...model, provider, hostname };
      add(exact, entry.id, entry);
      add(stripped, stripModelProvider(entry.id), entry);
      add(normalized, normalizeModelID(entry.id), entry);
    }
  }
  return { exact, stripped, normalized };
}

function matchCatalogModel(index, id, owner, hostname) {
  const matches = index.exact.get(id) || index.stripped.get(stripModelProvider(id)) ||
    index.normalized.get(normalizeModelID(id));
  if (!matches) return undefined;
  const prefix = id.match(modelProviderPrefix)?.[1].toLowerCase();
  function score(model) {
    let score = 0;
    if (hostname && hostname === model.hostname) score += 8;
    if (hostname.split(".").includes(model.provider)) score += 4;
    if (owner.toLowerCase() === model.provider) score += 2;
    if (prefix === model.provider) score++;
    return score;
  }
  const best = new Map();
  let bestScore = -1;
  for (const model of matches) {
    const rank = score(model);
    if (rank < bestScore) continue;
    if (rank > bestScore) {
      best.clear();
      bestScore = rank;
    }
    if (!best.has(model.provider)) best.set(model.provider, []);
    best.get(model.provider).push(model);
  }

  // Each provider gets one vote per field, even if normalization matched several of its IDs.
  const candidates = [...best.values()];
  const common = (field) => modelConsensus(candidates.map((models) => modelConsensus(models.map((model) => model[field]))));
  const [firstProvider] = candidates;
  const price = firstProvider[0].price;
  return {
    name: common("name"),
    context: common("context"),
    output: common("output"),
    price: candidates.length === 1 && firstProvider.every((model) => model.price === price) ? price : undefined,
  };
}

function modelConsensus(values) {
  const votes = new Map();
  for (const value of values) {
    if (!value) continue;
    const count = (votes.get(value) || 0) + 1;
    if (count > values.length / 2) return value;
    votes.set(value, count);
  }
  return undefined;
}

function catalogModelDetail(model) {
  if (!model) return "";
  const parts = [];
  for (const [count, suffix] of [[model.context, "ctx"], [model.output, "out"]]) {
    if (count > 0) {
      const size = count >= 1000 ? `${Math.round(count / 100) / 10}K` : String(count);
      parts.push(`${size} ${suffix}`);
    }
  }
  if (model.price) parts.push(model.price);
  return parts.join(" · ");
}

const aiBudgetMs = 20000;
const aiBatchMs = 25000;
const aiBatchLines = 100;

async function aiTranslation(id, lang, lrc) {
  if (host.setting("aiTranslate") !== "true") return "";
  const base = aiBaseURL();
  const key = host.setting("aiApiKey") || "";
  const model = (host.setting("aiModel") || "").trim();
  if (!key || !model) return "";

  const entries = lrcEntries(lrc);
  if (!entries.length) return "";
  const translated = new Map();
  const deadline = Date.now() + aiBudgetMs;
  for (let start = 0; start < entries.length; start += aiBatchLines) {
    const left = deadline - Date.now();
    if (left <= 1000) break;
    const batch = entries.slice(start, start + aiBatchLines);
    const timeout = Math.min(aiBatchMs, left);
    const part = await translateBatch(base, key, model, lang, batch, timeout);
    for (const item of part) translated.set(item.i - 1, item.text);
  }
  if (!translated.size) return "";
  const out = rebuildLRC(lrc, translated);
  rememberTranslation(id, lang, out);
  return out;
}

async function translateBatch(base, key, model, lang, batch, timeout) {
  const numbered = batch.map((e) => `${e.i + 1}. ${e.text}`).join("\n");
  const target = lang.startsWith("zh") ? "Simplified Chinese" : lang;
  const prompt =
    `Translate these song lyric lines into ${target}. Keep the meaning, tone and line order. ` +
    `Return only JSON: {"lines":[{"i":<line number>,"text":"<translation>"}]}. ` +
    `Include every line exactly once.\n\n${numbered}`;
  try {
    const res = await Promise.race([
      fetch(`${base}/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          input: prompt,
        }),
      }),
      sleep(timeout).then(() => {
        throw new Error("AI lyric translation timed out");
      }),
    ]);
    if (!res.ok) return [];
    const data = await res.json();
    const text = responseText(data);
    const parsed = parseLinesJSON(text);
    return parsed.filter((item) => Number.isInteger(item.i) && typeof item.text === "string" && batch.some((e) => e.i + 1 === item.i));
  } catch {
    return [];
  }
}

function responseText(data) {
  if (typeof data?.output_text === "string") return data.output_text;
  const chunks = [];
  for (const item of data?.output || []) {
    for (const c of item?.content || []) {
      if (typeof c?.text === "string") chunks.push(c.text);
    }
  }
  return chunks.join("\n");
}

function parseLinesJSON(text) {
  const raw = String(text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data?.lines) ? data.lines : [];
  } catch {
    const at = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (at < 0 || end <= at) return [];
    try {
      const data = JSON.parse(raw.slice(at, end + 1));
      return Array.isArray(data?.lines) ? data.lines : [];
    } catch {
      return [];
    }
  }
}

// Playback and downloads both read the Go helper's local audio stream. The
// helper exposes MP3 or FLAC, never Ogg: high uses MP3 320, lossless prefers
// Spotify's original FLAC and falls back to MP3.
const helperPort = 43111;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let helperProcess = null;
let helperStarting = null;

function helperURL(path) {
  return `http://127.0.0.1:${helperPort}${path}`;
}

async function helperHealth(timeout = 900, path = "/health", options) {
  try {
    const res = await Promise.race([
      fetch(helperURL(path), options),
      sleep(timeout).then(() => {
        throw new Error("audio helper did not answer");
      }),
    ]);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function restartAudio() {
  const status = await helperHealth(900, "/auth/start", { method: "POST" });
  if (!status) throw fail("unavailable", "Spotify audio helper did not answer the reconnect request");
  return status;
}

function helperCandidates() {
  const platform = host.platform;
  const arch = host.arch;
  const ext = platform === "windows" ? ".exe" : "";
  const candidates = [
    `bin/helper-${platform}-${arch}${ext}`,
    `bin/helper-${platform}${ext}`,
    `bin/helper${ext}`,
  ];
  if (platform === "windows" && arch === "arm64") {
    // Windows on ARM can run x64 binaries, so an x64 helper is a usable
    // fallback when a release only ships it.
    candidates.push("bin/helper-windows-amd64.exe");
  }
  return candidates;
}

function promptAudioAuth(auth) {
  host.signInPrompt({
    qr: auth.url || undefined,
    text: auth.code ? `Approve Spotify audio in your browser with code ${auth.code}` : "Approve Spotify audio in your browser",
  });
  if (auth.url) host.openURL(auth.url);
}

function startHelper() {
  if (helperStarting) return helperStarting;
  helperStarting = (async () => {
    let status = await helperHealth();
    if (status) return status;

    const failures = [];
    for (const path of helperCandidates()) {
      let p = null;
      let ended = false;
      let exitCode = null;
      try {
        p = host.spawn(path, [
          "--port", String(helperPort),
          "--data-dir", `${host.dataDir}${host.dataDir.includes("\\") ? "\\" : "/"}spotify-audio`,
          "--token-stdin",
        ]);
        helperProcess = p;
        let token = {};
        try {
          const s = session();
          const hasStreaming = String(s?.scope || "").split(/\s+/).includes("streaming");
          if (s && hasStreaming) token = { accessToken: await accessToken(), username: host.storage.get("me") || "" };
        } catch {}
        try {
          p.write(JSON.stringify(token) + "\n");
        } catch {}
        p.wait().then((code) => {
          ended = true;
          exitCode = code;
          if (helperProcess === p) helperProcess = null;
          helperStarting = null;
        });
      } catch (e) {
        failures.push(`${path}: ${e.message || e}`);
        continue;
      }

      for (let i = 0; i < 40; i++) {
        if (ended) break;
        status = await helperHealth(400);
        if (status) return status;
        await sleep(125);
      }
      if (ended) {
        let detail = "";
        try {
          detail = String(p.errorOutput?.() || "").trim();
        } catch {}
        failures.push(`${path}: exited with code ${exitCode ?? "?"}${detail ? `: ${detail}` : ""}`);
        helperProcess = null;
        continue;
      }
      let detail = "";
      try {
        detail = String(p.errorOutput?.() || "").trim();
      } catch {}
      failures.push(`${path}: started but /health did not answer${detail ? `: ${detail}` : ""}`);
      try {
        p.kill();
      } catch {}
      helperProcess = null;
    }
    throw fail(
      "unsupported",
      `Spotify audio helper could not start on ${host.platform}-${host.arch}: ${failures.join("; ") || "no helper candidates"}`,
    );
  })()
    .catch((e) => {
      if (helperProcess) {
        try {
          helperProcess.kill();
        } catch {}
        helperProcess = null;
      }
      throw e;
    })
    .finally(() => {
      helperStarting = null;
    });
  return helperStarting;
}

async function waitForAudio(status) {
  let prompted = false;
  let restarted = false;
  for (let i = 0; i < 96; i++) {
    if (status?.ready) return status;
    const auth = status?.auth || {};
    if (auth.state === "error" || auth.state === "signed_out") {
      if (!restarted) {
        restarted = true;
        status = await restartAudio();
        continue;
      }
      throw fail("unavailable", auth.error || "Spotify audio failed to start");
    }
    if (auth.state === "login_required" && !prompted) {
      prompted = true;
      promptAudioAuth(auth);
    }
    await sleep(250);
    status = await helperHealth(500);
    if (!status) throw fail("unavailable", "Spotify audio helper stopped unexpectedly");
  }
  const auth = status?.auth || {};
  if (auth.state === "login_required") {
    throw fail(
      "signIn",
      auth.code
        ? `Approve Spotify audio in your browser with code ${auth.code}, then play again`
        : "Approve Spotify audio in your browser, then play again",
    );
  }
  throw fail("unavailable", auth.error || "Spotify audio is still starting: try again");
}

// The app's player and download manager read this same MP3/FLAC stream.
export async function stream({ id, quality }) {
  if (!session()) throw fail("signIn");
  await waitForAudio(await startHelper());
  const uri = uriOf(id);
  const query = new URLSearchParams({ uri, quality: musicQuality(quality) });
  const url = helperURL(`/stream?${query}`);
  const probe = await fetch(url, { method: "HEAD" });
  if (!probe.ok) {
    const reason = await probe.text().catch(() => "");
    throw fail(probe.status === 401 ? "signIn" : "unavailable", reason || `Spotify stream: ${probe.status}`);
  }
  return { url, type: (probe.headers.get("x-audio-type") || "mp3").toLowerCase() };
}

// What the app calls a quality, as librespot asks Spotify for it.
function musicQuality(quality) {
  return quality === "standard" || quality === "lossless" ? quality : "high";
}
