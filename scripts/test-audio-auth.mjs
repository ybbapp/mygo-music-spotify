import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("../index.js", import.meta.url), "utf8");
const { signIn, waitForAudio } = await import(
  "data:text/javascript;base64," + Buffer.from(source + "\nexport { waitForAudio };").toString("base64")
);

test("audio errors retry once without requesting new pairing", async (t) => {
  const failed = { ready: false, auth: { state: "error", error: "Spotify returned HTTP 503" } };
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options?.method === "POST") posts.push(new URL(url).pathname + new URL(url).search);
    return Response.json(failed);
  });
  const prompts = t.mock.fn();
  globalThis.host = { signInPrompt: prompts };
  t.after(() => {
    delete globalThis.host;
  });

  await assert.rejects(waitForAudio(failed), { message: failed.auth.error });
  assert.deepEqual(posts, ["/auth/start"]);
  assert.equal(prompts.mock.callCount(), 0);
});

for (const state of ["error", "signed_out"]) {
  test(`Web API sign-in reconnects a helper in ${state}`, async (t) => {
    const storage = new Map();
    let redirect;
    const prompts = t.mock.fn();
    const opened = [];
    globalThis.host = {
      setting: () => "spotify-client",
      storage,
      signInPrompt: prompts,
      waitForRedirect: () => new Promise((resolve) => { redirect = resolve; }),
      openURL: (url) => {
        opened.push(url);
        const params = new URL(url).searchParams;
        if (params.has("state")) redirect({ state: params.get("state"), code: "code" });
      },
    };
    t.after(() => {
      delete globalThis.host;
    });
    const posts = [];
    const pairing = "https://accounts.spotify.com/pair";
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const { pathname, search } = new URL(url);
      switch (pathname) {
        case "/api/token":
          return Response.json({ access_token: "web-token", expires_in: 3600 });
        case "/v1/me":
          return Response.json({ id: "listener" });
        case "/health":
          return Response.json({ ready: false, auth: { state } });
        case "/auth/start":
          if (options?.method === "POST") posts.push(pathname + search);
          return Response.json({ ready: false, auth: { state: "login_required", url: pairing } });
        default:
          throw new Error(`Unexpected request to ${pathname}`);
      }
    });

    assert.equal((await signIn()).id, "listener");
    assert.deepEqual(posts, ["/auth/start"]);
    assert.equal(prompts.mock.callCount(), 2);
    assert.equal(opened.at(-1), pairing);
  });
}
