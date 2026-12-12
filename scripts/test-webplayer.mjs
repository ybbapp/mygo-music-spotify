import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../index.js", import.meta.url), "utf8");
const entry = "data:text/javascript;base64," + Buffer.from(source + "\nexport { totp };").toString("base64");
let suite = 0;

const json = (value, status = 200) => Response.json(value, { status });
const token = (isAnonymous = true, accessToken = "web-token") => json({
  accessToken, isAnonymous, accessTokenExpirationTimestampMs: Date.now() + 3600000,
});
const response = (data) => json({ data });
const page = (items, totalCount = items.length, pagingInfo) => ({ items, totalCount, pagingInfo });

async function setup(t, { settings = {}, stored = {}, route, language = "en", webSignIn } = {}) {
  const storage = new Map(Object.entries(stored));
  storage.remove = storage.delete.bind(storage);
  const requests = [];
  globalThis.host = {
    storage,
    language: () => language,
    setting: (key) => settings[key] || "",
    webSignIn,
    signInPrompt: () => {},
    openURL: () => {},
  };
  t.after(() => { delete globalThis.host; });
  t.mock.method(globalThis, "fetch", async (input, options = {}) => {
    const url = new URL(input);
    const body = options.body && JSON.parse(options.body);
    const req = { url, options, body };
    requests.push(req);
    const result = await route?.(req);
    if (result) return result;
    if (url.hostname === "gist.githubusercontent.com") return json({}, 503);
    if (url.pathname === "/api/server-time") return json({ serverTime: Math.floor(Date.now() / 1000) });
    if (url.pathname === "/api/token") return token(!options.headers.cookie);
    if (url.pathname === "/health") return json({ ready: true });
    if (url.pathname === "/logout") return json({});
    throw new Error(`Unexpected request ${url.pathname}`);
  });
  return { plugin: await import(`${entry}#${++suite}`), requests, storage, settings };
}

test("RFC 6238 SHA-1 vectors, with six digits for Spotify", async () => {
  const { totp } = await import(entry);
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  for (const [seconds, expected] of [
    [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
    [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"],
  ]) {
    assert.equal(totp(secret, seconds, 8), expected);
    assert.equal(totp(secret, seconds), expected.slice(-6));
  }
  assert.throws(() => totp("INVALID8", 59), /Invalid Base32/);
});

test("Web token takes the newest valid cached key, uses server time, and refreshes once after a 401", async (t) => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  let exchanges = 0;
  const serverTime = 1350000045;
  const { plugin, requests } = await setup(t, { route({ url, body, options }) {
    if (url.hostname === "gist.githubusercontent.com") return json([{ v: 70, s: secret }, { v: 71, s: "invalid8" }]);
    if (url.pathname === "/api/server-time") return json({ serverTime });
    if (url.pathname === "/api/token") return token(true, `token-${++exchanges}`);
    if (body?.operationName === "searchTracks") {
      assert.match(body.extensions.persistedQuery.sha256Hash, /^[a-f0-9]{64}$/);
      assert.equal(body.variables.searchTerm, "a song");
      if (options.headers.authorization === "Bearer token-1") return json({}, 401);
      assert.equal(options.headers.authorization, "Bearer token-2");
      return response({ searchV2: { tracksV2: page([]) } });
    }
  } });
  assert.deepEqual(await plugin.search({ kind: "tracks", query: "a song" }), { tracks: [], more: false });
  assert.equal(exchanges, 2);
  assert.equal(requests.filter(({ url }) => url.hostname === "gist.githubusercontent.com").length, 1);
  for (const { url, options } of requests.filter(({ url }) => url.pathname === "/api/token")) {
    assert.equal(url.searchParams.get("reason"), "transport");
    assert.equal(url.searchParams.get("productType"), "web-player");
    assert.equal(url.searchParams.get("totpVer"), "70");
    assert.equal(url.searchParams.get("totpServer"), plugin.totp(secret, serverTime));
    assert.match(url.searchParams.get("totp"), /^\d{6}$/);
    assert.equal(options.headers.cookie, undefined);
  }
});

test("a rejected remote key falls back to built-in v61 and token failure points to Client ID", async (t) => {
  const versions = [];
  const { plugin } = await setup(t, { route({ url }) {
    if (url.hostname === "gist.githubusercontent.com") return json([{ v: 70, s: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }]);
    if (url.pathname === "/api/server-time") throw new Error("clock offline");
    if (url.pathname === "/api/token") {
      versions.push(url.searchParams.get("totpVer"));
      assert.equal(url.searchParams.get("totp"), url.searchParams.get("totpServer"));
      return json({}, 503);
    }
  } });
  await assert.rejects(plugin.home(), (e) => e.code === "unavailable" && /Client ID/.test(e.message));
  assert.deepEqual(versions, ["70", "61"]);
});

test("an anonymous token returned for a saved cookie clears only the Web Player login", async (t) => {
  const { plugin, storage, requests } = await setup(t, {
    stored: { "web:sp_dc": "expired", "web:me": "listener", session: { access: "old-api" }, me: "old-api-user" },
    route({ url }) {
      if (url.pathname === "/api/token") return token(true);
      if (url.pathname === "/pathfinder/v2/query") return response({ home: {} });
    },
  });
  await assert.rejects(plugin.account(), { code: "signIn", message: "Your Spotify session has ended: sign in again" });
  assert.equal(storage.has("web:sp_dc"), false);
  assert.equal(storage.has("web:me"), false);
  assert.equal(storage.get("session").access, "old-api");
  assert.equal(await plugin.account(), null);
  assert.deepEqual(await plugin.home(), { title: "Home", sections: [] });
  assert.deepEqual(requests.filter(({ url }) => url.pathname === "/api/token").map(({ options }) => options.headers.cookie),
    ["sp_dc=expired", undefined]);
});

for (const manual of ["", "opaque=", "Cookie: other=1; sp_dc=opaque=; sp_key=unused"]) {
  test(manual ? `validates manual cookie form ${manual.startsWith("Cookie:") ? "header" : "value"}` : "uses the embedded login window", async (t) => {
    const { plugin, storage, requests } = await setup(t, {
      settings: { spDc: manual },
      webSignIn: (options) => {
        assert.equal(manual, "");
        assert.equal(options.url, "https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F");
        assert.equal(options.cookiesOf, "https://open.spotify.com");
        assert.deepEqual(options.until, ["sp_dc"]);
        return { cookie: "sp_dc=opaque=; sp_key=unused" };
      },
      route({ body }) {
        if (body?.operationName === "profileAttributes") return response({ me: { profile: {
          username: "listener", name: "Listener", avatar: { sources: [{ url: "https://example.test/avatar" }] },
        } } });
      },
    });
    assert.deepEqual(await plugin.signIn(), { id: "listener", name: "Listener", imageUrl: "https://example.test/avatar", page: "me" });
    assert.equal(storage.get("web:sp_dc"), "opaque=");
    assert.equal(storage.get("web:me"), "listener");
    assert.equal(storage.has("session"), false);
    assert.equal(requests.find(({ url }) => url.pathname === "/api/token").options.headers.cookie, "sp_dc=opaque=");
    assert.equal(requests.some(({ url }) => url.pathname === "/health"), true);
  });
}

const spotifyAPI = { access: "api-token", expiresAt: Date.now() + 3600000 };
const artist = { uri: "spotify:artist:artist1", profile: { name: "Sample Artist" }, visuals: { avatarImage: { sources: [{ url: "artist.jpg" }] } } };
const album = { uri: "spotify:album:album1", name: "Sample Album", artists: page([artist]), coverArt: { sources: [{ url: "album.jpg" }] }, date: { isoString: "2025-09-01T00:00:00Z" } };
const song = { uri: "spotify:track:song1", name: "Sample Song", artists: page([artist]), albumOfTrack: album, duration: { totalMilliseconds: 210000 } };
const tune = { ...song, uri: "spotify:track:song2", name: "Second Song", playability: { playable: false } };
const playlist = { uri: "spotify:playlist:list1", name: "Daily Mix", ownerV2: { data: { username: "spotify", name: "Spotify" } }, images: page([{ sources: [{ url: "playlist.jpg" }] }]) };
const wrap = (data) => ({ data });
const section = (title, ...items) => ({
  data: { title: { transformedLabel: title } },
  sectionItems: page(items.map((item) => ({ content: wrap(item) }))),
});

test("blank Client ID routes anonymously, filled Client ID routes to Web API, settings clear both sessions", async (t) => {
  const { plugin, requests, storage, settings } = await setup(t, {
    stored: { session: spotifyAPI, me: "api-user" },
    route({ url, body, options }) {
      if (body?.operationName === "searchTracks") return response({ searchV2: { tracksV2: page([]) } });
      if (url.pathname === "/v1/search") {
        assert.equal(options.headers.authorization, "Bearer api-token");
        return json({ tracks: page([]) });
      }
    },
  });
  await plugin.search({ kind: "tracks", query: "hello" });
  settings.clientId = " spotify-client ";
  await plugin.search({ kind: "tracks", query: "hello" });
  assert.deepEqual(requests.filter(({ url }) => ["/pathfinder/v2/query", "/v1/search"].includes(url.pathname)).map(({ url }) => url.pathname),
    ["/pathfinder/v2/query", "/v1/search"]);
  for (const key of ["clientId", "spDc"]) {
    storage.set("web:sp_dc", "opaque");
    storage.set("web:me", "web-user");
    storage.set("session", spotifyAPI);
    storage.set("me", "api-user");
    storage.set("device", "device");
    await plugin.setSetting({ key });
    assert.equal(storage.size, 0);
  }
  assert.equal(requests.filter(({ url }) => url.pathname === "/logout").length, 2);
});

test("switching modes cannot resurrect a pending Web login", async (t) => {
  let finish;
  let started;
  const waiting = new Promise((resolve) => { started = resolve; });
  const { plugin, storage, settings } = await setup(t, { settings: { spDc: "opaque" }, route({ url }) {
    if (url.pathname === "/api/token") {
      started();
      return new Promise((resolve) => { finish = resolve; });
    }
  } });
  const signin = plugin.signIn();
  await waiting;
  settings.clientId = "spotify-client";
  await plugin.setSetting({ key: "clientId" });
  finish(token(false));
  await assert.rejects(signin, { code: "signIn" });
  assert.equal(storage.size, 0);
});

test("anonymous browsing parses partial Home, all search kinds and real catalog wrapper shapes", async (t) => {
  const { plugin, requests } = await setup(t, { route({ body }) {
    switch (body?.operationName) {
      case "home":
        assert.equal(body.variables.homeEndUserIntegration, "INTEGRATION_WEB_PLAYER");
        return json({ errors: [{ message: "section unavailable" }], data: { home: {
          greeting: { transformedLabel: "Welcome" },
          sectionContainer: { sections: page([null, section("For you", playlist, album, artist, song, { uri: 7 }),
            { data: { title: {} }, sectionItems: { items: 7 } }, section("Discover Weekly", { ...playlist, uri: "spotify:playlist:discover", name: "Discover Weekly" })]) },
        } } });
      case "searchTracks": return response({ searchV2: { tracksV2: page([{ item: wrap(song) }], 15, { nextOffset: 11 }) } });
      case "searchAlbums": return response({ searchV2: { albumsV2: page([wrap(album)]) } });
      case "searchArtists": return response({ searchV2: { artists: page([wrap(artist)]) } });
      case "searchPlaylists": return response({ searchV2: { playlists: page([wrap(playlist)]) } });
      case "getAlbum": return response({ albumUnion: { ...album, saved: true, tracksV2: page([{ track: song }], 2) } });
      case "queryAlbumTracks":
        assert.equal(body.variables.offset, 1);
        return response({ albumUnion: { tracksV2: page([{ track: tune }], 2) } });
      case "queryArtistOverview": return response({ artistUnion: { ...artist, discography: {
        topTracks: page([{ track: tune }, { track: song }]),
        albums: page([{ releases: page([album]) }]),
        singles: page([{ releases: page([{ ...album, uri: "spotify:album:single1" }]) }]),
        popularReleasesAlbums: page([album]),
      } } });
      case "fetchPlaylist": return response({ playlistV2: { ...playlist, content: page([{ itemV2: wrap(song) }, null], 3) } });
      case "fetchPlaylistContents":
        assert.equal(body.variables.offset, 2);
        return response({ playlistV2: { content: page([{ itemV2: wrap({ ...tune, duration: null, trackDuration: tune.duration }) }], 3) } });
    }
  } });
  const home = await plugin.home();
  assert.equal(home.title, "Welcome");
  assert.deepEqual(home.sections.map((s) => s.title), ["For you", "Discover Weekly", "Explore & My Music"]);
  assert.equal(home.sections[0].tracks[0].name, song.name);
  assert.equal(home.sections[0].playlists[0].name, "Daily Mix");
  assert.equal(home.sections[0].artists[0].imageUrl, "artist.jpg");
  assert.equal(home.sections[0].albums[0].released, "2025-09-01");
  for (const [kind, id] of Object.entries({ tracks: "song1", albums: "album1", artists: "artist1", playlists: "list1" })) {
    const result = await plugin.search({ kind, query: "sample", offset: 1 });
    assert.equal(result[kind][0].id, id);
    assert.equal(result.more, kind === "tracks");
  }
  assert.deepEqual(await plugin.search({ kind: "shows" }), { shows: [], more: false });
  const albumPage = await plugin.album({ id: "album1" });
  assert.equal(albumPage.album.saved, false);
  assert.deepEqual(albumPage.tracks.map((t) => t.id), ["song1", "song2"]);
  assert.equal(albumPage.tracks[1].album.id, "album1");
  const artistPage = await plugin.artist({ id: "artist1" });
  assert.deepEqual(artistPage.tracks.map((t) => t.id), ["song2", "song1"]);
  assert.deepEqual(artistPage.albums.map((a) => a.id), ["album1", "single1"]);
  const list = await plugin.playlist({ id: "list1" });
  assert.equal(list.trackCount, 3);
  assert.equal(list.tracks.length, 2);
  assert.equal(list.tracks[1].duration, 210000);
  assert.equal(list.tracks[1].unavailable, true);
  assert.equal(requests.filter(({ url }) => url.pathname === "/api/token").length, 1);
});

test("signed-in Web library parses lists and writes the right Spotify entities", async (t) => {
  const { plugin, requests } = await setup(t, {
    stored: { "web:sp_dc": "opaque", "web:me": "listener" },
    route({ body, url }) {
      if (url.pathname.endsWith("/rootlist/changes")) return json({});
      switch (body?.operationName) {
        case "libraryV3": {
          const albums = body.variables.filters[0] === "Albums";
          const offset = body.variables.offset;
          const item = albums ? album : offset === 0 ? playlist : {
            ...playlist, uri: "spotify:playlist:list2", ownerV2: { data: { username: "listener" } },
          };
          return response({ me: { libraryV3: page([{ item: wrap(item) }], 2) } });
        }
        case "fetchLibraryTracks": return response({ me: { library: { tracks: page([{ track: wrap(song) }], 2) } } });
        case "getAlbum": return response({ albumUnion: { ...album, saved: true, tracksV2: page([]) } });
        case "isCurated": return response({ lookup: [{ data: { isCurated: true } }, null] });
        case "addToLibrary":
        case "removeFromLibrary": return response({ result: true });
      }
    },
  });
  assert.deepEqual((await plugin.playlists()).map((p) => [p.id, p.saved, p.mine]), [
    ["list1", true, undefined], ["list2", undefined, true],
  ]);
  assert.deepEqual((await plugin.liked({ offset: 0 })).tracks.map((t) => t.id), ["song1"]);
  assert.equal((await plugin.liked({ offset: 0 })).more, true);
  assert.deepEqual((await plugin.savedAlbums({ offset: 1 })).albums.map((a) => [a.id, a.saved]), [["album1", true]]);
  assert.equal((await plugin.savedAlbums({ offset: 1 })).more, false);
  assert.equal((await plugin.album({ id: "album1" })).album.saved, true);
  assert.deepEqual(await plugin.isLiked({ ids: ["song1", "song2"] }), { song1: true, song2: false });
  await plugin.like({ id: "song1", on: true });
  await plugin.saveAlbum({ id: "album1", on: false });
  await plugin.followArtist({ id: "artist1", on: true });
  await plugin.followArtist({ id: "artist1", on: false });
  await plugin.savePlaylist({ id: "list1", on: true });
  await plugin.savePlaylist({ id: "list1", on: false });
  assert.deepEqual(requests.map(({ body }) => body).filter((b) => b?.variables?.libraryItemUris).map((b) =>
    [b.operationName, b.variables.libraryItemUris[0]]), [
    ["addToLibrary", "spotify:track:song1"], ["removeFromLibrary", "spotify:album:album1"],
    ["addToLibrary", "spotify:artist:artist1"], ["removeFromLibrary", "spotify:artist:artist1"],
  ]);
  const deltas = requests.filter(({ url }) => url.pathname === "/playlist/v2/user/listener/rootlist/changes")
    .map(({ body }) => body.deltas[0].ops[0]);
  assert.equal(deltas[0].add.items[0].uri, "spotify:playlist:list1");
  assert.equal(deltas[1].rem.items[0].uri, "spotify:playlist:list1");
});

test("anonymous Web library and incompatible operations keep their error contracts", async (t) => {
  const { plugin, requests } = await setup(t, { language: "zh-CN" });
  for (const name of ["playlists", "shows", "recent"]) assert.deepEqual(await plugin[name](), []);
  assert.deepEqual(await plugin.isLiked({ ids: ["song1"] }), { song1: false });
  for (const name of ["liked", "savedAlbums", "like", "saveAlbum", "savePlaylist", "followArtist", "stream"]) {
    await assert.rejects(plugin[name]({ id: "song1" }), { code: "signIn" });
  }
  for (const name of ["show", "subscribeShow", "createPlaylist", "renamePlaylist", "deletePlaylist",
    "addToPlaylist", "removeFromPlaylist", "movePlaylistTrack"]) {
    await assert.rejects(plugin[name]({ id: "list1" }), { code: "unsupported", message: "此操作需在插件设置中填写 Spotify Client ID" });
  }
  assert.equal(requests.length, 0);
});

for (const clientId of ["", "official"]) {
  test(`stream uses the Go helper with ${clientId ? "PKCE" : "Web Player"} login`, async (t) => {
    const { plugin } = await setup(t, {
      settings: { clientId },
      stored: clientId ? { session: spotifyAPI } : { "web:sp_dc": "opaque" },
      route({ url, options }) {
        if (url.pathname !== "/stream") return;
        assert.equal(options.method, "HEAD");
        assert.equal(url.searchParams.get("uri"), "spotify:track:song1");
        assert.equal(url.searchParams.get("quality"), "lossless");
        return new Response(null, { headers: { "x-audio-type": "FLAC" } });
      },
    });
    assert.equal((await plugin.stream({ id: "song1", quality: "lossless" })).type, "flac");
  });
}

const apiTrack = { id: "song1", name: song.name, artists: [{ id: "artist1", name: artist.profile.name }],
  album: { id: "album1", name: album.name }, duration_ms: song.duration.totalMilliseconds };
const apiList = { id: "list1", name: "Editor’s picks", owner: { id: "spotify", display_name: "Spotify" }, description: "A playlist" };

test("Web API playlist reuses embedded items and requests only next pages", async (t) => {
  const paths = [];
  const { plugin } = await setup(t, {
    settings: { clientId: "official" }, stored: { session: spotifyAPI },
    route({ url }) {
      paths.push(url.pathname + url.search);
      if (url.pathname.endsWith("/list1")) return json({ ...apiList, items: { items: [{ item: apiTrack }], total: 2,
        next: "https://api.spotify.com/v1/playlists/list1/items?offset=1" } });
      if (url.searchParams.get("offset") === "1") return json({ items: [null, { item: { ...apiTrack, id: "song2" } }] });
    },
  });
  const p = await plugin.playlist({ id: "list1" });
  assert.equal(paths.length, 2);
  assert.match(paths[0], /^\/v1\/playlists\/list1\?/);
  assert.equal(paths[1], "/v1/playlists/list1/items?offset=1");
  assert.deepEqual(p.tracks.map((t) => t.id), ["song1", "song2"]);
});

test("Web API playlist makes one request when the embedded page is complete", async (t) => {
  const { plugin, requests } = await setup(t, {
    settings: { clientId: "official" }, stored: { session: spotifyAPI },
    route({ url }) {
      if (url.pathname === "/v1/playlists/list1") return json({ ...apiList, items: {
        items: [{ item: apiTrack }], total: 1, next: null,
      } });
    },
  });
  assert.equal((await plugin.playlist({ id: "list1" })).tracks.length, 1);
  assert.equal(requests.length, 1);
});

for (const status of [403, 404]) {
  for (const blockedHeader of [false, true]) {
    test(`Web API playlist ${status} degrades cleanly when ${blockedHeader ? "metadata" : "items"} are unavailable`, async (t) => {
      const { plugin } = await setup(t, {
        settings: { clientId: "official" }, stored: { session: spotifyAPI },
        route({ url }) {
          if (url.pathname.endsWith("/list1") && !blockedHeader) return json({ ...apiList, items: { total: 50 } });
          return json({ error: { message: "Permission denied" } }, status);
        },
      });
      const p = await plugin.playlist({ id: "list1" });
      assert.equal(p.id, "list1");
      assert.equal(p.name, blockedHeader ? "Spotify playlist" : apiList.name);
      assert.equal(p.trackCount, blockedHeader ? 0 : 50);
      assert.deepEqual(p.tracks, []);
      assert.match(p.description, status === 403 ? /denied this app access/ : /editorial playlists/);
    });
  }
}

test("Web API Home keeps successful shelves when others fail", async (t) => {
  const { plugin } = await setup(t, {
    settings: { clientId: "official" }, stored: { session: spotifyAPI },
    route({ url }) {
      if (url.pathname === "/v1/me/top/tracks") return json(page([apiTrack]));
      if (url.pathname === "/v1/me/albums") return json(page([{ album: apiTrack.album }]));
      return json({}, 429);
    },
  });
  assert.deepEqual((await plugin.home()).sections.map((s) => s.title), ["Your Top Tracks", "Saved Albums"]);
});

const original = "[00:01.234]The first line";
const chinese = "[00:01.234]第一行歌词";
const lyricsSettings = { aiTranslate: "true", aiModel: "test-model", aiApiKey: "not-a-real-key", aiBaseUrl: "https://ai.example.test" };

test("Spotify synced lyrics come first and a cached translation skips metadata lookup", async (t) => {
  const { plugin, requests } = await setup(t, {
    language: "zh-CN", stored: { "web:sp_dc": "opaque", "lyrics:song1:zh-cn:default": chinese },
    route({ url, options }) {
      if (!url.pathname.startsWith("/color-lyrics/")) return;
      assert.equal(options.headers["app-platform"], "WebPlayer");
      assert.equal(options.headers.authorization, "Bearer web-token");
      return json({ lyrics: { syncType: "LINE_SYNCED", lines: [{ startTimeMs: "1234", words: "The first line" }] } });
    },
  });
  assert.deepEqual(await plugin.lyrics({ id: "song1" }), { lrc: original, translation: chinese });
  assert.equal(requests.some(({ url }) => ["/pathfinder/v2/query", "/api/get", "/api/search"].includes(url.pathname)), false);
});

test("a color-lyrics 401 stays isolated from an otherwise valid Spotify session", async (t) => {
  const { plugin, storage, requests } = await setup(t, {
    stored: { "web:sp_dc": "opaque" },
    route({ body, url }) {
      if (url.pathname.startsWith("/color-lyrics/")) return json({}, 401);
      if (body?.operationName === "getTrack") return response({ trackUnion: song });
      if (url.pathname === "/api/get") return json({ syncedLyrics: original });
    },
  });
  assert.deepEqual(await plugin.lyrics({ id: "song1" }), { lrc: original });
  assert.equal(storage.get("web:sp_dc"), "opaque");
  assert.equal(requests.filter(({ url }) => url.pathname.startsWith("/color-lyrics/")).length, 2);
});

for (const translationSource of ["lrclib", "netease", "ai", "none"]) {
  test(`lyrics fall back to LRCLIB and isolate translation failures through ${translationSource}`, async (t) => {
    const { plugin, requests, storage } = await setup(t, {
      settings: lyricsSettings, language: "zh-CN", stored: { "web:sp_dc": "opaque" },
      route({ url, body }) {
        if (url.pathname.startsWith("/color-lyrics/")) throw new Error("Spotify lyrics offline");
        if (body?.operationName === "getTrack") return response({ trackUnion: {
          ...song, artists: undefined, firstArtist: page([artist]), otherArtists: page([]),
        } });
        switch (url.pathname) {
          case "/api/get":
            assert.equal(url.searchParams.get("artist_name"), artist.profile.name);
            assert.equal(url.searchParams.get("duration"), "210");
            return json({ syncedLyrics: original });
          case "/api/search":
            if (translationSource === "lrclib") return json([{ syncedLyrics: chinese }]);
            throw new Error("LRCLIB search offline");
          case "/api/search/get/web":
            assert.equal(url.searchParams.get("s"), `${song.name} ${artist.profile.name}`);
            return json({ result: { songs: [
              { id: 1, name: song.name, artists: [{ name: "Wrong Artist" }], duration: 210000 },
              { id: 2, name: song.name, artists: [{ name: artist.profile.name }], duration: 240000 },
              { id: 3, name: song.name, artists: [{ name: artist.profile.name }], duration: 210001 },
            ] } });
          case "/api/song/lyric":
            assert.equal(url.searchParams.get("id"), "3");
            return translationSource === "netease" ? json({ tlyric: { lyric: chinese } }) : json({}, 503);
          case "/responses":
            return translationSource === "ai" ? json({ output_text: JSON.stringify({ lines: [{ i: 1, text: "第一行歌词" }] }) }) : json({}, 503);
        }
      },
    });
    const result = await plugin.lyrics({ id: "song1" });
    assert.deepEqual(result, translationSource === "none" ? { lrc: original } : { lrc: original, translation: chinese });
    const lyricPaths = requests.map(({ url }) => url.pathname).filter((p) =>
      ["/color-lyrics/v2/track/song1", "/api/get", "/api/search", "/api/search/get/web", "/api/song/lyric", "/responses"].includes(p));
    const expected = ["/color-lyrics/v2/track/song1", "/api/get", "/api/search"];
    if (translationSource !== "lrclib") expected.push("/api/search/get/web", "/api/song/lyric");
    if (translationSource === "ai" || translationSource === "none") expected.push("/responses");
    assert.deepEqual(lyricPaths, expected);
    if (translationSource === "netease") assert.equal(storage.get("lyrics:song1:zh-cn:default"), chinese);
  });
}

test("anonymous lyrics use LRCLIB and metadata failures return an empty result", async (t) => {
  const { plugin, requests } = await setup(t, {
    route({ body, url }) {
      if (body?.operationName === "getTrack") {
        return body.variables.uri.endsWith("song1") ? response({ trackUnion: song }) : json({}, 503);
      }
      if (url.pathname === "/api/get") return json({ syncedLyrics: original });
    },
  });
  assert.deepEqual(await plugin.lyrics({ id: "song1" }), { lrc: original });
  assert.deepEqual(await plugin.lyrics({ id: "missing" }), {});
  assert.equal(requests.some(({ url }) => url.pathname.startsWith("/color-lyrics")), false);
});

const browseCard = (id, title, image = "cat.jpg") => ({
  uri: `spotify:page:${id}`,
  content: {
    __typename: "BrowseSectionContainerWrapper",
    data: {
      __typename: "BrowseSectionContainer",
      data: { cardRepresentation: { title: { transformedLabel: title }, artwork: { sources: [{ url: image }] } } },
    },
  },
});
const tile = (item) => ({ content: wrap(item) });

test("browse supports Discover, Charts, category drill-down, See All pagination, and HTML description cleanup", async (t) => {
  const dirtyPlaylist = {
    ...playlist,
    description: 'Chill &amp; study <a href="https://example.test">click here</a> &#39;26',
  };
  const { plugin } = await setup(t, {
    language: "zh-CN",
    route({ body }) {
      switch (body?.operationName) {
        case "browseAll":
          return response({ browseStart: { sections: page([{ sectionItems: page([
            browseCard("pop123", "Pop", "pop.jpg"),
            browseCard("pop123", "Pop Duplicate", "pop.jpg"),
            { uri: "spotify:xlink:live1", content: { data: { data: { cardRepresentation: { title: { transformedLabel: "Live" } } } } } },
            browseCard("empty1", "Empty Category"),
          ]) }]) } });
        case "browsePage":
          if (body.variables.uri === "spotify:page:0JQ5DAqbMKFSi39LMRT0Cy") {
            return response({ browse: {
              header: { title: { transformedLabel: "Music" } },
              sections: page([
                { uri: "spotify:section:ed1", data: { title: { transformedLabel: "Playlists from our Editors" } }, sectionItems: page([tile(dirtyPlaylist)], 60) },
                { uri: "spotify:section:sublinks", data: { title: { transformedLabel: "Browse all" } }, sectionItems: page([browseCard("pop123", "Pop")]) },
              ]),
            } });
          }
          if (body.variables.uri === "spotify:page:0JQ5DAudkNjCgYMM0TZXDw") {
            return response({ browse: {
              header: { title: { transformedLabel: "Charts" } },
              sections: page([
                { uri: "spotify:section:charts1", data: { title: { transformedLabel: "Featured Charts" } }, sectionItems: page([tile(playlist)], 1) },
              ]),
            } });
          }
          if (body.variables.uri === "spotify:page:pop123") {
            return response({ browse: {
              header: { title: { transformedLabel: "Pop" } },
              sections: page([
                { uri: "spotify:section:popsec", data: { title: { transformedLabel: "Popular Pop Playlists" } }, sectionItems: page([tile(playlist), browseCard("subpop", "Indie Pop")], 5) },
              ]),
            } });
          }
          return response({ browse: { header: { title: { transformedLabel: "Empty Category" } }, sections: page([]) } });
        case "browseSection": {
          const offset = body.variables.pagination.offset;
          const id = `pl${offset}`;
          return response({ browseSection: {
            data: { title: { transformedLabel: "Popular Pop Playlists" } },
            sectionItems: page([tile({ ...playlist, uri: `spotify:playlist:${id}`, name: `List ${offset}` })], 5),
          } });
        }
        case "home":
          return response({ home: {
            greeting: { transformedLabel: "Good evening" },
            sectionContainer: { sections: page([
              { uri: "spotify:section:radio1", data: { title: { transformedLabel: "Popular radio" } }, sectionItems: page([tile(playlist)], 4) },
            ]) },
          } });
        case "homeSection": {
          const offset = body.variables.sectionItemsOffset;
          return response({ homeSections: { sections: [{
            data: { title: { transformedLabel: "Popular radio" } },
            sectionItems: page([tile({ ...playlist, uri: `spotify:playlist:r${offset}`, name: `Radio ${offset}` })], 2),
          }] } });
        }
      }
    },
  });

  const discover = await plugin.browse({ page: "discover" });
  assert.equal(discover.title, "分类歌单");
  assert.deepEqual(discover.sections.map((s) => s.title), ["编辑精选歌单", "热门曲风与场景"]);
  assert.equal(discover.sections[0].playlists[0].description, "Chill & study click here '26");
  assert.equal(discover.sections[0].morePage, "browse:section:ed1");
  assert.deepEqual(discover.sections[1].links.map((l) => l.page), ["browse:page:pop123", "browse:page:empty1"]);

  const charts = await plugin.browse({ page: "charts" });
  assert.equal(charts.title, "排行榜");
  assert.equal(charts.sections[0].playlists[0].id, "list1");

  const pop = await plugin.browse({ page: "browse:page:pop123" });
  assert.equal(pop.title, "Pop");
  assert.equal(pop.sections[0].morePage, "browse:section:popsec");
  assert.equal(pop.sections[0].links[0].page, "browse:page:subpop");

  const emptyCat = await plugin.browse({ page: "browse:page:empty1" });
  assert.equal(emptyCat.sections.length, 1);
  assert.ok(emptyCat.sections[0].empty);

  const expanded = await plugin.browse({ page: "browse:section:popsec" });
  assert.equal(expanded.title, "Popular Pop Playlists");
  assert.deepEqual(expanded.sections[0].playlists.map((p) => p.id), ["pl0", "pl1", "pl2"]);
  assert.equal(expanded.sections[0].morePage, "browse:section:popsec:3");

  const home = await plugin.home();
  assert.equal(home.sections.find((s) => s.title === "热门电台歌单").morePage, "home:section:radio1");
  const homeMore = await plugin.browse({ page: "home:section:radio1" });
  assert.equal(homeMore.title, "Popular radio");
  assert.deepEqual(homeMore.sections[0].playlists.map((p) => p.id), ["r0", "r1"]);

  await assert.rejects(plugin.browse({ page: "invalid:page" }), (e) => e.code === "unsupported");
});

test("Web API mode falls back to Web Player for 404/403 editorial playlists and enriches Home with playlist shelves", async (t) => {
  const { plugin } = await setup(t, {
    settings: { clientId: "official" }, stored: { session: spotifyAPI },
    route({ url, body }) {
      if (url.pathname === "/v1/me/top/tracks") return json(page([apiTrack]));
      if (url.pathname.startsWith("/v1/playlists/editorial1")) return json({ error: { message: "Not found" } }, 404);
      if (url.pathname.startsWith("/v1/")) return json({}, 429);
      if (body?.operationName === "home") {
        return response({ home: {
          greeting: { transformedLabel: "Home" },
          sectionContainer: { sections: page([
            { uri: "spotify:section:songs", data: { title: { transformedLabel: "Trending songs" } }, sectionItems: page([tile(song)], 1) },
            { uri: "spotify:section:charts", data: { title: { transformedLabel: "Featured Charts" } }, sectionItems: page([tile(playlist)], 1) },
          ]) },
        } });
      }
      if (body?.operationName === "fetchPlaylist") {
        return response({ playlistV2: {
          ...playlist, uri: "spotify:playlist:editorial1", name: "Today's Top Hits",
          content: page([{ itemV2: wrap(song) }], 1),
        } });
      }
    },
  });

  const home = await plugin.home();
  assert.deepEqual(home.sections.map((s) => s.title), ["Your Top Tracks", "Featured Charts", "Explore & My Music"]);
  assert.equal(home.sections[1].playlists[0].id, "list1");

  const pl = await plugin.playlist({ id: "editorial1" });
  assert.equal(pl.id, "editorial1");
  assert.equal(pl.name, "Today's Top Hits");
  assert.deepEqual(pl.tracks.map((tr) => tr.id), ["song1"]);
});

test("Web API Home still rejects when all Web API shelves fail even if public discovery succeeds", async (t) => {
  const { plugin } = await setup(t, {
    settings: { clientId: "official" }, stored: { session: spotifyAPI },
    route({ url, body }) {
      if (body?.operationName === "home") {
        return response({ home: {
          greeting: { transformedLabel: "Home" },
          sectionContainer: { sections: page([section("Featured Charts", playlist)]) },
        } });
      }
      if (url.pathname.startsWith("/v1/")) return json({ error: { message: "Service unavailable" } }, 503);
    },
  });
  await assert.rejects(plugin.home(), /Service unavailable/);
});

test("Web API Home keeps playlists above the fold with zero track-list walls below Section 0", async (t) => {
  const { plugin } = await setup(t, {
    language: "zh-CN",
    settings: { clientId: "official" },
    stored: { session: spotifyAPI },
    route({ url, body }) {
      if (url.pathname === "/v1/me/player/recently-played") return json(page([{ track: apiTrack }]));
      if (url.pathname === "/v1/me/top/tracks") return json(page([{ ...apiTrack, id: "top1", name: "Top Hit" }]));
      if (url.pathname === "/v1/me/top/artists") return json(page([{ id: "ar1", name: "Fav Artist", images: [{ url: "ar.jpg" }] }]));
      if (url.pathname === "/v1/me/albums") return json(page([{ album: apiTrack.album }]));
      if (body?.operationName === "home") {
        return response({ home: {
          greeting: { transformedLabel: "Good evening" },
          sectionContainer: { sections: page([
            { uri: "spotify:section:radio1", data: { title: { transformedLabel: "Popular radio" } }, sectionItems: page([tile(playlist)], 25) },
            { uri: "spotify:section:charts1", data: { title: { transformedLabel: "Featured Charts" } }, sectionItems: page([tile({ ...playlist, uri: "spotify:playlist:chart1", name: "Top 50" })], 4) },
          ]) },
        } });
      }
      if (body?.operationName === "browsePage") {
        return response({ browse: {
          header: { title: { transformedLabel: "Music" } },
          sections: page([
            { uri: "spotify:section:ed1", data: { title: { transformedLabel: "Playlists from our Editors" } }, sectionItems: page([tile({ ...playlist, uri: "spotify:playlist:ed1", name: "Today's Top Hits" })], 40) },
          ]),
        } });
      }
    },
  });

  const home = await plugin.home();
  assert.equal(home.title, "发现音乐");
  assert.equal(home.sections[0].title, "最近播放");
  assert.equal(home.sections[0].tracks.length, 1);
  assert.equal(home.sections.slice(1).some((s) => s.tracks?.length), false);
  assert.equal(home.sections[1].title, "编辑精选歌单");
  assert.equal(home.sections[1].playlists[0].id, "ed1");
  assert.equal(home.sections[2].title, "精选榜单");
  assert.equal(home.sections[2].morePage, "charts");
  assert.equal(home.sections[3].title, "热门电台歌单");
  const quick = home.sections.find((s) => s.links?.length);
  assert.ok(quick.links.some((l) => l.page === "top:tracks" && l.title === "最常收听"));
  assert.ok(quick.links.some((l) => l.page === "categories"));
  assert.ok(quick.links.some((l) => l.page === "new-releases"));
});

test("categories puts music moods before podcasts/audiobooks, and stations/suggest/profile work", async (t) => {
  const { plugin } = await setup(t, {
    language: "zh-CN",
    stored: { "web:sp_dc": "opaque", "web:me": "listener" },
    route({ body }) {
      switch (body?.operationName) {
        case "browseAll":
          return response({ browseStart: { sections: page([{ sectionItems: page([
            browseCard("pod1", "Podcasts"),
            browseCard("book1", "Audiobooks"),
            browseCard("rock1", "Rock"),
            browseCard("pop1", "Pop"),
            browseCard("mood1", "Mood"),
          ]) }]) } });
        case "browsePage":
          if (body.variables.uri === "spotify:page:0JQ5DAqbMKFGaKcChsSgUO") {
            return response({ browse: {
              header: { title: { transformedLabel: "New Releases" } },
              sections: page([
                { uri: "spotify:section:nr1", data: { title: { transformedLabel: "New music" } }, sectionItems: page([tile(playlist)], 1) },
              ]),
            } });
          }
          return response({ browse: { header: { title: { transformedLabel: "Music" } }, sections: page([]) } });
        case "home":
          return response({ home: {
            greeting: { transformedLabel: "Good evening" },
            sectionContainer: { sections: page([
              { uri: "spotify:section:rad", data: { title: { transformedLabel: "Popular radio" } }, sectionItems: page([tile(playlist)], 1) },
            ]) },
          } });
        case "fetchPlaylist":
          return response({ playlistV2: {
            ...playlist,
            content: page([{ itemV2: wrap(song) }, { itemV2: wrap(tune) }], 2),
          } });
        case "searchArtists":
          return response({ searchV2: { artists: page([wrap(artist)]) } });
        case "searchTracks":
          return response({ searchV2: { tracksV2: page([{ item: wrap(song) }]) } });
        case "profileAttributes":
          return response({ me: { profile: { username: "listener", name: "Listener", avatar: { sources: [{ url: "av.jpg" }] } } } });
        case "libraryV3":
          return response({ me: { libraryV3: page([{ item: wrap(playlist) }], 1) } });
      }
    },
  });

  const cats = await plugin.browse({ page: "categories" });
  assert.deepEqual(cats.sections.map((s) => s.title), ["热门曲风与场景", "更多分类"]);
  assert.deepEqual(cats.sections[0].links.map((l) => l.title), ["Pop", "Mood", "Rock"]);
  assert.deepEqual(cats.sections[1].links.map((l) => l.title), ["Podcasts", "Audiobooks"]);

  const nr = await plugin.browse({ page: "new-releases" });
  assert.equal(nr.title, "新歌速递");
  assert.equal(nr.sections[0].playlists[0].id, "list1");

  const sts = await plugin.stations();
  assert.equal(sts.length, 1);
  assert.equal(sts[0].id, "list1");
  const batch = await plugin.stationNext({ id: "list1" });
  assert.deepEqual(batch.map((tr) => tr.id), ["song1"]);

  const sugs = await plugin.suggest({ query: "sample" });
  assert.deepEqual(sugs, ["Sample Artist", "Sample Song"]);
  assert.deepEqual(await plugin.suggest({ query: "   " }), []);

  const me = await plugin.browse({ page: "me" });
  assert.equal(me.title, "Listener");
  assert.equal(me.imageUrl, "av.jpg");
  assert.equal(me.sections[0].playlists[0].id, "list1");
});
