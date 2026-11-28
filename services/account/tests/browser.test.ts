// A real browser signs in: headless Chromium loads the sign-in page from the app served on a local
// port, fills in a handle and submits the form, and the Origin the browser chose is what the
// same-origin check sees. #180 added that check to `/oauth/login` while the pages still sent
// `Referrer-Policy: no-referrer`, under which Fetch's "append a request `Origin` header" sends
// `Origin: null` with a form POST, so the browser's own sign-in was refused (PR #228). The old
// policy is put back on the responses here to show the test catches exactly that.
//
// Needs Chromium for playwright-core (`bunx playwright-core install --only-shell chromium`). CI
// installs it and fails if it is missing; locally the test is skipped with a note instead.

import { afterAll, describe, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright-core";
import { PAGE_HEADERS } from "../src/html.ts";
import { harness } from "./harness.ts";

const launched: Browser | Error = await chromium
  .launch({
    headless: true,
    // Nothing leaves the machine: every host but the test server fails to resolve, including the
    // fake authorization server the sign-in redirects to.
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  })
  .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));
if (launched instanceof Error) {
  if (process.env.CI) throw new Error(`browser test needs Chromium in CI: ${launched.message}`);
  console.warn(`skipping browser sign-in test: Chromium for playwright-core is not installed (${launched.message.split("\n")[0]})`);
}
const browser = launched instanceof Error ? undefined : launched;
afterAll(() => browser?.close());

/** Serve the app on 127.0.0.1 with `policy` as the pages' Referrer-Policy; sign in through the
 *  real form and report what the server saw and answered. */
async function browserSignIn(policy: string) {
  let h!: ReturnType<typeof harness>;
  const origins: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      if (req.method === "POST") origins.push(req.headers.get("origin"));
      const res = await h.handle(req, "127.0.0.1");
      if (!res.headers.has("referrer-policy")) return res;
      const headers = new Headers(res.headers);
      headers.set("referrer-policy", policy);
      return new Response(res.body, { status: res.status, headers });
    },
  });
  try {
    h = harness({ origin: server.url.origin });
    const page = await browser!.newPage();
    try {
      await page.goto(`${server.url.origin}/`);
      await page.fill("#handle", "alice.bsky.social");
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/oauth/login"),
        page.click("button[type=submit]"),
      ]);
      const location = res.headers()["location"];
      const body = location ? "" : await res.text();
      console.log(`Referrer-Policy ${policy}: browser sent Origin ${JSON.stringify(origins[0])} -> ${res.status()}${location ? ` to ${location}` : ""}${body.includes("Request from another site refused.") ? ` "Request from another site refused."` : ""}; authorize calls: ${h.authorized.length}`);
      return { origin: origins[0], status: res.status(), location, body, authorized: h.authorized };
    } finally {
      await page.close();
    }
  } finally {
    server.stop(true);
  }
}

describe.skipIf(!browser)("browser sign-in", () => {
  test("with the pages' Referrer-Policy the sign-in form reaches OAuth authorization", async () => {
    const r = await browserSignIn(PAGE_HEADERS["referrer-policy"]);
    expect(r.status).toBe(303);
    expect(r.location).toBe("https://auth.example.com/authorize");
    expect(r.authorized.map((a) => a.handle)).toEqual(["alice.bsky.social"]);
  });

  test("under the old no-referrer policy the same submission was refused (the #180 regression)", async () => {
    const r = await browserSignIn("no-referrer");
    expect(r.origin).toBe("null");
    expect(r.status).toBe(403);
    expect(r.body).toContain("Request from another site refused.");
    expect(r.authorized).toEqual([]);
  });
});
