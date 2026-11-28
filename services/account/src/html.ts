// The pages people see: sign in, your account, the client sign-in, and an error. Server-rendered
// HTML; the one script is COPY_JS below (served at /copy.js, no inline script anywhere), for the
// copy buttons on the account page.

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // same-origin, not no-referrer: under no-referrer Fetch's "append a request `Origin` header"
  // sends `Origin: null` with our own form posts, which the same-origin check refuses. Once #180
  // added that check to the sign-in form, no one could sign in in a browser (PR #228). Other sites
  // still get no referrer.
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // form-action allows https: because the sign-in form's redirect goes to the person's own
  // authorization server.
  // script-src 'self' admits only /copy.js: no inline script, no other origin.
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'; base-uri 'none'",
};

/** The copy buttons: each copies the text of the element its data-copy names, without showing a
 *  hidden password, and says so for a moment. Buttons are hidden until this runs. */
export const COPY_JS = `for (const b of document.querySelectorAll("button[data-copy]")) {
  b.hidden = false;
  b.addEventListener("click", async () => {
    const el = document.getElementById(b.dataset.copy);
    if (!el) return;
    try {
      await navigator.clipboard.writeText(el.textContent.trim());
      b.textContent = "Copied";
    } catch {
      b.textContent = "Copy failed";
    }
    setTimeout(() => { b.textContent = "Copy"; }, 1500);
  });
}
`;

const copyButton = (target: string, what: string) =>
  `<button type="button" class="copy" data-copy="${escapeHtml(target)}" aria-label="Copy ${escapeHtml(what)}" hidden>Copy</button>`;

const STYLE = `
  :root { color-scheme: dark; --bg: #0d1117; --card: #161b22; --line: #30363d; --fg: #e6edf3; --dim: #8b949e; --gold: #e3b341; --ice: #79c0ff; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: radial-gradient(1200px 600px at 50% -10%, #1f2a3a 0%, var(--bg) 60%); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(30rem, 92vw); background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 2rem; box-shadow: 0 20px 60px #0008; }
  h1 { margin: 0 0 .25rem; font: 600 1.6rem/1.2 Georgia, "Times New Roman", serif; letter-spacing: .02em; color: var(--gold); }
  p { margin: .5rem 0; color: var(--dim); }
  label { display: block; margin: 1.25rem 0 .4rem; font-size: .9rem; color: var(--dim); }
  input[type="checkbox"] { width: auto; margin-right: .5rem; }
  input { width: 100%; padding: .7rem .8rem; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); font-size: 1rem; }
  button { margin-top: 1rem; width: 100%; padding: .75rem; border: 0; border-radius: 8px; background: var(--ice); color: #04121f; font-weight: 600; font-size: 1rem; cursor: pointer; }
  dl { margin: 1.25rem 0 0; display: grid; grid-template-columns: auto 1fr; gap: .6rem 1rem; }
  dt { color: var(--dim); }
  dd { margin: 0; font-family: ui-monospace, "SF Mono", Menlo, monospace; word-break: break-all; }
  .secret { font-size: 1.15rem; color: var(--gold); user-select: all; }
  .note { margin-top: 1.25rem; padding: .75rem .9rem; border-left: 3px solid var(--gold); background: #e3b3410f; color: var(--fg); font-size: .92rem; }
  button.quiet { background: transparent; color: var(--dim); border: 1px solid var(--line); }
  .row { display: flex; gap: .75rem; }
  .row form { flex: 1; }
  details { margin-top: .25rem; }
  dd.copyable { display: flex; align-items: flex-start; gap: .6rem; justify-content: space-between; }
  button.copy { margin: 0; width: auto; flex: none; padding: .2rem .6rem; font-size: .8rem; font-weight: 500; background: transparent; color: var(--ice); border: 1px solid var(--line); border-radius: 6px; }
  button.copy:hover { border-color: var(--ice); }
  summary { cursor: pointer; color: var(--ice); }
  a { color: var(--ice); }
  small { color: var(--dim); }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>`;
}

/** The public guide: how to play, what is published and how to delete it. */
export const BETA_GUIDE = "https://github.com/artivus-labs/wrathplus/blob/main/docs/BETA.md";

/** What playing publishes, in one plain line, on the sign-in and account pages. */
const DISCLOSURE = `<p><small>Private by default: ATProto verifies your identity; we keep your identity-to-game-account link and gameplay data privately on the server. Other players can still see you in game. Opting in publishes your characters and their level and achievement milestones as public records in your own ATProto repository, potentially usable by public leaderboards. Existing public copies cannot be recalled. <a href="${BETA_GUIDE}#what-is-published" rel="noopener">What is published</a></small></p>`;

const hidden = (name: string, value: string) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;

/** Sign in. `next` is where to continue afterwards (only the client sign-in uses it). */
export function homePage(next?: string, intro?: string): string {
  return page(
    "WrathPlus beta: sign in",
    `<h1>WrathPlus</h1>
<p>${escapeHtml(intro ?? "Open beta realm. Sign in with your Bluesky / ATProto account to get your game account.")}</p>
<form method="post" action="/oauth/login">
  <label for="handle">Your handle</label>
  <input id="handle" name="handle" placeholder="alice.bsky.social" autocomplete="username" autocapitalize="none" spellcheck="false" required>
  ${next ? hidden("next", next) : ""}
  <label><input type="checkbox" name="publish" value="yes">Publish my characters and milestones publicly (optional)</label>
  <button type="submit">Sign in</button>
</form>
${DISCLOSURE}
<p><small>Agents: <code>POST /api/agent/login</code> with your handle and an app password. <a href="${BETA_GUIDE}#agents" rel="noopener">Beta guide</a></small></p>`,
  );
}

export interface AccountView {
  handle: string;
  account: string;
  password: string;
  realm: string;
  csrf: string;
  notice?: string;
  publishing: boolean;
}

export function accountPage(v: AccountView): string {
  return page(
    "WrathPlus beta: your account",
    `<h1>@${escapeHtml(v.handle)}</h1>
<p>Your game account on the beta realm.</p>
${v.notice ? `<div class="note">${escapeHtml(v.notice)}</div>` : ""}
<dl>
  <dt>Account</dt><dd class="copyable"><span id="account">${escapeHtml(v.account)}</span>${copyButton("account", "account name")}</dd>
  <dt>Password</dt><dd class="copyable"><details><summary>Show</summary><span class="secret" id="password">${escapeHtml(v.password)}</span></details>${copyButton("password", "password")}</dd>
  <dt>Realm</dt><dd class="copyable"><span id="realm">${escapeHtml(v.realm)}</span>${copyButton("realm", "realm address")}</dd>
</dl>
<script src="/copy.js" defer></script>
<p><small>Passwords are not case-sensitive in game. <a href="${BETA_GUIDE}" rel="noopener">How to play</a></small></p>
${DISCLOSURE}
<p><strong>Public records: ${v.publishing ? "enabled" : "disabled"}</strong></p>
${v.publishing ? `<form method="post" action="/account/privacy">${hidden("csrf", v.csrf)}<button class="quiet" type="submit">Stop public publishing</button></form>` : `<form method="post" action="/oauth/login">${hidden("handle", v.handle)}${hidden("publish", "yes")}<button class="quiet" type="submit">Enable public records with ATProto</button></form>`}
<p><small>Disabling stops future writes and automatic recreation, but does not delete records already published or copies made by others.</small></p>
<div class="row">
  <form method="post" action="/account/reset">${hidden("csrf", v.csrf)}<button type="submit">Reset password</button></form>
  <form method="post" action="/logout">${hidden("csrf", v.csrf)}<button class="quiet" type="submit">Sign out</button></form>
</div>`,
  );
}

export function clientConfirmPage(handle: string, fields: Record<string, string>, csrf: string): string {
  const all = Object.entries({ ...fields, csrf })
    .map(([k, val]) => hidden(k, val))
    .join("");
  return page(
    "WrathPlus beta: sign in the client",
    `<h1>Sign in the client</h1>
<p>Sign in WrathPlus client as <strong>@${escapeHtml(handle)}</strong>?</p>
<p><small>The client on this computer receives your game account and password. Continue only if you just started a sign-in from the WrathPlus client or launcher.</small></p>
<div class="row">
  <form method="post" action="/client/approve">${all}${hidden("decision", "approve")}<button type="submit">Sign in</button></form>
  <form method="post" action="/client/approve">${all}${hidden("decision", "deny")}<button class="quiet" type="submit">Cancel</button></form>
</div>
<p><small>Not @${escapeHtml(handle)}? <a href="/">Sign out</a> first.</small></p>`,
  );
}

/**
 * Hands the browser to the client's loopback listener. A meta refresh rather than a redirect from
 * the form's POST: CSP form-action would otherwise have to allow http://127.0.0.1:* and [::1].
 */
export function clientHandoffPage(url: string, approved: boolean): string {
  const u = escapeHtml(url);
  return page(
    "WrathPlus beta: back to the client",
    `<meta http-equiv="refresh" content="0;url=${u}">
<h1>${approved ? "Signed in" : "Cancelled"}</h1>
<p>${approved ? "Returning to the WrathPlus client. You can close this tab." : "The client was not signed in."}</p>
<p><a href="${u}">Continue to the client</a></p>`,
  );
}

export function errorPage(message: string): string {
  return page("WrathPlus beta: sign-in failed", `<h1>Sign-in failed</h1><p>${escapeHtml(message)}</p><p><a href="/">Back</a></p>`);
}
