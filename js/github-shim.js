/*
  github-shim.js: lets the "Track my BEAST (Access)" page run on GitHub Pages,
  with its data in a PRIVATE GitHub repository.

  The page calls window.claude.use("db") and window.claude.use("user"), the
  claude.ai artifact APIs. This file supplies the same calls on top of the
  GitHub REST API, signed in with each person's own fine-grained GitHub token
  (limited to the data repo). There is no server: the browser talks to
  api.github.com directly.

  Data repo layout (js/github-config.js says which repo):
    grants/<id>.json         one file per board entry
    activity/YYYY-MM.json    the activity log, one file per month (array)
    roster/meta.json, roster/part-N.json   AD roster (Push-RosterToGitHub.ps1)
    users/gh_<login>.json    { login, name, adKey? }: who each GitHub user is
    config/admins.json       { owner: "<github login>", editors: ["<login>", ...] }

  Person ids: "ad_<AD key>" once someone has picked themselves from the AD list
  (same ids the page already uses for colleagues), otherwise "gh_<github login>".

  Limits worth knowing:
  - Anyone whose token can write to the data repo can change any file. The
    owner/Editor-only buttons are enforced by this page, not by GitHub. Every
    change is a commit under the person's own GitHub account, so the repo's
    history shows exactly who changed what.
  - Other people's changes appear within pollSeconds (default 20), not instantly.
*/
(function () {
  "use strict";

  const G = window.BEAST_GITHUB || {};
  const configured = !!(G.owner && G.repo && !/PASTE/.test(G.owner + G.repo));
  const API = "https://api.github.com";
  const R = "/repos/" + encodeURIComponent(G.owner || "") + "/" + encodeURIComponent(G.repo || "");
  const BRANCH = G.branch || "main";
  const POLL = Math.max(10, Number(G.pollSeconds) || 20) * 1000;
  const TOKEN_KEY = "beast-github-token";
  const REPICK_KEY = "beast-repick-self";

  let token = sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (d) => JSON.parse(JSON.stringify(d === undefined ? null : d));
  const encPath = (p) => p.split("/").map(encodeURIComponent).join("/");

  // ---------- base64 <-> UTF-8 ----------
  function fromB64(b64) {
    const bin = atob(String(b64 || "").replace(/\s/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function toB64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // ---------- GitHub REST ----------
  function gh(path, opts) {
    opts = opts || {};
    const headers = Object.assign({
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
    }, opts.headers || {});
    return fetch(API + path, {
      method: opts.method || "GET",
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: "no-store",
    });
  }
  async function httpError(r) {
    let msg = "";
    try { msg = (await r.json()).message || ""; } catch (e) { /* no body */ }
    const err = new Error("GitHub said " + r.status + (msg ? ": " + msg : ""));
    err.status = r.status;
    return err;
  }
  function tokenRejected() {
    if (!signedIn) return; // during sign-in the session loop handles a bad token itself
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
    location.reload();
  }

  // ---------- repo snapshot (tree + cached file contents) ----------
  let etag = null;
  let tree = new Map();          // path -> blob sha
  let treeLoaded = false;
  const blobs = new Map();       // sha -> parsed JSON (null if unreadable)

  async function loadTree(force) {
    const headers = {};
    if (etag && !force) headers["If-None-Match"] = etag;
    const r = await gh(R + "/git/trees/" + encodeURIComponent(BRANCH) + "?recursive=1", { headers });
    if (r.status === 304) return false;
    if (r.status === 401) { tokenRejected(); return false; }
    if (r.status === 409) { tree = new Map(); treeLoaded = true; return true; } // empty repo
    if (!r.ok) throw await httpError(r);
    etag = r.headers.get("ETag");
    const j = await r.json();
    tree = new Map((j.tree || []).filter((t) => t.type === "blob").map((t) => [t.path, t.sha]));
    treeLoaded = true;
    return true;
  }
  async function readBlob(sha) {
    if (blobs.has(sha)) return blobs.get(sha);
    const r = await gh(R + "/git/blobs/" + sha);
    if (r.status === 401) { tokenRejected(); return null; }
    if (!r.ok) throw await httpError(r);
    let v = null;
    try { v = JSON.parse(fromB64((await r.json()).content)); } catch (e) { v = null; }
    blobs.set(sha, v);
    return v;
  }
  const readPath = (path) => { const sha = tree.get(path); return sha ? readBlob(sha) : Promise.resolve(null); };

  // ---------- live queries (polling) ----------
  const listeners = new Set();
  const makeSnap = (pairs) => ({
    docs: pairs.map(([id, d]) => ({ id, exists: true, data: () => clean(d) })),
    metadata: { fromCache: false },
  });
  async function snapshotFor(l) {
    if (l.name === "activity") {
      const months = [...tree.keys()].filter((p) => /^activity\/\d{4}-\d{2}\.json$/.test(p)).sort().reverse();
      let rows = [];
      for (const p of months) {
        const arr = await readPath(p);
        if (Array.isArray(arr)) rows = rows.concat(arr.filter((x) => x && typeof x === "object" && x.id));
        if (l.limit && rows.length >= l.limit) break;
      }
      rows.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
      if (l.limit) rows = rows.slice(0, l.limit);
      return makeSnap(rows.map((x) => { const d = Object.assign({}, x); delete d.id; return [x.id, d]; }));
    }
    const pre = l.name + "/";
    const paths = [...tree.keys()].filter((p) => p.startsWith(pre) && p.endsWith(".json") && !p.slice(pre.length).includes("/"));
    const docs = await Promise.all(paths.map(async (p) => [p.slice(pre.length, -5), await readPath(p)]));
    return makeSnap(docs.filter(([, d]) => d && typeof d === "object"));
  }
  async function emit(l) {
    try { l.cb(await snapshotFor(l)); } catch (e) { if (l.err) l.err(e); }
  }

  let busy = null, again = false;
  function refresh(force) {
    if (busy) { again = again || !!force; return busy; }
    busy = (async () => {
      try {
        const changed = await loadTree(force);
        if (changed || force) for (const l of listeners) await emit(l);
      } catch (e) {
        for (const l of listeners) if (l.err) l.err(e);
      }
    })().finally(() => {
      busy = null;
      if (again) { again = false; refresh(true); }
    });
    return busy;
  }
  let pollTimer = null;
  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => { refresh(false).finally(schedulePoll); }, document.hidden ? POLL * 6 : POLL);
  }
  let signedIn = false; // no GitHub calls from polling until the token has been checked
  document.addEventListener("visibilitychange", () => { if (signedIn && !document.hidden) { refresh(false); schedulePoll(); } });

  // ---------- writes (read the latest file, change it, save with its sha; retry if someone else saved first) ----------
  async function getFile(path) {
    const r = await gh(R + "/contents/" + encPath(path) + "?ref=" + encodeURIComponent(BRANCH));
    if (r.status === 404) return { sha: null, data: null };
    if (r.status === 401) { tokenRejected(); throw new Error("signed out"); }
    if (!r.ok) throw await httpError(r);
    const j = await r.json();
    let data = null;
    try { data = JSON.parse(fromB64(j.content)); } catch (e) { data = null; }
    return { sha: j.sha, data };
  }
  async function mutate(path, change, message) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const cur = await getFile(path);
      const next = change(cur.data);
      let r;
      if (next === undefined) {
        if (!cur.sha) return;
        r = await gh(R + "/contents/" + encPath(path), { method: "DELETE", body: { message, sha: cur.sha, branch: BRANCH } });
      } else {
        const body = { message, content: toB64(JSON.stringify(next, null, 2) + "\n"), branch: BRANCH };
        if (cur.sha) body.sha = cur.sha;
        r = await gh(R + "/contents/" + encPath(path), { method: "PUT", body });
      }
      if (r.ok) { refresh(true); return; }
      if (r.status === 401) { tokenRejected(); return; }
      if (r.status === 409 || r.status === 422) { await sleep(300 + Math.random() * 900); continue; }
      throw await httpError(r);
    }
    throw new Error("Someone else saved at the same moment. Try again.");
  }

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  function docRef(coll, id) {
    const path = coll + "/" + id + ".json";
    return {
      id,
      set: (d, o) => mutate(path, (cur) => (o && o.merge && cur ? Object.assign({}, cur, clean(d)) : clean(d)), "BEAST tracker: save " + coll + "/" + id),
      update: (d) => mutate(path, (cur) => {
        if (!cur) throw new Error("That entry no longer exists.");
        return Object.assign({}, cur, clean(d));
      }, "BEAST tracker: update " + coll + "/" + id),
      delete: () => mutate(path, () => undefined, "BEAST tracker: remove " + coll + "/" + id),
      get: async () => {
        if (!treeLoaded) await refresh(true);
        const d = await readPath(path);
        return { id, exists: !!d, data: () => (d ? clean(d) : undefined) };
      },
    };
  }
  function collection(name) {
    const q = {
      _limit: 0,
      where: () => q,
      orderBy: () => q,
      limit: (n) => { q._limit = n; return q; },
      onSnapshot: (cb, err) => {
        const l = { name, limit: q._limit, cb, err };
        listeners.add(l);
        if (treeLoaded) emit(l); else refresh(true);
        return () => listeners.delete(l);
      },
      add: async (d) => {
        const id = newId();
        if (name !== "activity") { await docRef(name, id).set(d); return { id }; }
        const row = Object.assign({ id }, clean(d));
        const month = String(row.at || new Date().toISOString()).slice(0, 7);
        await mutate("activity/" + month + ".json", (cur) => (Array.isArray(cur) ? cur : []).concat([row]), "BEAST tracker: log activity");
        return { id };
      },
      doc: (id) => docRef(name, id),
    };
    return q;
  }

  // ---------- sign-in screens ----------
  let gate = null, gateBody = null;
  function onDom(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn, { once: true });
    else fn();
  }
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else if (k === "text") e.textContent = v;
      else e.setAttribute(k, v);
    }
    for (const kid of kids) if (kid) e.append(kid);
    return e;
  }
  const BTN = "font:600 15px 'IBM Plex Sans',system-ui,sans-serif;background:#2f5d8a;color:#fff;border:0;border-radius:10px;padding:12px 20px;cursor:pointer;min-height:44px";
  const INPUT = "font:15px 'IBM Plex Sans',system-ui,sans-serif;width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #c3cfd6;border-radius:8px;min-height:44px";
  function showGate(...content) {
    onDom(() => {
      if (!gate) {
        gateBody = h("div", { style: "background:#fff;border:1px solid #d5dee3;border-radius:14px;max-width:480px;width:100%;padding:28px;box-shadow:0 8px 30px rgba(21,33,43,.08)" });
        gate = h("div", {
          id: "beast-gate", role: "dialog", "aria-modal": "true", "aria-labelledby": "beast-gate-h",
          style: "position:fixed;inset:0;z-index:2147483000;background:#eef2f4;display:flex;align-items:center;justify-content:center;padding:24px;overflow:auto;font:15px/1.5 'IBM Plex Sans',system-ui,sans-serif;color:#15212b",
        }, gateBody);
        document.body.appendChild(gate);
      }
      gate.hidden = false;
      gateBody.replaceChildren(h("h1", { id: "beast-gate-h", style: "font:800 22px/1.2 Archivo,system-ui,sans-serif;margin:0 0 10px", text: "Track my BEAST (Access)" }), ...content);
    });
  }
  const hideGate = () => onDom(() => { if (gate) gate.hidden = true; });
  const para = (text, extra) => h("p", { style: "margin:0 0 14px;color:#4a5a66;" + (extra || ""), text });

  function tokenScreen(problem) {
    return new Promise((resolve) => {
      const url = "https://github.com/settings/personal-access-tokens/new"
        + "?name=" + encodeURIComponent("Track my BEAST (Access)")
        + "&description=" + encodeURIComponent("Lets the BEAST tracker page read and save entries in " + G.repo)
        + "&target_name=" + encodeURIComponent(G.owner)
        + "&expires_in=366&contents=write";
      const input = h("input", { id: "beast-token", type: "password", autocomplete: "off", spellcheck: "false", placeholder: "github_pat_...", style: INPUT, "aria-label": "GitHub token" });
      const remember = h("input", { id: "beast-remember", type: "checkbox", style: "width:18px;height:18px;min-height:0;margin:0;padding:0;flex:none" });
      const msg = para(problem || "", "color:#a3332b;" + (problem ? "" : "display:none"));
      const go = h("button", {
        type: "button", style: BTN, text: "Sign in",
        onclick: () => {
          const t = input.value.trim();
          if (!t) { input.focus(); return; }
          token = t;
          (remember.checked ? localStorage : sessionStorage).setItem(TOKEN_KEY, t);
          resolve();
        },
      });
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") go.click(); });
      showGate(
        para("Sign in with a GitHub token. You only need to do this once per computer if you tick Remember me."),
        h("ol", { style: "margin:0 0 16px;padding-left:20px;color:#4a5a66" },
          h("li", {}, h("a", { href: url, target: "_blank", rel: "noopener", style: "color:#2f5d8a;font-weight:600", text: "Create your token on GitHub" }),
            document.createTextNode(" (opens a new tab, already filled in).")),
          h("li", { text: "Under Repository access, choose Only select repositories and pick " + G.repo + "." }),
          h("li", { text: "Click Generate token, copy it, and paste it below. If GitHub says it needs approval, a Plexis GitHub admin approves it first." })),
        msg,
        h("label", { for: "beast-token", style: "display:block;font-weight:600;margin-bottom:6px", text: "Your GitHub token" }),
        input,
        h("label", { style: "display:flex;flex-direction:row;gap:8px;align-items:center;justify-content:flex-start;margin:12px 0 18px;color:#4a5a66;font-weight:400" }, remember, h("span", { text: "Remember me on this computer" })),
        go,
        para("The token stays in this browser and is only sent to GitHub.", "margin:14px 0 0;font-size:13px"));
      setTimeout(() => input.focus(), 50);
    });
  }

  function pickSelfScreen(roster, ghName, canWrite) {
    return new Promise((resolve) => {
      const list = h("div", { style: "display:grid;gap:6px;margin:10px 0 16px;max-height:260px;overflow:auto" });
      const input = h("input", { type: "search", placeholder: "Type your first or last name", style: INPUT, "aria-label": "Your name" });
      const draw = () => {
        const q = input.value.trim().toLowerCase();
        const hits = q.length < 2 ? [] : roster.filter((r) => r.n.toLowerCase().includes(q)).slice(0, 8);
        if (!hits.length) {
          list.replaceChildren(para(q.length < 2 ? "Type at least 2 letters of your name, then click it in the list." : "No match. Try just your last name.", "margin:0;font-size:14px"));
          return;
        }
        list.replaceChildren(...hits.map((r) => h("button", {
          type: "button",
          style: "text-align:left;font:15px 'IBM Plex Sans',system-ui,sans-serif;background:#f5f8f9;border:1px solid #d5dee3;border-radius:8px;padding:10px 12px;cursor:pointer;min-height:44px",
          text: r.n,
          onclick: () => resolve({ adKey: r.k, name: r.n }),
        })));
      };
      input.addEventListener("input", draw);
      input.value = ghName || "";
      showGate(
        para("One last step: find yourself in the Plexis directory so the board knows which entry is yours." + (canWrite ? "" : " (Your token is read-only, so this is remembered on this computer only.)")),
        input, list,
        h("button", {
          type: "button", style: "font:13px 'IBM Plex Sans',system-ui,sans-serif;background:none;color:#4a5a66;border:0;padding:6px 0;cursor:pointer;text-decoration:underline",
          text: "I'm not in the directory",
          onclick: () => { if (confirm("Continue without linking to the Plexis directory? Your GitHub name will show on the board instead. You can change this later with Change at the bottom of the page.")) resolve({ adKey: null, name: ghName || "" }); },
        }));
      draw();
      setTimeout(() => input.focus(), 50);
    });
  }

  function showAccountBar(name) {
    onDom(() => {
      const out = h("button", {
        type: "button", text: "Sign out",
        style: "font:600 13px 'IBM Plex Sans',system-ui,sans-serif;background:#eef2f4;color:#15212b;border:0;border-radius:999px;padding:6px 12px;cursor:pointer",
        onclick: () => { sessionStorage.removeItem(TOKEN_KEY); localStorage.removeItem(TOKEN_KEY); location.reload(); },
      });
      document.body.appendChild(h("div", {
        id: "beast-account",
        style: "position:fixed;right:12px;bottom:12px;z-index:2147482000;background:#fff;border:1px solid #d5dee3;border-radius:999px;padding:6px 8px 6px 14px;font:13px 'IBM Plex Sans',system-ui,sans-serif;color:#4a5a66;display:flex;gap:10px;align-items:center;box-shadow:0 2px 10px rgba(21,33,43,.08)",
      }, h("span", { text: "Signed in as " + name }), h("button", {
        type: "button", text: "Change", title: "Pick yourself from the Plexis directory again",
        style: "font:600 13px 'IBM Plex Sans',system-ui,sans-serif;background:none;color:#2f5d8a;border:0;padding:6px 4px;cursor:pointer",
        onclick: () => { sessionStorage.setItem(REPICK_KEY, "1"); location.reload(); },
      }), out));
    });
  }

  async function readRoster() {
    const meta = await readPath("roster/meta.json");
    const out = [];
    if (meta && Number.isInteger(meta.parts)) {
      for (let i = 0; i < meta.parts; i++) {
        const part = await readPath("roster/part-" + i + ".json");
        if (part && Array.isArray(part.items)) for (const r of part.items) if (r && typeof r.k === "string" && typeof r.n === "string") out.push({ k: r.k, n: r.n, e: typeof r.e === "string" ? r.e : "" });
      }
    }
    return out;
  }

  // ---------- session: resolves once signed in; the page waits behind the gate until then ----------
  const session = (async () => {
    if (!configured) {
      showGate(para("This page isn't connected to its data yet. The page owner needs to finish the GitHub setup (js/github-config.js)."));
      return new Promise(() => {});
    }
    let problem = "";
    for (;;) {
      if (!token) await tokenScreen(problem);
      showGate(para("Signing in…"));
      try {
        const [ru, rr] = await Promise.all([gh("/user"), gh(R)]);
        if (ru.status === 401 || rr.status === 401) throw Object.assign(new Error("That token didn't work. It may be mistyped, expired, or revoked."), { reset: true });
        if (rr.status === 404 || rr.status === 403) throw Object.assign(new Error("That token can't see " + G.repo + ". Check that you picked it under Repository access, and that a Plexis GitHub admin approved the token if asked."), { reset: true });
        if (!ru.ok) throw await httpError(ru);
        if (!rr.ok) throw await httpError(rr);
        const me = await ru.json();
        const repo = await rr.json();
        const canWrite = !!(repo.permissions && repo.permissions.push);
        signedIn = true;
        await refresh(true);
        schedulePoll();

        const login = String(me.login || "").toLowerCase();
        const profilePath = "users/gh_" + login + ".json";
        let profile = await readPath(profilePath);
        const localKey = "beast-self-" + login;
        if (!profile && localStorage.getItem(localKey)) { try { profile = JSON.parse(localStorage.getItem(localKey)); } catch (e) { profile = null; } }
        const roster = await readRoster();
        const repick = sessionStorage.getItem(REPICK_KEY) === "1";
        sessionStorage.removeItem(REPICK_KEY);
        if (!profile || !("adKey" in profile) || repick) {
          const oldId = profile ? (profile.adKey ? "ad_" + profile.adKey : "gh_" + login) : null;
          const pick = await pickSelfScreen(roster, me.name || "", canWrite);
          profile = { login, name: pick.name || me.name || login, adKey: pick.adKey };
          if (canWrite) {
            showGate(para("Saving…"));
            await docRef("users", "gh_" + login).set(profile);
            // Re-picked: carry this person's board entry over to the new id, unless one is already there.
            const newId = profile.adKey ? "ad_" + profile.adKey : "gh_" + login;
            if (oldId && oldId !== newId) {
              const oldEntry = await getFile("grants/" + oldId + ".json");
              const newEntry = await getFile("grants/" + newId + ".json");
              if (oldEntry.data && !newEntry.data) {
                await docRef("grants", newId).set(oldEntry.data);
                await docRef("grants", oldId).delete();
              }
            }
          } else localStorage.setItem(localKey, JSON.stringify(profile));
        }
        const ad = profile.adKey ? roster.find((r) => r.k === profile.adKey) : null;
        const admins = (await readPath("config/admins.json")) || {};
        hideGate();
        const name = (ad && ad.n) || profile.name || me.name || login;
        showAccountBar(name);
        return {
          myId: profile.adKey ? "ad_" + profile.adKey : "gh_" + login,
          name,
          email: (ad && ad.e) || String(me.email || ""),
          login,
          canWrite,
          owner: String(admins.owner || "").toLowerCase(),
          editors: (Array.isArray(admins.editors) ? admins.editors : []).map((x) => String(x).toLowerCase()),
        };
      } catch (e) {
        if (e && e.reset) { sessionStorage.removeItem(TOKEN_KEY); localStorage.removeItem(TOKEN_KEY); token = ""; }
        problem = (e && e.message) || "Sign-in failed.";
        if (token) { showGate(para(problem, "color:#a3332b"), h("button", { type: "button", style: BTN, text: "Try again", onclick: () => location.reload() })); return new Promise(() => {}); }
      }
    }
  })();

  // ---------- claude.use("user") / claude.use("db") ----------
  function makeUser(s) {
    return Object.freeze({
      id: async () => s.myId,
      me: async () => ({ name: s.name, email: s.email }),
      isOwner: async () => !!s.owner && s.login === s.owner,
      canEdit: async () => s.login === s.owner || s.editors.includes(s.login),
      can: async () => s.canWrite,
      search: async () => [],
      profiles: async (ids) => {
        const out = {};
        for (const id of [].concat(ids)) {
          if (typeof id !== "string" || !id) continue;
          let name = "";
          // users/<id>.json: GitHub users' own profiles, plus names the import kept for unmatched entries.
          const p = await readPath("users/" + id + ".json");
          name = (p && p.name) || (id.startsWith("gh_") ? id.slice(3) : "");
          out[id] = { id, name, avatarUrl: "" };
        }
        return out;
      },
    });
  }
  const db = Object.freeze({ collection, doc: (path) => { const i = path.indexOf("/"); return docRef(path.slice(0, i), path.slice(i + 1)); } });

  let ready = null;
  const api = {
    use(name) {
      if (name !== "db" && name !== "user") return Promise.resolve(null);
      if (!ready) ready = session.then((s) => ({ db, user: makeUser(s) }));
      return ready.then((c) => c[name]);
    },
  };
  Object.defineProperty(window, "claude", { value: Object.freeze(api), writable: false, configurable: false });
})();
