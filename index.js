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
  return (host.setting("clientId") || "").trim();
}

const webMode = () => !clientId();
const session = () => host.storage.get("session");
const sessionEnded = "Your Spotify session has ended: sign in again";
let authGeneration = 0;

function endSession() {
  host.storage.remove("session");
  host.storage.remove("me");
}

function checkAuth(generation) {
  if (generation !== authGeneration) throw fail("signIn", sessionEnded);
}

async function tokenRequest(params, id = clientId()) {
  const res = await fetch(`${accounts}/api/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, ...params }).toString(),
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
  if (refreshing) return refreshing;
  const generation = authGeneration;
  const request = tokenRequest({ grant_type: "refresh_token", refresh_token: s.refresh })
    .then((tokens) => {
      checkAuth(generation);
      return keep(tokens, s);
    }, (e) => {
      checkAuth(generation);
      if (e.oauth !== "invalid_grant") throw e;
      endSession();
      throw fail("signIn", sessionEnded);
    })
    .finally(() => {
      if (refreshing === request) refreshing = null;
    });
  refreshing = request;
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
  if (webMode()) await signInWeb();
  else await signInAPI();
  const who = await account();
  // Get the audio pairing page ready without making Spotify sign-in depend on it.
  try {
    let status = await startHelper();
    if (!status.ready && ["error", "signed_out"].includes(status.auth?.state)) status = await restartAudio();
    if (!status.ready && status.auth?.state === "login_required") promptAudioAuth(status.auth);
  } catch {}
  return who;
}

async function signInAPI() {
  const generation = authGeneration;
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
  checkAuth(generation);
  const tokens = await tokenRequest({ grant_type: "authorization_code", code: answer.code, redirect_uri: redirectURI, code_verifier: verifier }, id);
  checkAuth(generation);
  keep(tokens);
}

export async function signOut() {
  authGeneration++;
  refreshing = null;
  endSession();
  endWebSession();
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
  if (key === "clientId" || key === "spDc") await signOut();
}

export async function account() {
  if (webMode()) return webAccount();
  if (!session()) return null;
  const generation = authGeneration;
  let me;
  try {
    me = await call("GET", "/me");
  } catch (e) {
    checkAuth(generation);
    if (e.status !== 403) throw e;
    endSession();
    throw fail(
      "signIn",
      "Spotify won't let this account in: add it under User Management in your app's dashboard, and check the app's owner has Premium",
    );
  }
  checkAuth(generation);
  host.storage.set("me", me.id);
  return { id: me.id, name: me.display_name || me.id, imageUrl: imageOf(me.images), page: "me" };
}

// Web Player auth is independent of the PKCE session. Anonymous tokens stay in memory.
const webOrigin = "https://open.spotify.com";
const webUA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const webSessionKey = "web:sp_dc";
const webMeKey = "web:me";
const webFallback = {
  v: 61,
  s: "GM3TMMJTGYZTQNZVGM4DINJZHA4TGOBYGMZTCMRTGEYDSMJRHE4TEOBUG4YTCMRUGQ4DQOJUGQYTAMRRGA2TCMJSHE3TCMBY",
};
const webKeyURL = "https://gist.githubusercontent.com/raw/22ed9c6ba463899e933427f7de1f0eef/nuances.json";
const webSession = () => host.storage.get(webSessionKey);
let webToken;
let webRefreshing;
let webKeyCache;
let webKeyLoading;

function endWebSession() {
  host.storage.remove(webSessionKey);
  host.storage.remove(webMeKey);
  webToken = undefined;
  webRefreshing = undefined;
}

function extractSpDc(value) {
  const text = String(value || "").trim().replace(/^cookie:\s*/i, "");
  const pair = text.match(/(?:^|;\s*)sp_dc=([^;]+)/i);
  const cookie = (pair ? pair[1] : text).trim();
  return /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+=*$/.test(cookie) ? cookie : "";
}

function base32(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const ch of input.toUpperCase().replace(/=+$/, "")) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) throw new Error("Invalid Base32 digit");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  return bytes;
}

function sha1(input) {
  const bytes = [...input, 0x80];
  while (bytes.length % 64 !== 56) bytes.push(0);
  const bits = input.length * 8;
  for (let i = 7; i >= 0; i--) bytes.push(Math.floor(bits / 256 ** i) & 255);

  const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  const words = new Array(80);
  const rol = (x, n) => (x << n) | (x >>> (32 - n));
  for (let start = 0; start < bytes.length; start += 64) {
    for (let i = 0; i < 16; i++) {
      const at = start + i * 4;
      words[i] = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    }
    for (let i = 16; i < 80; i++) words[i] = rol(words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16], 1);

    let [a, b, c, d, e] = h;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const next = (rol(a, 5) + f + e + k + words[i]) | 0;
      e = d;
      d = c;
      c = rol(b, 30);
      b = a;
      a = next;
    }
    [a, b, c, d, e].forEach((v, i) => (h[i] = (h[i] + v) | 0));
  }
  return h.flatMap((v) => [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
}

// RFC 6238 uses the RFC 4226 truncation of HMAC-SHA1 over an eight-byte counter.
function totp(secret, seconds, digits = 6) {
  const counter = Math.floor(seconds / 30);
  const message = [];
  for (let i = 7; i >= 0; i--) message.push(Math.floor(counter / 256 ** i) & 255);
  let key = base32(secret);
  if (key.length > 64) key = sha1(key);
  while (key.length < 64) key.push(0);
  const inner = sha1([...key.map((byte) => byte ^ 0x36), ...message]);
  const hash = sha1([...key.map((byte) => byte ^ 0x5c), ...inner]);
  const i = hash[19] & 15;
  const code = ((hash[i] & 127) << 24) | (hash[i + 1] << 16) | (hash[i + 2] << 8) | hash[i + 3];
  return String(code % (10 ** digits)).padStart(digits, "0");
}

function webTotpKey() {
  if (webKeyCache?.until > Date.now()) return Promise.resolve(webKeyCache.key);
  if (webKeyLoading) return webKeyLoading;
  webKeyLoading = (async () => {
    let key;
    try {
      const records = await timedJSON(webKeyURL, {}, 1800);
      for (const entry of Array.isArray(records) ? records : []) {
        if (!Number.isSafeInteger(entry?.v) || entry.v < webFallback.v || (key && entry.v <= key.v)) continue;
        if (typeof entry.s === "string" && /^[A-Z2-7]{16,256}={0,6}$/i.test(entry.s)) key = entry;
      }
    } catch {}
    webKeyCache = { key: key || webFallback, until: Date.now() + (key ? 3600000 : 300000) };
    return webKeyCache.key;
  })().finally(() => (webKeyLoading = undefined));
  return webKeyLoading;
}

async function webServerTime() {
  try {
    const data = await timedJSON(`${webOrigin}/api/server-time`, { headers: { "user-agent": webUA } }, 1800);
    const seconds = Number(data.serverTime);
    if (Number.isFinite(seconds) && seconds > 0) return seconds - Date.now() / 1000;
  } catch {}
  return 0;
}

async function requestWebToken(cookie) {
  const [key, clockOffset] = await Promise.all([webTotpKey(), webServerTime()]);
  const headers = { "user-agent": webUA, accept: "application/json" };
  if (cookie) headers.cookie = `sp_dc=${cookie}`;
  let data;
  for (const candidate of key.s === webFallback.s && key.v === webFallback.v ? [key] : [key, webFallback]) {
    const now = Date.now() / 1000;
    const query = new URLSearchParams({
      reason: "transport",
      productType: "web-player",
      totp: totp(candidate.s, now),
      totpServer: totp(candidate.s, now + clockOffset),
      totpVer: String(candidate.v),
    });
    try {
      data = await timedJSON(`${webOrigin}/api/token?${query}`, { headers }, 6000);
      if (data?.accessToken || (cookie && data?.isAnonymous === true)) break;
    } catch {}
  }
  if (cookie && data?.isAnonymous === true) throw fail("signIn", sessionEnded);
  if (!data?.accessToken) {
    throw fail("unavailable", "Spotify Web Player could not get a token. You can enter a Client ID in plugin settings to use the official Spotify Web API.");
  }
  return { cookie, access: data.accessToken, expiresAt: Number(data.accessTokenExpirationTimestampMs) || Date.now() + 60000 };
}

async function signInWeb() {
  const generation = authGeneration;
  const manual = (host.setting("spDc") || "").trim();
  let cookie = extractSpDc(manual);
  if (manual && !cookie) throw fail("signIn", "Paste the sp_dc value or the sp_dc cookie in plugin settings");
  if (!manual) {
    let result;
    try {
      result = await host.webSignIn({
        url: `${accounts}/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F`,
        cookiesOf: webOrigin,
        until: ["sp_dc"],
        userAgent: webUA,
      });
    } catch {
      throw fail("signIn", "Spotify Web Player sign-in did not finish. You can paste the sp_dc cookie in plugin settings.");
    }
    cookie = extractSpDc(result?.cookie);
    if (!cookie) throw fail("signIn", "Spotify Web Player did not return an sp_dc cookie");
  }
  checkAuth(generation);
  try {
    const token = await requestWebToken(cookie);
    checkAuth(generation);
    endWebSession();
    host.storage.set(webSessionKey, cookie);
    webToken = token;
  } catch (e) {
    checkAuth(generation);
    if (e.code === "signIn") endWebSession();
    throw e;
  }
}

function webAccessToken(stale) {
  const cookie = webSession() || "";
  if (webToken?.cookie === cookie && webToken.access !== stale && webToken.expiresAt > Date.now() + 15000) {
    return Promise.resolve(webToken.access);
  }
  if (webRefreshing?.cookie === cookie) return webRefreshing.request;
  const generation = authGeneration;
  const request = requestWebToken(cookie).then((token) => {
    checkAuth(generation);
    if (cookie !== (webSession() || "")) throw fail("signIn", sessionEnded);
    webToken = token;
    return token.access;
  }, (e) => {
    checkAuth(generation);
    if (cookie && e.code === "signIn" && cookie === webSession()) endWebSession();
    throw e;
  }).finally(() => {
    if (webRefreshing?.request === request) webRefreshing = undefined;
  });
  webRefreshing = { cookie, request };
  return request;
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
  const generation = authGeneration;
  const url = new URL(path.startsWith("https://") ? path : api + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { authorization: `Bearer ${await accessToken(attempt > 0)}` };
    if (body) headers["content-type"] = "application/json";
    res = await fetch(url.href, { method, headers, body: body ? JSON.stringify(body) : undefined });
    checkAuth(generation);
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

const htmlEntities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function cleanDescription(text) {
  if (typeof text !== "string" || !text) return undefined;
  const cleaned = text
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, code) => {
      const key = code.toLowerCase();
      if (Object.hasOwn(htmlEntities, key)) return htmlEntities[key];
      const num = key.startsWith("#x") ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(num) && num > 0 && num <= 0x10ffff ? String.fromCodePoint(num) : m;
    })
    .replace(/[ \t\u00a0]+/g, " ")
    .trim();
  return cleaned || undefined;
}

function playlistOf(p) {
  if (!p) return null;
  const mine = (p.owner?.id && p.owner.id === host.storage.get("me")) || p.collaborative;
  return {
    id: p.id,
    name: p.name,
    imageUrl: imageOf(p.images),
    description: cleanDescription(p.description),
    owner: p.owner?.display_name || p.owner?.id,
    trackCount: (p.items || p.tracks)?.total,
    mine: mine || undefined,
  };
}

const showOf = (s) =>
  s ? { id: s.id, name: s.name, imageUrl: imageOf(s.images), description: s.description, episodeCount: s.total_episodes } : null;

const unique = (tracks) => [...new Map(tracks.map((t) => [t.id, t])).values()];

// Persisted query IDs from Spotify's public Web Player, verified against its
// anonymous catalog where the operation is available without an account.
const webHashes = {
  profileAttributes: "08ffb4730af3746e04a8301396f20875dbbce10c75243803091a9274eacc8ac0",
  home: "b15801631eddd11480e2ffff75f2e7e68678c3f2fa4e9893829ee6b7dff1ff0b",
  homeSection: "b15801631eddd11480e2ffff75f2e7e68678c3f2fa4e9893829ee6b7dff1ff0b",
  browseAll: "dbd8b55e09a58afc52eab438bc228ba28fd72ac2f2148c6c26354980e4579001",
  browsePage: "6725ed9af4252225fb94a93debf333e019889f1e2ee732642a3285d0f342ed2d",
  browseSection: "eec3907047e0e3b0810507547000fde97b499bb9cb8ea48ae96ea91a8a9dc220",
  searchTracks: "b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751",
  searchAlbums: "202cb3305e31e5a0767ba7925f28bd728cf8f8b0217e6da43909056071cd70e9",
  searchArtists: "7bf95d754fdbe32c8b161fbbe54d1ae50974900df4dce4c8f1afcbcad153224d",
  searchPlaylists: "d520014e748f9ea44f7707d8df1819867ac1205e8b7f3e28f22fe5fc858921b1",
  getAlbum: "0b6ce3511e1b02e4a40fa95440f992acbe85080eb308af9194322d708fc1914f",
  queryAlbumTracks: "0b6ce3511e1b02e4a40fa95440f992acbe85080eb308af9194322d708fc1914f",
  queryArtistOverview: "eafb1620d783ece118e72fbfede2b0064483e029d3c1aafafa1c2de0e25a89e7",
  fetchPlaylist: "9d10e82a075b6d371a5a8161fc8b1b802ca55971d52bb79d127a0251a432c57e",
  fetchPlaylistContents: "9d10e82a075b6d371a5a8161fc8b1b802ca55971d52bb79d127a0251a432c57e",
  libraryV3: "83c39c86ce0bd2f045ba068154ef1bf7a75483951fa1c7f1bf28a77b9540f38c",
  fetchLibraryTracks: "087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240",
  isCurated: "e4ed1f91a2cc5415befedb85acf8671dc1a4bf3ca1a5b945a6386101a22e28a6",
  addToLibrary: "896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148",
  removeFromLibrary: "896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148",
  getTrack: "e7b1bf4e95cb3d733d48b442f93006e9712fd504e8b88d7a82e6e3bac9306a6b",
};
const pathfinder = "https://api-partner.spotify.com/pathfinder/v2/query";
const spclient = "https://spclient.wg.spotify.com";
const partialWebOps = new Set(["home", "homeSection", "browseAll", "browsePage", "browseSection"]);
const spotifyMusicPage = "0JQ5DAqbMKFSi39LMRT0Cy";
const spotifyChartsPage = "0JQ5DAudkNjCgYMM0TZXDw";
const spotifyNewReleasesPage = "0JQ5DAqbMKFGaKcChsSgUO";
const spotifyMadeForYouPage = "0JQ5DAt0tbjZptfcdMSKl3";
const isZh = () => (host.language?.() || "").toLowerCase().startsWith("zh");
const zhStrings = {
  Home: "发现音乐",
  "Recently Played": "最近播放",
  "Your recent Spotify listening history": "你的 Spotify 近期收听记录",
  "Trending Songs": "热门单曲",
  "Popular on Spotify right now": "Spotify 正在热播",
  "Editor's Picks": "编辑精选歌单",
  "Featured Charts": "精选榜单",
  "Popular Radio": "热门电台歌单",
  "Explore & My Music": "快捷探索",
  "Your Top Tracks": "最常收听",
  "Your most played songs": "近期与长期单曲排行",
  "Your Top Artists": "常听艺人",
  "Artists you listen to most": "你最常听的艺人",
  "New Releases": "新歌速递",
  "Fresh albums and weekly picks": "最新专辑与每周精选歌单",
  Charts: "排行榜",
  "Global & regional Top 50": "全球与地区热门榜单",
  "Browse Playlists": "分类歌单",
  "Moods, genres & curated playlists": "按曲风与场景发现歌单",
  "Made For You": "为你推荐",
  "Personalized mixes and playlists": "专属每日推荐与混合歌单",
  "Saved Albums": "收藏的专辑",
  "Popular Albums": "热门专辑",
  "Popular Artists": "热门艺人",
  "Music & Moods": "热门曲风与场景",
  "More Categories": "更多分类",
  "Recent Favorites": "近期最常收听",
  "Long-Term Favorites": "长期最常收听",
  "My Playlists": "我的歌单",
  "My Profile": "我的主页",
  "Nothing available in this category right now": "该分类下暂无可浏览内容",
  "Nothing available in this list right now": "该列表暂无内容",
  "No recent tracks yet": "暂无最近播放记录",
  "Personal listening stats require a Spotify Client ID in plugin settings.": "在插件设置中填写 Spotify Client ID 并登录后可查看个人听歌排行。",
  "Playlists from our Editors": "编辑精选歌单",
  "Popular radio": "热门电台歌单",
  "Popular artists": "热门艺人",
  "Popular albums and singles": "热门专辑与单曲",
  "Trending songs": "热门单曲",
  "Hand-picked new releases": "精选新专",
  "New music you need to hear this week": "本周新歌歌单",
  "Weekly Song Charts": "每周单曲榜",
  "Daily Song Charts": "每日单曲榜",
  "Now available": "最新上线",
  "Popular EQUAL playlists": "EQUAL 精选歌单",
  "Stories from our Editors": "编辑故事歌单",
};
const t = (text) => (isZh() && Object.hasOwn(zhStrings, text) ? zhStrings[text] : text);

function requireWebSession() {
  if (!webSession()) throw fail("signIn");
}

async function webRequest(url, options = {}) {
  const generation = authGeneration;
  const cookie = webSession();
  let access;
  let res;
  for (let i = 0; i < 2; i++) {
    access = await webAccessToken(access);
    checkAuth(generation);
    if (cookie !== webSession()) throw fail("signIn", sessionEnded);
    const request = {
      ...options,
      headers: { ...options.headers, authorization: `Bearer ${access}`, "app-platform": "WebPlayer", "user-agent": webUA },
    };
    res = await fetch(url, request);
    checkAuth(generation);
    if (cookie !== webSession()) throw fail("signIn", sessionEnded);
    if (res.status !== 401) return res;
  }
  throw fail("unavailable",
    "Spotify Web Player rejected its token. You can enter a Client ID in plugin settings to use the official Spotify Web API.");
}

async function gql(operationName, sha256Hash, variables) {
  const res = await webRequest(pathfinder, {
    method: "POST",
    headers: { "content-type": "application/json", origin: webOrigin },
    body: JSON.stringify({ operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash } } }),
  });
  const result = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Spotify ${operationName}: ${result?.errors?.[0]?.message || res.status}`);
  // Home and Browse pages can include working sections even when another resolver reports an error.
  if (!result?.data || (!partialWebOps.has(operationName) && result.errors?.length)) {
    throw new Error(`Spotify ${operationName}: ${result?.errors?.[0]?.message || "no data"}`);
  }
  return result.data;
}

const webQuery = (operation, variables = {}) => gql(operation, webHashes[operation], variables);
const itemsOf = (page) => Array.isArray(page?.items) ? page.items : [];
const webText = (value) => typeof value === "string" && value ? value : undefined;
const webId = (entry, type) => {
  const match = webText(entry?.uri)?.match(/^spotify:(?:user:[^:]+:)?(track|album|artist|playlist|episode):([a-z0-9]+)$/i);
  return match?.[1] === type ? match[2] : "";
};
const unwrapWeb = (entry) => entry?.data ?? entry;
const webPlaylistItem = (item) => unwrapWeb(item?.itemV2);
const webArtistNames = (page) => itemsOf(page).map((item) => {
  const artist = unwrapWeb(item);
  const name = webText(artist?.profile?.name) || webText(artist?.name);
  return name ? { id: webId(artist, "artist"), name } : null;
}).filter(Boolean);

function webArtistOf(a) {
  const id = webId(a, "artist");
  const name = webText(a?.profile?.name);
  if (!id || !name) return null;
  return { id, name, imageUrl: webText(imageOf(a.visuals?.avatarImage?.sources)) };
}

function webAlbumOf(a) {
  const id = webId(a, "album");
  const name = webText(a?.name);
  if (!id || !name) return null;
  const { isoString, year, month, day } = a.date || {};
  const released = webText(isoString)?.slice(0, 10) ||
    [year, month, day].filter(Number.isInteger).map((part) => String(part).padStart(2, "0")).join("-");
  return { id, name, imageUrl: webText(imageOf(a.coverArt?.sources)), artists: webArtistNames(a.artists), released: released || undefined };
}

function webTrackOf(t, album) {
  const id = webId(t, "track");
  const name = webText(t?.name);
  if (!id || !name) return null;
  const artists = t.artists ? webArtistNames(t.artists) : [...webArtistNames(t.firstArtist), ...webArtistNames(t.otherArtists)];
  const duration = t.duration?.totalMilliseconds ?? t.trackDuration?.totalMilliseconds;
  return {
    id,
    name,
    artists,
    album: album || webAlbumOf(t.albumOfTrack) || { id: "", name: "" },
    duration: Number.isSafeInteger(duration) ? duration : undefined,
    url: `${webOrigin}/track/${id}`,
    unavailable: t.playability?.playable === false || undefined,
  };
}

function webPlaylistOf(p) {
  const id = webId(p, "playlist");
  const name = webText(p?.name);
  if (!id || !name) return null;
  const owner = p.ownerV2?.data;
  const me = host.storage.get(webMeKey);
  const mine = Boolean(me && (owner?.username === me || p.currentUserCapabilities?.canEditItems));
  const trackCount = p.content?.totalCount;
  return {
    id,
    name,
    description: cleanDescription(webText(p.description)),
    owner: webText(owner?.name) || webText(owner?.username),
    imageUrl: webText(imageOf(itemsOf(p.images)[0]?.sources)),
    trackCount: Number.isSafeInteger(trackCount) ? trackCount : undefined,
    mine: mine || undefined,
    saved: p.following && !mine || undefined,
  };
}

async function webAccount() {
  const cookie = webSession();
  if (!cookie) return null;
  const data = await webQuery("profileAttributes");
  const p = data.me?.profile;
  if (!p?.username) throw new Error("Spotify Web Player did not return an account profile");
  if (cookie !== webSession()) throw fail("signIn", sessionEnded);
  host.storage.set(webMeKey, p.username);
  return { id: p.username, name: p.name || p.username, imageUrl: imageOf(p.avatar?.sources), page: "me" };
}

const webUriId = (uri, kind) => {
  const match = webText(uri)?.match(new RegExp(`^spotify:${kind}:([A-Za-z0-9_-]+)$`));
  return match ? match[1] : "";
};

function webBrowseLinkOf(tile) {
  const id = webUriId(tile?.uri, "page");
  if (!id) return null;
  const card = tile?.content?.data?.data?.cardRepresentation || tile?.content?.data?.cardRepresentation;
  const title = webText(card?.title?.transformedLabel) || webText(card?.title?.translatedBaseText);
  if (!title) return null;
  const imageUrl = webText(imageOf(card?.artwork?.sources));
  return { title, ...(imageUrl ? { imageUrl } : {}), page: `browse:page:${id}` };
}

function appendWebSectionItems(out, tiles) {
  for (const tile of tiles) {
    const item = tile?.content?.data;
    try {
      const track = webTrackOf(item);
      const artist = webArtistOf(item);
      const album = webAlbumOf(item);
      const playlist = webPlaylistOf(item);
      const link = webBrowseLinkOf(tile);
      if (track) out.tracks.push(track);
      if (artist) out.artists.push(artist);
      if (album) out.albums.push(album);
      if (playlist) out.playlists.push(playlist);
      if (link) {
        if (!out.links) out.links = [];
        out.links.push(link);
      }
    } catch {}
  }
}

function sectionHasItems(s) {
  return Boolean(s.tracks?.length || s.artists?.length || s.albums?.length || s.playlists?.length || s.links?.length);
}

function webHomeSection(section, { morePrefix } = {}) {
  const data = section?.data;
  const rawTitle = webText(data?.title?.transformedLabel) || webText(data?.title?.translatedBaseText);
  const title = rawTitle ? t(rawTitle) : undefined;
  const out = { title, tracks: [], artists: [], albums: [], playlists: [] };
  const tiles = itemsOf(section?.sectionItems);
  appendWebSectionItems(out, tiles);
  if (!sectionHasItems(out)) return null;
  const total = section?.sectionItems?.totalCount;
  const sectionId = morePrefix && webUriId(section?.uri, "section");
  if (sectionId && Number.isInteger(total) && total > tiles.length) {
    out.morePage = `${morePrefix}${sectionId}`;
  }
  return out;
}

async function webHomeRaw() {
  const data = await webQuery("home", {
    timeZone: "UTC", sp_t: "", facet: "", sectionItemsLimit: 10,
    homeEndUserIntegration: "INTEGRATION_WEB_PLAYER", includeHomeChapterVideoCards: false, includeEpisodeContentRatingsV2: false,
  });
  const home = data.home;
  if (!home) throw new Error("Spotify Web Player did not return a home page");
  const sections = itemsOf(home.sectionContainer?.sections)
    .map((sec) => webHomeSection(sec, { morePrefix: "home:section:" }))
    .filter(Boolean);
  return { title: webText(home.greeting?.transformedLabel) || t("Home"), sections };
}

function sectionKey(sec) {
  const title = (sec.title || "").trim().toLowerCase();
  const firstPl = sec.playlists?.[0]?.id || "";
  return title || firstPl;
}

function capShelf(sec, maxItems = 10) {
  const out = { ...sec };
  if (out.playlists?.length > maxItems) out.playlists = out.playlists.slice(0, maxItems);
  if (out.albums?.length > maxItems) out.albums = out.albums.slice(0, maxItems);
  if (out.artists?.length > maxItems) out.artists = out.artists.slice(0, maxItems);
  return out;
}

function firstCover(...lists) {
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const url = item?.imageUrl || item?.album?.imageUrl;
      if (url) return url;
    }
  }
  return undefined;
}

const isNonMusicCategory = (title) =>
  /podcast|audiobook|fiction|mystery|thriller|biography|memoir|self-help|true crime|comedy|business|educational|history|news|science|society|sports|stories|health & fitness|religion|arts & entertainment|documentary/i.test(title);

const musicCategoryOrder = [
  /^pop$/i, /^charts$/i, /^new releases$/i, /^made for you$/i, /^mood$/i, /^chill$/i, /^focus$/i,
  /^rock$/i, /^hip-hop$/i, /^indie$/i, /^r&b$/i, /^k-pop$/i, /^j-pop$/i, /^anime$/i,
  /^mandopop$/i, /^cantopop$/i, /^dance|electronic/i, /^jazz$/i, /^classical$/i,
  /^workout$/i, /^sleep$/i, /^party$/i, /^acoustic$/i, /^metal$/i, /^soul$/i,
  /^country$/i, /^latin$/i, /^folk/i, /^gaming$/i, /^trending$/i, /^love$/i, /^decades$/i,
];

function sortMusicCategories(links) {
  const music = [];
  const other = [];
  for (const link of links) {
    if (isNonMusicCategory(link.title)) other.push(link);
    else music.push(link);
  }
  const rank = (title) => {
    const idx = musicCategoryOrder.findIndex((re) => re.test(title));
    return idx === -1 ? musicCategoryOrder.length : idx;
  };
  music.sort((a, b) => rank(a.title) - rank(b.title));
  return { music, other };
}

async function webHome() {
  const [homeRes, musicRes] = await Promise.allSettled([
    webHomeRaw(),
    webBrowsePage(spotifyMusicPage),
  ]);
  if (homeRes.status === "rejected") throw homeRes.reason;
  const raw = homeRes.value;
  if (!raw.sections.length && musicRes.status !== "fulfilled") return raw;

  const musicSections = musicRes.status === "fulfilled" ? musicRes.value.sections : [];
  const sections = [];
  const seen = new Set();
  const pushUnique = (sec) => {
    const key = sectionKey(sec);
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    sections.push(sec);
  };

  // 1. Hero featureCard (Section 0 tracks only, never dump raw track tables below).
  const trackShelves = raw.sections.filter((s) => s.tracks?.length);
  const cardShelves = raw.sections.filter((s) => !s.tracks?.length);
  if (trackShelves.length) {
    const hero = trackShelves[0];
    pushUnique({
      ...hero,
      pageTitle: hero.title,
      subtitle: hero.subtitle || (hero.playlists?.length ? undefined : t("Popular on Spotify right now")),
    });
  }

  // 2. Playlist shelves first: personalized/home playlists, then editorial picks.
  const homePlaylistShelves = cardShelves.filter((s) => s.playlists?.length);
  const editorialShelves = musicSections.filter((s) => s.playlists?.length);
  const homeRadio = homePlaylistShelves.filter((s) => !/chart|榜单|排行/i.test(s.title || ""));
  const homeCharts = homePlaylistShelves.filter((s) => /chart|榜单|排行/i.test(s.title || ""));

  // Prefer rich multi-card editorial shelves (>= 4 playlists) on Home so there are no lonely 1-card rows.
  const richEditorial = editorialShelves.filter((s) => s.playlists.length >= 4);
  for (const sec of (richEditorial.length ? richEditorial : editorialShelves).slice(0, 2)) pushUnique(capShelf(sec, 10));
  for (const sec of homeCharts) pushUnique({ ...capShelf(sec, 10), morePage: "charts" });
  for (const sec of homeRadio) pushUnique(capShelf(sec, 10));

  // 3. Quick-explore cards (only when real catalog shelves exist).
  const hasPlaylists = sections.some((s) => s.playlists?.length) || editorialShelves.length > 0;
  if (hasPlaylists && (musicSections.length > 0 || homePlaylistShelves.length > 0)) {
    const newRelAlbums = musicSections.find((s) => s.albums?.length)?.albums || [];
    const chartPls = homeCharts[0]?.playlists || editorialShelves.find((s) => /chart|榜单|排行/i.test(s.title || ""))?.playlists || [];
    const edPls = editorialShelves[0]?.playlists || homePlaylistShelves[0]?.playlists || [];
    const quickLinks = [
      { title: t("Browse Playlists"), subtitle: t("Moods, genres & curated playlists"), imageUrl: firstCover(edPls), page: "categories" },
      { title: t("Charts"), subtitle: t("Global & regional Top 50"), imageUrl: firstCover(chartPls, edPls), page: "charts" },
      { title: t("New Releases"), subtitle: t("Fresh albums and weekly picks"), imageUrl: firstCover(newRelAlbums, edPls), page: "new-releases" },
    ];
    if (webSession()) {
      quickLinks.unshift({
        title: t("Made For You"), subtitle: t("Personalized mixes and playlists"),
        imageUrl: firstCover(homeRadio[0]?.playlists, edPls), page: `browse:page:${spotifyMadeForYouPage}`,
      });
    }
    pushUnique({ title: t("Explore & My Music"), links: quickLinks });
  }

  // 4. Albums & artists below playlists (compact card grids).
  for (const sec of cardShelves) {
    if (!sec.playlists?.length) pushUnique(capShelf(sec, 10));
  }
  const newRelSec = musicSections.find((s) => s.albums?.length);
  if (newRelSec) pushUnique({ ...capShelf(newRelSec, 10), morePage: newRelSec.morePage || "new-releases" });

  return { title: raw.title, sections };
}

async function webHomeSectionPage(sectionId, startOffset = 0) {
  let offset = startOffset;
  let title;
  const out = { tracks: [], artists: [], albums: [], playlists: [] };
  let morePage;
  for (let i = 0; i < 3; i++) {
    const data = await webQuery("homeSection", {
      uri: `spotify:section:${sectionId}`, timeZone: "UTC", sp_t: "", sectionItemsOffset: offset, sectionItemsLimit: 50,
      homeEndUserIntegration: "INTEGRATION_WEB_PLAYER", includeHomeChapterVideoCards: false, includeEpisodeContentRatingsV2: false,
    });
    const raw = data.homeSections?.sections?.[0];
    if (!raw) {
      if (i === 0) throw new Error("Spotify did not return this Home section");
      break;
    }
    if (!title) title = webText(raw.data?.title?.transformedLabel) || webText(raw.data?.title?.translatedBaseText);
    const page = raw.sectionItems;
    const tiles = itemsOf(page);
    appendWebSectionItems(out, tiles);
    const next = webNextOffset(page, offset);
    if (next === null) break;
    offset = next;
    if (i === 2) morePage = `home:section:${sectionId}:${offset}`;
  }
  if (!sectionHasItems(out)) throw new Error("Spotify did not return this Home section");
  return { title: title || t("Home"), sections: [{ ...out, ...(morePage ? { morePage } : {}) }] };
}

async function webBrowseAll() {
  const data = await webQuery("browseAll", {
    browseEndUserIntegration: "INTEGRATION_WEB_PLAYER",
    pagePagination: { offset: 0, limit: 10 },
    sectionPagination: { offset: 0, limit: 100 },
  });
  const links = [];
  const seen = new Set();
  for (const sec of itemsOf(data.browseStart?.sections)) {
    for (const tile of itemsOf(sec?.sectionItems)) {
      const link = webBrowseLinkOf(tile);
      if (link && !seen.has(link.page)) {
        seen.add(link.page);
        links.push(link);
      }
    }
  }
  if (!links.length) throw new Error("Spotify did not return browse categories");
  return links;
}

async function webBrowsePage(pageId, { fallbackTitle } = {}) {
  const data = await webQuery("browsePage", {
    browseEndUserIntegration: "INTEGRATION_WEB_PLAYER",
    uri: `spotify:page:${pageId}`,
    pagePagination: { offset: 0, limit: 20 },
    sectionPagination: { offset: 0, limit: 20 },
  });
  const browse = data.browse;
  if (!browse) throw new Error("Spotify did not return this browse page");
  const rawTitle = webText(browse.header?.title?.transformedLabel);
  const title = (rawTitle && t(rawTitle)) || fallbackTitle || t("Browse Playlists");
  const sections = itemsOf(browse.sections)
    .map((sec) => webHomeSection(sec, { morePrefix: "browse:section:" }))
    .filter(Boolean);
  if (!sections.length) {
    sections.push({ empty: t("Nothing available in this category right now") });
  }
  return { title, sections };
}

async function webCategoriesPage() {
  const links = await webBrowseAll();
  const { music, other } = sortMusicCategories(links);
  const sections = [];
  if (music.length) sections.push({ title: t("Music & Moods"), links: music });
  if (other.length) sections.push({ title: t("More Categories"), links: other });
  return { title: t("Browse Playlists"), subtitle: t("Moods, genres & curated playlists"), sections };
}

async function webDiscover() {
  const [musicRes, catsRes] = await Promise.allSettled([
    webBrowsePage(spotifyMusicPage),
    webBrowseAll(),
  ]);
  if (musicRes.status === "rejected" && catsRes.status === "rejected") throw musicRes.reason;
  const sections = [];
  if (musicRes.status === "fulfilled") {
    for (const sec of musicRes.value.sections) {
      if (sec.playlists?.length || sec.albums?.length || sec.tracks?.length || sec.artists?.length) {
        sections.push({ ...sec, links: undefined });
      }
    }
  }
  if (catsRes.status === "fulfilled" && catsRes.value.length) {
    const { music, other } = sortMusicCategories(catsRes.value);
    if (music.length) sections.push({ title: t("Music & Moods"), links: music });
    if (other.length) sections.push({ title: t("More Categories"), links: other });
  }
  return { title: t("Browse Playlists"), sections };
}

async function webBrowseSection(sectionId, startOffset = 0) {
  const limit = 50;
  let offset = startOffset;
  let title;
  const out = { tracks: [], artists: [], albums: [], playlists: [] };
  let morePage;
  for (let i = 0; i < 3; i++) {
    const data = await webQuery("browseSection", {
      browseEndUserIntegration: "INTEGRATION_WEB_PLAYER",
      uri: `spotify:section:${sectionId}`,
      pagination: { offset, limit },
    });
    const sec = data.browseSection;
    if (!sec) {
      if (i === 0) throw new Error("Spotify did not return this browse section");
      break;
    }
    if (!title) title = webText(sec.data?.title?.transformedLabel) || webText(sec.data?.title?.translatedBaseText);
    const page = sec.sectionItems;
    const tiles = itemsOf(page);
    appendWebSectionItems(out, tiles);
    const next = webNextOffset(page, offset);
    if (next === null) break;
    offset = next;
    if (i === 2) morePage = `browse:section:${sectionId}:${offset}`;
  }
  const section = sectionHasItems(out)
    ? { ...out, ...(morePage ? { morePage } : {}) }
    : { empty: t("Nothing available in this list right now") };
  return { title: title || t("Browse Playlists"), sections: [section] };
}

const webSearchKinds = {
  tracks: ["searchTracks", "tracksV2", (item) => webTrackOf(unwrapWeb(item?.item))],
  albums: ["searchAlbums", "albumsV2", (item) => webAlbumOf(unwrapWeb(item))],
  artists: ["searchArtists", "artists", (item) => webArtistOf(unwrapWeb(item))],
  playlists: ["searchPlaylists", "playlists", (item) => webPlaylistOf(unwrapWeb(item))],
};

function webNextOffset(page, offset) {
  const count = itemsOf(page).length;
  if (!count) return null;
  const paging = page.pagingInfo;
  const total = page.totalCount;
  const next = paging?.nextOffset === undefined && Number.isInteger(total) ? offset + count : paging?.nextOffset;
  return Number.isInteger(next) && next > offset && (!Number.isInteger(total) || next < total) ? next : null;
}

async function webSearch({ query, kind, offset = 0 }) {
  if (kind === "shows") return { shows: [], more: false };
  if (!Object.hasOwn(webSearchKinds, kind)) return { more: false };
  const [operation, field, pick] = webSearchKinds[kind];
  const data = await webQuery(operation, {
    searchTerm: query, offset, limit: 10, numberOfTopResults: 5, includeAudiobooks: false,
    includeAuthors: false, includePreReleases: false, includeAlbumPreReleases: false, includeEpisodeContentRatingsV2: false,
  });
  const page = data.searchV2?.[field];
  return { [kind]: itemsOf(page).map(pick).filter(Boolean), more: webNextOffset(page, offset) !== null };
}

async function webAlbum(id) {
  const variables = { uri: `spotify:album:${id}`, locale: "", offset: 0, limit: 50 };
  const first = (await webQuery("getAlbum", variables)).albumUnion;
  const album = webAlbumOf(first);
  if (!album) throw new Error("Spotify album could not be found");
  const tracks = [];
  let page = first.tracksV2;
  for (let offset = 0; ; ) {
    tracks.push(...itemsOf(page).map((item) => webTrackOf(item?.track, album)).filter(Boolean));
    offset = webNextOffset(page, offset);
    if (offset === null) break;
    page = (await webQuery("queryAlbumTracks", { ...variables, offset })).albumUnion?.tracksV2;
  }
  return { album: { ...album, saved: Boolean(webSession() && first.saved) }, tracks };
}

async function webArtist(id) {
  const a = (await webQuery("queryArtistOverview", {
    uri: `spotify:artist:${id}`, locale: "", preReleaseV2: false, includeMusicVideoPreviews: false,
  })).artistUnion;
  const artist = webArtistOf(a);
  if (!artist) throw new Error("Spotify artist could not be found");
  const d = a.discography;
  const releases = [...itemsOf(d?.albums), ...itemsOf(d?.singles)].flatMap((group) => itemsOf(group?.releases));
  const albums = unique([...releases, ...itemsOf(d?.popularReleasesAlbums)].map(webAlbumOf).filter(Boolean));
  const tracks = itemsOf(d?.topTracks).map((item) => webTrackOf(item?.track)).filter(Boolean);
  return { artist: { ...artist, following: Boolean(webSession() && a.saved) }, tracks, albums };
}

async function webPlaylist(id) {
  const variables = { uri: `spotify:playlist:${id}`, offset: 0, limit: 50, includeEpisodeContentRatingsV2: false };
  const first = (await webQuery("fetchPlaylist", { ...variables, enableWatchFeedEntrypoint: false })).playlistV2;
  const playlist = webPlaylistOf(first);
  if (!playlist) throw new Error(first?.message || "Spotify playlist could not be found");
  const tracks = [];
  let page = first.content;
  for (let offset = 0, i = 0; i < 40; i++) {
    tracks.push(...itemsOf(page).map((item) => webTrackOf(webPlaylistItem(item))).filter(Boolean));
    offset = webNextOffset(page, offset);
    if (offset === null || i === 39) break;
    page = (await webQuery("fetchPlaylistContents", { ...variables, offset })).playlistV2?.content;
  }
  return { ...playlist, tracks };
}

async function webLibrary(filter, offset) {
  requireWebSession();
  const data = await webQuery("libraryV3", {
    filters: [filter], order: null, textFilter: null, features: [], limit: 50, offset,
    flatten: true, folderUri: null, includeFoldersWhenFlattening: false,
  });
  const page = data.me?.libraryV3;
  if (!Array.isArray(page?.items)) throw new Error(page?.message || "Spotify did not return the library");
  return page;
}

async function webPlaylists() {
  if (!webSession()) return [];
  const playlists = [];
  for (let offset = 0; offset !== null; ) {
    const page = await webLibrary("Playlists", offset);
    for (const row of itemsOf(page)) {
      const p = webPlaylistOf(unwrapWeb(row?.item));
      if (p) playlists.push({ ...p, saved: !p.mine || undefined });
    }
    offset = webNextOffset(page, offset);
  }
  return playlists;
}

async function webLiked(offset) {
  requireWebSession();
  const data = await webQuery("fetchLibraryTracks", { limit: 50, offset });
  const page = data.me?.library?.tracks;
  if (!Array.isArray(page?.items)) throw new Error("Spotify did not return liked tracks");
  return { tracks: page.items.map((row) => webTrackOf(unwrapWeb(row?.track))).filter(Boolean), more: webNextOffset(page, offset) !== null };
}

async function webIsLiked(ids) {
  const entries = [];
  for (let i = 0; i < ids.length; i += 40) {
    const batch = ids.slice(i, i + 40);
    const data = webSession() ? await webQuery("isCurated", { uris: batch.map(uriOf) }) : null;
    entries.push(...batch.map((id, j) => [id, Boolean(data?.lookup?.[j]?.data?.isCurated)]));
  }
  return Object.fromEntries(entries);
}

async function webSavedAlbums(offset) {
  const page = await webLibrary("Albums", offset);
  const albums = page.items.map((row) => webAlbumOf(unwrapWeb(row?.item))).filter(Boolean).map((a) => ({ ...a, saved: true }));
  return { albums, more: webNextOffset(page, offset) !== null };
}

async function webSetSaved(uri, on) {
  requireWebSession();
  await webQuery(on ? "addToLibrary" : "removeFromLibrary", { libraryItemUris: [uri] });
}

// The current Web Player writes add/remove deltas to its playlist rootlist.
async function webSavePlaylist(id, on) {
  requireWebSession();
  const me = host.storage.get(webMeKey) || (await webAccount()).id;
  const uri = `spotify:playlist:${id}`;
  const op = on
    ? { kind: "ADD", add: { addFirst: true, items: [{ uri, attributes: { timestamp: String(Date.now()) } }] } }
    : { kind: "REM", rem: { itemsAsKey: true, items: [{ uri }] } };
  const res = await webRequest(`${spclient}/playlist/v2/user/${encodeURIComponent(me)}/rootlist/changes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deltas: [{ ops: [op], info: { source: { client: "WEBPLAYER" } } }] }),
  });
  if (!res.ok) throw new Error(`Spotify could not update saved playlists (${res.status})`);
}

function needsClientId() {
  throw fail("unsupported", isZh() ? "此操作需在插件设置中填写 Spotify Client ID" :
    "This operation requires a Spotify Client ID in plugin settings");
}

// Pages.

async function recentTracks() {
  const r = await call("GET", "/me/player/recently-played", { query: { limit: 50 } });
  return unique(r.items.map((i) => trackOf(i.track)).filter(Boolean));
}

// Playlist-first Home for both Web API and Web Player modes:
// Section 0 holds a single compact hero vinyl featureCard; Section 1+ are visual
// playlist, quick-link, album, and artist card grids (never a vertical track wall).
export async function home() {
  if (webMode()) return webHome();
  if (!session()) throw fail("signIn");
  const results = await Promise.allSettled([
    recentTracks(),
    call("GET", "/me/top/tracks", { query: { limit: 20, time_range: "short_term" } }).then((page) =>
      itemsOf(page).map((tr) => trackOf(tr)).filter(Boolean)),
    call("GET", "/me/top/artists", { query: { limit: 20 } }).then((page) =>
      itemsOf(page).map(artistOf).filter(Boolean)),
    call("GET", "/me/albums", { query: { limit: 20 } }).then((page) =>
      itemsOf(page).map((i) => albumOf(i?.album)).filter(Boolean)),
    webHomeRaw(),
    webBrowsePage(spotifyMusicPage),
  ]);
  const apiResults = results.slice(0, 4);
  if (apiResults.every((r) => r.status === "rejected")) throw apiResults[0].reason;

  const recentList = results[0].status === "fulfilled" ? results[0].value : [];
  const topTracks = results[1].status === "fulfilled" ? results[1].value : [];
  const topArtists = results[2].status === "fulfilled" ? results[2].value : [];
  const savedAlbumList = results[3].status === "fulfilled" ? results[3].value : [];
  const publicHome = results[4].status === "fulfilled" ? results[4].value.sections : [];
  const musicSections = results[5].status === "fulfilled" ? results[5].value.sections : [];

  const sections = [];
  const seen = new Set();
  const pushUnique = (sec) => {
    const key = sectionKey(sec);
    if (key && seen.has(key)) return;
    if (key) seen.add(key);
    sections.push(sec);
  };

  // Section 0: compact vinyl hero card (never a second tracks wall below!).
  let topTracksUsedAsHero = false;
  if (recentList.length) {
    pushUnique({
      title: t("Recently Played"),
      pageTitle: t("Recently Played"),
      subtitle: t("Your recent Spotify listening history"),
      tracks: recentList.slice(0, 20),
      morePage: "recent",
    });
  } else if (topTracks.length) {
    topTracksUsedAsHero = true;
    pushUnique({
      title: t("Your Top Tracks"),
      pageTitle: t("Your Top Tracks"),
      subtitle: t("Your most played songs"),
      tracks: topTracks.slice(0, 20),
      morePage: "top:tracks",
    });
  }

  // Section 1+: Playlist discovery shelves immediately above the fold.
  const editorialShelves = musicSections.filter((s) => s.playlists?.length);
  const publicPlaylistShelves = publicHome.filter((s) => s.playlists?.length);
  const chartShelves = publicPlaylistShelves.filter((s) => /chart|榜单|排行/i.test(s.title || ""));
  const radioShelves = publicPlaylistShelves.filter((s) => !/chart|榜单|排行/i.test(s.title || ""));

  const richEditorial = editorialShelves.filter((s) => s.playlists.length >= 4);
  for (const sec of (richEditorial.length ? richEditorial : editorialShelves).slice(0, 2)) pushUnique(capShelf(sec, 10));
  for (const sec of chartShelves) pushUnique({ ...capShelf(sec, 10), morePage: "charts" });
  for (const sec of radioShelves) pushUnique(capShelf(sec, 10));

  // Quick-access cards (moves Top Tracks & discovery links into clean cover cards).
  const quickLinks = [];
  if (topTracks.length && !topTracksUsedAsHero) {
    quickLinks.push({
      title: t("Your Top Tracks"), subtitle: t("Your most played songs"),
      imageUrl: firstCover(topTracks), page: "top:tracks",
    });
  }
  const newRelAlbums = musicSections.find((s) => s.albums?.length)?.albums || [];
  const edPls = editorialShelves[0]?.playlists || radioShelves[0]?.playlists || [];
  const chartPls = chartShelves[0]?.playlists || edPls;
  if (editorialShelves.length || publicPlaylistShelves.length) {
    quickLinks.push(
      { title: t("Browse Playlists"), subtitle: t("Moods, genres & curated playlists"), imageUrl: firstCover(edPls, savedAlbumList), page: "categories" },
      { title: t("Charts"), subtitle: t("Global & regional Top 50"), imageUrl: firstCover(chartPls, savedAlbumList), page: "charts" },
      { title: t("New Releases"), subtitle: t("Fresh albums and weekly picks"), imageUrl: firstCover(newRelAlbums, edPls, savedAlbumList), page: "new-releases" },
    );
  }
  if (quickLinks.length) pushUnique({ title: t("Explore & My Music"), links: quickLinks });

  // Library albums & top artists as clean card grids.
  if (savedAlbumList.length) pushUnique({ title: t("Saved Albums"), albums: savedAlbumList.slice(0, 10) });
  if (topArtists.length) {
    pushUnique({
      title: t("Your Top Artists"),
      artists: topArtists.slice(0, 10),
      ...(topArtists.length > 10 ? { morePage: "top:artists" } : {}),
    });
  }
  return { title: t("Home"), sections: sections.filter(sectionHasItems) };
}

async function browseRecentPage() {
  if (webMode() || !session()) {
    return { title: t("Recently Played"), sections: [{ empty: t("Personal listening stats require a Spotify Client ID in plugin settings.") }] };
  }
  const tracks = await recentTracks();
  return {
    title: t("Recently Played"),
    subtitle: t("Your recent Spotify listening history"),
    sections: [{ tracks, empty: t("No recent tracks yet") }],
  };
}

async function browseTopPage(kind) {
  if (webMode() || !session()) {
    return { title: t("Your Top Tracks"), sections: [{ empty: t("Personal listening stats require a Spotify Client ID in plugin settings.") }] };
  }
  if (kind === "artists") {
    const page = await call("GET", "/me/top/artists", { query: { limit: 50 } });
    return {
      title: t("Your Top Artists"),
      subtitle: t("Artists you listen to most"),
      sections: [{ artists: itemsOf(page).map(artistOf).filter(Boolean) }],
    };
  }
  const [shortRes, medRes] = await Promise.allSettled([
    call("GET", "/me/top/tracks", { query: { limit: 50, time_range: "short_term" } }),
    call("GET", "/me/top/tracks", { query: { limit: 50, time_range: "medium_term" } }),
  ]);
  if (shortRes.status === "rejected" && medRes.status === "rejected") throw shortRes.reason;
  const sections = [];
  if (shortRes.status === "fulfilled") {
    const tracks = itemsOf(shortRes.value).map((tr) => trackOf(tr)).filter(Boolean);
    if (tracks.length) sections.push({ title: t("Recent Favorites"), tracks });
  }
  if (medRes.status === "fulfilled") {
    const tracks = itemsOf(medRes.value).map((tr) => trackOf(tr)).filter(Boolean);
    if (tracks.length) sections.push({ title: t("Long-Term Favorites"), tracks });
  }
  return { title: t("Your Top Tracks"), subtitle: t("Your most played songs"), sections };
}

async function browseProfilePage() {
  const acc = await account();
  if (!acc) throw fail("signIn");
  const tasks = [playlists()];
  if (!webMode() && session()) {
    tasks.push(
      call("GET", "/me/top/artists", { query: { limit: 10 } }).then((p) => itemsOf(p).map(artistOf).filter(Boolean)),
      call("GET", "/me/top/tracks", { query: { limit: 15, time_range: "short_term" } }).then((p) => itemsOf(p).map((tr) => trackOf(tr)).filter(Boolean)),
    );
  }
  const results = await Promise.allSettled(tasks);
  const pls = results[0].status === "fulfilled" ? results[0].value : [];
  const artists = results[1]?.status === "fulfilled" ? results[1].value : [];
  const tracks = results[2]?.status === "fulfilled" ? results[2].value : [];
  const sections = [];
  if (pls.length) sections.push({ title: t("My Playlists"), playlists: pls.slice(0, 20) });
  if (artists.length) sections.push({ title: t("Your Top Artists"), artists, morePage: "top:artists" });
  if (tracks.length) sections.push({ title: t("Your Top Tracks"), tracks, morePage: "top:tracks" });
  return {
    title: acc.name || t("My Profile"),
    subtitle: "Spotify",
    imageUrl: acc.imageUrl,
    sections,
  };
}

export async function browse({ page }) {
  if (page === "categories") return webCategoriesPage();
  if (page === "discover") return webDiscover();
  if (page === "charts") return webBrowsePage(spotifyChartsPage, { fallbackTitle: t("Charts") });
  if (page === "new-releases") return webBrowsePage(spotifyNewReleasesPage, { fallbackTitle: t("New Releases") });
  if (page === "recent") return browseRecentPage();
  if (page === "top" || page === "top:tracks") return browseTopPage("tracks");
  if (page === "top:artists") return browseTopPage("artists");
  if (page === "me") return browseProfilePage();
  let match = typeof page === "string" && page.match(/^browse:page:([A-Za-z0-9_-]+)$/);
  if (match) return webBrowsePage(match[1]);
  match = typeof page === "string" && page.match(/^browse:section:([A-Za-z0-9_-]+)(?::(\d+))?$/);
  if (match) return webBrowseSection(match[1], match[2] ? Number(match[2]) : 0);
  match = typeof page === "string" && page.match(/^home:section:([A-Za-z0-9_-]+)(?::(\d+))?$/);
  if (match) return webHomeSectionPage(match[1], match[2] ? Number(match[2]) : 0);
  throw fail("unsupported", "Unknown Spotify browse page");
}

// Endless Radio stations backed by Spotify Radio & curated playlists.
const stationCache = new Map();
const stationCacheTTL = 30 * 60 * 1000;

function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export async function stations() {
  const [homeRes, musicRes] = await Promise.allSettled([
    webHomeRaw(),
    webBrowsePage(spotifyMusicPage),
  ]);
  const pools = [];
  if (homeRes.status === "fulfilled") {
    const pls = homeRes.value.sections.filter((s) => s.playlists?.length);
    const radios = pls.filter((s) => /radio|电台/i.test(s.title || ""));
    pools.push(...radios.flatMap((s) => s.playlists), ...pls.flatMap((s) => s.playlists));
  }
  if (musicRes.status === "fulfilled") {
    pools.push(...musicRes.value.sections.flatMap((s) => s.playlists || []));
  }
  const seen = new Set();
  const out = [];
  for (const p of pools) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push({ id: p.id, name: p.name, description: p.description, imageUrl: p.imageUrl });
    if (out.length >= 24) break;
  }
  if (!out.length && homeRes.status === "rejected") throw homeRes.reason;
  return out;
}

export async function stationNext({ id }) {
  const now = Date.now();
  let entry = stationCache.get(id);
  if (!entry || now - entry.fetchedAt > stationCacheTTL) {
    const pl = await webPlaylist(id);
    const playable = (pl.tracks || []).filter((tr) => !tr.unavailable);
    if (!playable.length) return [];
    entry = { tracks: shuffled(playable), cursor: 0, fetchedAt: now };
    stationCache.set(id, entry);
  }
  const batchSize = 15;
  if (entry.cursor >= entry.tracks.length) {
    entry.tracks = shuffled(entry.tracks);
    entry.cursor = 0;
  }
  const batch = entry.tracks.slice(entry.cursor, entry.cursor + batchSize);
  entry.cursor += batch.length;
  return batch;
}

// Search suggestions.
export async function suggest({ query }) {
  const q = (query || "").trim();
  if (!q) return [];
  const seen = new Set();
  const out = [];
  const add = (value) => {
    const text = (value || "").trim();
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  if (!webMode() && session()) {
    try {
      const r = await call("GET", "/search", { query: { q, type: "artist,track,playlist", limit: 4 } });
      for (const a of itemsOf(r.artists)) add(a?.name);
      for (const tr of itemsOf(r.tracks)) add(tr?.name);
      for (const pl of itemsOf(r.playlists)) add(pl?.name);
      return out.slice(0, 8);
    } catch {}
  }
  const [artistsRes, tracksRes] = await Promise.allSettled([
    webSearch({ query: q, kind: "artists", offset: 0 }),
    webSearch({ query: q, kind: "tracks", offset: 0 }),
  ]);
  if (artistsRes.status === "fulfilled") {
    for (const a of (artistsRes.value.artists || []).slice(0, 4)) add(a.name);
  }
  if (tracksRes.status === "fulfilled") {
    for (const tr of (tracksRes.value.tracks || []).slice(0, 6)) add(tr.name);
  }
  return out.slice(0, 8);
}

export async function recent() {
  return !webMode() && session() ? recentTracks() : [];
}

const searchPick = {
  tracks: (t) => trackOf(t),
  albums: albumOf,
  artists: artistOf,
  playlists: playlistOf,
  shows: showOf,
};

export async function search({ query, kind, offset }) {
  if (webMode()) return webSearch({ query, kind, offset });
  const pick = searchPick[kind];
  if (!pick) return { more: false };
  const type = kind.slice(0, -1);
  const r = await call("GET", "/search", { query: { q: query, type, limit: 10, offset } });
  const page = r[kind];
  return { [kind]: page.items.map(pick).filter(Boolean), more: Boolean(page.next) };
}

export async function album({ id }) {
  if (webMode()) return webAlbum(id);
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
  if (webMode()) return webArtist(id);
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
  if (webMode()) return webPlaylists();
  if (!session()) return [];
  const queue = host.storage.get("queue")?.id;
  return pages("/me/playlists", { limit: 50 }, (p) => {
    const out = p?.id !== queue && playlistOf(p);
    return out && { ...out, saved: !out.mine || undefined };
  }, 20);
}

export async function playlist({ id }) {
  if (webMode()) return webPlaylist(id);
  const path = `/playlists/${id}`;
  const query = { additional_types: "track,episode" };
  let header = { id, name: "Spotify playlist" };
  const tracks = [];
  try {
    const p = await call("GET", path, { query });
    header = playlistOf(p);
    let page = p.items || p.tracks;
    if (!Array.isArray(page?.items)) {
      page = await call("GET", `${path}/items`, { query: { ...query, limit: 50 } });
    }
    for (let next, i = 0; i < 40; i++) {
      tracks.push(...itemsOf(page).map((i) => trackOf(i?.item || i?.track)).filter(Boolean));
      next = page.next;
      if (!next || i === 39) break;
      page = await call("GET", next);
    }
  } catch (e) {
    if (e.status !== 403 && e.status !== 404) throw e;
    try {
      const web = await webPlaylist(id);
      return {
        ...web,
        mine: header.mine ?? web.mine,
        saved: header.saved ?? web.saved,
        trackCount: web.trackCount ?? header.trackCount ?? web.tracks.length,
      };
    } catch {}
    const notice = e.status === 403 ? "Spotify denied this app access to the playlist." :
      "Spotify did not make these playlist items available through the Web API. This can happen with Spotify editorial playlists.";
    header.description = [header.description, notice].filter(Boolean).join("\n\n");
  }
  return { ...header, trackCount: header.trackCount ?? tracks.length, tracks };
}

export async function createPlaylist({ name }) {
  if (webMode()) needsClientId();
  return playlistOf(await call("POST", "/me/playlists", { body: { name, public: false } }));
}

export async function renamePlaylist({ id, name }) {
  if (webMode()) needsClientId();
  await call("PUT", `/playlists/${id}`, { body: { name } });
}

export async function deletePlaylist({ id }) {
  if (webMode()) needsClientId();
  await setSaved(`spotify:playlist:${id}`, false);
}

export async function savePlaylist({ id, on }) {
  if (webMode()) return webSavePlaylist(id, on);
  await setSaved(`spotify:playlist:${id}`, on);
}

export async function addToPlaylist({ id, trackIds }) {
  if (webMode()) needsClientId();
  for (let i = 0; i < trackIds.length; i += 100) {
    await call("POST", `/playlists/${id}/items`, { body: { uris: trackIds.slice(i, i + 100).map(uriOf) } });
  }
}

export async function removeFromPlaylist({ id, trackIds }) {
  if (webMode()) needsClientId();
  for (let i = 0; i < trackIds.length; i += 100) {
    const items = trackIds.slice(i, i + 100).map((t) => ({ uri: uriOf(t) }));
    await call("DELETE", `/playlists/${id}/items`, { body: { items } });
  }
}

// Spotify inserts before an index of the list as it was, the app names where
// the track ends up.
export async function movePlaylistTrack({ id, from, to }) {
  if (webMode()) needsClientId();
  await call("PUT", `/playlists/${id}/items`, { body: { range_start: from, insert_before: to > from ? to + 1 : to } });
}

export async function liked({ offset = 0 }) {
  if (webMode()) return webLiked(offset);
  const r = await call("GET", "/me/tracks", { query: { limit: 50, offset } });
  return { tracks: r.items.map((i) => trackOf(i.track)).filter(Boolean), more: Boolean(r.next) };
}

export async function isLiked({ ids }) {
  if (webMode()) return webIsLiked(ids);
  const saved = session() ? await contains(ids.map(uriOf)) : [];
  return Object.fromEntries(ids.map((id, i) => [id, Boolean(saved[i])]));
}

export async function like({ id, on }) {
  if (webMode()) return webSetSaved(uriOf(id), on);
  await setSaved(uriOf(id), on);
}

export async function savedAlbums({ offset = 0 }) {
  if (webMode()) return webSavedAlbums(offset);
  const r = await call("GET", "/me/albums", { query: { limit: 50, offset } });
  return { albums: r.items.map((i) => albumOf(i.album)).filter(Boolean).map((a) => ({ ...a, saved: true })), more: Boolean(r.next) };
}

export async function saveAlbum({ id, on }) {
  if (webMode()) return webSetSaved(`spotify:album:${id}`, on);
  await setSaved(`spotify:album:${id}`, on);
}

export async function followArtist({ id, on }) {
  if (webMode()) return webSetSaved(`spotify:artist:${id}`, on);
  throw fail("unsupported", "Following artists is available in Spotify Web Player mode. Clear the Client ID in plugin settings to switch modes.");
}

// Podcasts.

export async function shows() {
  if (webMode() || !session()) return [];
  return pages("/me/shows", { limit: 50 }, (i) => {
    const s = showOf(i.show);
    return s && { ...s, subscribed: true };
  }, 10);
}

export async function show({ id, offset }) {
  if (webMode()) needsClientId();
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
  if (webMode()) needsClientId();
  await setSaved(`spotify:show:${id}`, on);
}

// Original lyrics and each translation source can fail independently.
export async function lyrics({ id }) {
  if (id.startsWith("episode:")) return {};
  const deadline = Date.now() + 28000;
  const attempt = async (read) => {
    const left = deadline - Date.now();
    if (left <= 0) return "";
    try {
      return await withTimeout(left, read);
    } catch {
      return "";
    }
  };
  const web = webMode();
  let metadata;
  const track = () => metadata ||= attempt(() => withTimeout(6000, async () => {
    if (web) return webTrackOf((await webQuery("getTrack", { uri: uriOf(id) })).trackUnion);
    return trackOf(await call("GET", `/tracks/${id}`));
  }));

  let lrc = web && webSession() ? await attempt(() => spotifyLyrics(id)) : "";
  if (!lrc) {
    const t = await track();
    if (!t) return {};
    lrc = await attempt(() => lrclibLyrics(t));
  }
  if (!lrc) return {};

  const lang = (host.language() || "en").toLowerCase();
  const chinese = lang.startsWith("zh");
  if (chinese && isMostlyCJK(lrc)) return { lrc };
  let translation = await attempt(() => cachedTranslation(id, lang));
  if (chinese && !translation) {
    const t = await track();
    if (t) {
      translation = await attempt(() => lrclibChinese(t));
      if (!translation) translation = await attempt(() => neteaseChinese(t));
      if (translation) rememberTranslation(id, lang, translation, "");
    }
  }
  if (!translation) translation = await attempt(() => aiTranslation(id, lang, lrc, deadline));
  return translation ? { lrc, translation } : { lrc };
}

async function withTimeout(ms, action) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Request timed out"));
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([action(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function timedJSON(url, options, ms) {
  return withTimeout(ms, async (signal) => {
    const res = await fetch(url, { ...options, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
}

async function spotifyLyrics(id) {
  return withTimeout(6000, async (signal) => {
    const url = `${spclient}/color-lyrics/v2/track/${id}?format=json&market=from_token`;
    const res = await webRequest(url, { signal });
    if (!res.ok) return "";
    const { lyrics } = await res.json();
    if (!["LINE_SYNCED", "SYLLABLE_SYNCED", "SYNCED"].includes(lyrics?.syncType)) return "";
    return (lyrics.lines || []).map((line) => {
      const start = Number(line?.startTimeMs);
      if (line?.startTimeMs == null || !Number.isFinite(start) || start < 0 || typeof line.words !== "string") return "";
      const min = String(Math.floor(start / 60000)).padStart(2, "0");
      const sec = String(Math.floor(start / 1000) % 60).padStart(2, "0");
      const ms = String(Math.floor(start) % 1000).padStart(3, "0");
      return `[${min}:${sec}.${ms}]${line.words.replace(/[\r\n]+/g, " ")}`;
    }).filter(Boolean).join("\n");
  });
}

const lrclibHeaders = { "user-agent": "mygo-music-spotify/0.6.0" };

async function lrclibLyrics(t) {
  const query = new URLSearchParams({
    track_name: t.name,
    artist_name: t.artists[0]?.name || "",
    album_name: t.album?.name || "",
    duration: t.duration ? String(Math.round(t.duration / 1000)) : "",
  });
  const found = await timedJSON(`https://lrclib.net/api/get?${query}`, { headers: lrclibHeaders }, 6000);
  return typeof found?.syncedLyrics === "string" ? found.syncedLyrics : "";
}

function lyricMatchKey(name) {
  return String(name || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

async function neteaseChinese(t) {
  const titleKey = (name) => lyricMatchKey(String(name || "").replace(/\s*\((?:feat\.?|ft\.?|featuring)\s[^)]*\)\s*$/i, ""));
  const title = titleKey(t.name);
  const artists = t.artists.map((a) => lyricMatchKey(a.name));
  if (!title || !artists.some(Boolean) || !t.duration) return "";
  const deadline = Date.now() + 6000;
  const query = new URLSearchParams({ s: `${t.name} ${t.artists[0].name}`, type: "1", limit: "10" });
  const origin = "https://music.163.com";
  const headers = { "user-agent": webUA, referer: `${origin}/` };
  const data = await timedJSON(`${origin}/api/search/get/web?${query}`, { headers }, 6000);
  const tolerance = Math.min(8000, Math.max(3000, t.duration * 0.02));
  const matches = (data.result?.songs || []).filter((song) => {
    const credits = song?.artists || song?.ar || [];
    const length = Number(song?.duration ?? song?.dt);
    return song?.id && [song.name, ...(song.alias || [])].some((name) => titleKey(name) === title) &&
      credits.some((artist) => artist.name && artists.includes(lyricMatchKey(artist.name))) &&
      Math.abs(length - t.duration) <= tolerance;
  });
  matches.sort((a, b) => Math.abs((a.duration ?? a.dt) - t.duration) - Math.abs((b.duration ?? b.dt) - t.duration));
  const left = deadline - Date.now();
  if (!matches.length || left <= 0) return "";
  const lrcQuery = new URLSearchParams({ id: String(matches[0].id), lv: "-1", tv: "-1", kv: "-1" });
  const found = await timedJSON(`${origin}/api/song/lyric?${lrcQuery}`, { headers }, left);
  const lrc = found.tlyric?.lyric;
  return typeof lrc === "string" && lrcEntries(lrc).length ? lrc : "";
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
  let cjk = 0;
  let kana = 0;
  for (const ch of text) {
    if (/\s/.test(ch) || /[\[\]0-9:.\-]/.test(ch)) continue;
    total++;
    if (isCJK(ch)) cjk++;
    if (/[\u3041-\u30ff]/.test(ch)) kana++;
  }
  return total > 0 && cjk / total >= 0.3 && kana / total < 0.05;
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
    // Human translations are reusable with any AI model.
    value = host.storage.get(cacheKey(id, lang, ""));
  }
  return typeof value === "string" && value.includes("[") ? value : "";
}

function rememberTranslation(id, lang, lrc, model = (host.setting("aiModel") || "").trim()) {
  try {
    host.storage.set(cacheKey(id, lang, model), lrc);
  } catch {}
}

async function lrclibChinese(t) {
  const q = `${t.name} ${t.artists[0]?.name || ""}`.trim();
  const found = await timedJSON(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, { headers: lrclibHeaders }, 6000);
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

async function aiTranslation(id, lang, lrc, lyricsDeadline) {
  if (host.setting("aiTranslate") !== "true") return "";
  const base = aiBaseURL();
  const key = host.setting("aiApiKey") || "";
  const model = (host.setting("aiModel") || "").trim();
  if (!key || !model) return "";

  const entries = lrcEntries(lrc);
  if (!entries.length) return "";
  const translated = new Map();
  const deadline = Math.min(lyricsDeadline, Date.now() + aiBudgetMs);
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
    const data = await timedJSON(`${base}/responses`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: prompt,
      }),
    }, timeout);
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
          const s = webMode() ? null : session();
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
  if (webMode()) {
    requireWebSession();
    await webAccessToken();
  } else if (!session()) {
    throw fail("signIn");
  }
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
