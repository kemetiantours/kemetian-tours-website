/* Kemetian Quotation – website version.
   Replaces claude.ai's page capabilities (db, user, assets, downloads) with
   Supabase, behind a username/password login. Claude chat, Gmail and web
   search are not available on the website (they only exist inside claude.ai). */
(() => {
  const SB_URL = "https://mqqiagwjvyzllimhmrvx.supabase.co";
  const SB_KEY = "sb_publishable_NLpdt0jBwLPNUgruB_aNLg_7P1sWEkT";
  const DOMAIN = "team.kemetiantours.com";
  const sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
  window.KQ_SB = sb;
  window.KQ_IMG = id => `${SB_URL}/storage/v1/object/public/images/${encodeURIComponent(id)}`;

  let me = null; // { id, username, role }
  let resolveReady; const ready = new Promise(r => { resolveReady = r; });

  /* ---------- login overlay ---------- */
  const css = `
  #kq-login{position:fixed;inset:0;z-index:1000;background:#0f1a30;display:grid;place-items:center;padding:20px;font-family:"IBM Plex Sans",system-ui,sans-serif}
  #kq-login form{background:#fff;color:#121c2e;border-radius:14px;padding:28px 24px;width:min(360px,100%);display:grid;gap:12px;box-shadow:0 20px 60px rgba(0,0,0,.35)}
  #kq-login h1{margin:0;font-family:"Source Serif 4",Georgia,serif;font-size:24px}
  #kq-login h1 small{display:block;font:600 12px "IBM Plex Sans",sans-serif;color:#b8901f;letter-spacing:.5px;margin-top:2px}
  #kq-login label{display:grid;gap:4px;font-size:13px;color:#5b6577}
  #kq-login input{font:16px inherit;padding:11px 12px;border:1px solid #d4d8df;border-radius:8px;color:#121c2e;background:#fff}
  #kq-login button{font:600 15px inherit;padding:12px;border:0;border-radius:8px;background:#1b3466;color:#fff;cursor:pointer;min-height:44px}
  #kq-login button:disabled{opacity:.6}
  #kq-login .err{color:#b3261e;font-size:13px;min-height:1em;margin:0}
  .kq-acct{display:flex;gap:6px;align-items:center;font-size:12px}
  .kq-acct button{font:12px inherit;background:none;border:1px solid var(--line,#d4d8df);color:var(--muted,#5b6577);border-radius:6px;padding:4px 8px;cursor:pointer}
  #kq-pw{position:fixed;inset:0;z-index:1001;background:rgba(0,0,0,.5);display:grid;place-items:center;padding:20px}
  #kq-pw form{background:var(--surface,#fff);color:var(--ink,#121c2e);border-radius:12px;padding:22px;width:min(340px,100%);display:grid;gap:10px}
  #kq-pw input{font-size:16px;padding:10px;border:1px solid var(--line,#d4d8df);border-radius:8px;background:var(--bg,#fff);color:inherit}
  #kq-pw .row{display:flex;gap:8px;justify-content:flex-end}
  #kq-pw button{padding:9px 14px;border-radius:8px;border:1px solid var(--line,#d4d8df);background:none;color:inherit;cursor:pointer}
  #kq-pw button.p{background:#1b3466;color:#fff;border:0}`;
  const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);

  function showLogin(msg) {
    let box = document.getElementById("kq-login");
    if (!box) {
      box = document.createElement("div"); box.id = "kq-login";
      box.innerHTML = `<form autocomplete="on"><h1>Kemetian<small>Quotation · team sign-in</small></h1>
        <label>Username<input id="kq-u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
        <label>Password<input id="kq-p" name="password" type="password" autocomplete="current-password" required></label>
        <p class="err" id="kq-err"></p><button type="submit">Sign in</button></form>`;
      document.body.appendChild(box);
      box.querySelector("form").addEventListener("submit", async e => {
        e.preventDefault();
        const btn = box.querySelector("button"), err = box.querySelector("#kq-err");
        const u = box.querySelector("#kq-u").value.trim().toLowerCase(), p = box.querySelector("#kq-p").value;
        btn.disabled = true; btn.textContent = "Signing in…"; err.textContent = "";
        const { error } = await sb.auth.signInWithPassword({ email: u.includes("@") ? u : `${u}@${DOMAIN}`, password: p });
        btn.disabled = false; btn.textContent = "Sign in";
        if (error) { err.textContent = /invalid/i.test(error.message) ? "Wrong username or password." : error.message; return; }
        await afterLogin();
      });
    }
    box.querySelector("#kq-err").textContent = msg || "";
    box.hidden = false;
  }

  async function afterLogin() {
    const { data: { user } } = await sb.auth.getUser();
    if (!user) return showLogin();
    const { data: prof } = await sb.from("profiles").select("username, role").eq("user_id", user.id).maybeSingle();
    if (!prof) { await sb.auth.signOut(); return showLogin("This account has no access to the tool."); }
    me = { id: user.id, username: prof.username, role: prof.role };
    const box = document.getElementById("kq-login"); if (box) box.hidden = true;
    addAccountBar();
    resolveReady();
  }

  function addAccountBar() {
    const head = document.querySelector("header.top"); if (!head || document.querySelector(".kq-acct")) return;
    const d = document.createElement("div"); d.className = "kq-acct";
    d.innerHTML = `<span></span><button type="button" data-k="pw">Password</button><button type="button" data-k="out">Sign out</button>`;
    d.querySelector("span").textContent = me.username;
    d.addEventListener("click", async e => {
      const k = e.target?.dataset?.k;
      if (k === "out") { await sb.auth.signOut(); location.reload(); }
      if (k === "pw") changePw();
    });
    head.appendChild(d);
    if (me.role === "admin") offerImport(d);
  }

  // Shown to the admin only while the website database is still empty.
  async function offerImport(bar) {
    const { count } = await sb.from("docs").select("id", { count: "exact", head: true });
    if (count) return;
    const b = document.createElement("button"); b.type = "button"; b.textContent = "Import data";
    const f = document.createElement("input"); f.type = "file"; f.accept = ".json,application/json"; f.hidden = true;
    b.onclick = () => f.click();
    f.onchange = async () => {
      if (!f.files[0]) return;
      b.disabled = true;
      try {
        const n = await window.KQ_import(f.files[0], (i, t) => { b.textContent = `Importing ${i}/${t}…`; });
        b.textContent = `Imported ${n} ✓`; setTimeout(() => location.reload(), 1200);
      } catch (e) { b.disabled = false; b.textContent = "Import failed – try again"; console.error(e); alert("Import failed: " + (e.message || e)); }
    };
    bar.prepend(b, f);
  }

  function changePw() {
    const w = document.createElement("div"); w.id = "kq-pw";
    w.innerHTML = `<form><b>Change your password</b><input type="password" id="kq-np" placeholder="New password (8+ characters)" autocomplete="new-password" minlength="8" required><span id="kq-pm" style="font-size:13px"></span><div class="row"><button type="button" data-c>Cancel</button><button class="p">Save</button></div></form>`;
    document.body.appendChild(w);
    w.querySelector("[data-c]").onclick = () => w.remove();
    w.querySelector("form").addEventListener("submit", async e => {
      e.preventDefault();
      const { error } = await sb.auth.updateUser({ password: w.querySelector("#kq-np").value });
      w.querySelector("#kq-pm").textContent = error ? error.message : "Saved ✓";
      if (!error) setTimeout(() => w.remove(), 900);
    });
  }

  /* ---------- db: Firestore-like API over the "docs" table ---------- */
  const cache = {}, listeners = {}, docListeners = {};
  const snapOf = rows => ({ docs: rows.map(r => ({ id: r.id, exists: true, data: () => r.data })) });
  async function load(col) {
    const out = []; let from = 0;
    for (;;) {
      const { data, error } = await sb.from("docs").select("id, data").eq("col", col).order("id").range(from, from + 999);
      if (error) throw error; out.push(...data); if (data.length < 1000) break; from += 1000;
    }
    cache[col] = out; emit(col);
  }
  function emit(col) {
    const rows = cache[col] || [];
    (listeners[col] || []).forEach(l => { try { l.cb(snapOf(rows)); } catch (e) { console.error(e); } });
    Object.entries(docListeners).forEach(([path, ls]) => {
      const [c, id] = path.split("/"); if (c !== col) return;
      const r = rows.find(x => x.id === id);
      ls.forEach(l => { try { l.cb({ id, exists: !!r, data: () => (r ? r.data : undefined) }); } catch (e) { console.error(e); } });
    });
  }
  const pending = {};
  function refresh(col) { clearTimeout(pending[col]); pending[col] = setTimeout(() => load(col).catch(() => {}), 250); }
  function watch(col, onErr) {
    if (cache[col]) return Promise.resolve();
    cache[col] = cache[col] || null;
    return load(col).catch(e => onErr && onErr(e));
  }
  const split = p => { const i = p.lastIndexOf("/"); return [p.slice(0, i), p.slice(i + 1)]; };
  const clean = o => JSON.parse(JSON.stringify(o ?? {}));
  const db = {
    collection: col => ({
      onSnapshot(cb, onErr) {
        (listeners[col] ||= []).push({ cb });
        if (cache[col]) cb(snapOf(cache[col])); else watch(col, onErr);
        return () => { listeners[col] = (listeners[col] || []).filter(l => l.cb !== cb); };
      }
    }),
    doc: path => {
      const [col, id] = split(path);
      return {
        onSnapshot(cb, onErr) {
          (docListeners[path] ||= []).push({ cb });
          if (cache[col]) emit(col); else watch(col, onErr);
          return () => { docListeners[path] = docListeners[path].filter(l => l.cb !== cb); };
        },
        async get() { const { data } = await sb.from("docs").select("data").eq("col", col).eq("id", id).maybeSingle(); return { id, exists: !!data, data: () => data?.data }; },
        async set(data) {
          const { error } = await sb.from("docs").upsert({ col, id, data: clean(data) }); if (error) throw error;
          upsertLocal(col, id, clean(data));
        },
        async update(patch) {
          const { data: cur, error: e1 } = await sb.from("docs").select("data").eq("col", col).eq("id", id).maybeSingle();
          if (e1) throw e1; if (!cur) throw new Error("Document not found");
          const next = { ...cur.data, ...clean(patch) };
          const { data: done, error } = await sb.from("docs").update({ data: next }).eq("col", col).eq("id", id).select("id"); if (error) throw error;
          if (!done?.length) throw new Error("You don't have permission to change this");
          upsertLocal(col, id, next);
        },
        async delete() {
          const { data: done, error } = await sb.from("docs").delete().eq("col", col).eq("id", id).select("id"); if (error) throw error;
          if (!done?.length && cache[col]?.some(r => r.id === id)) throw new Error("You don't have permission to delete this");
          if (cache[col]) { cache[col] = cache[col].filter(r => r.id !== id); emit(col); }
        }
      };
    }
  };
  function upsertLocal(col, id, data) {
    if (!cache[col]) return;
    const i = cache[col].findIndex(r => r.id === id);
    if (i >= 0) cache[col][i] = { id, data }; else cache[col].push({ id, data });
    emit(col);
  }
  // live updates from the other team member
  let channel = null;
  function subscribe() {
    if (channel) return;
    channel = sb.channel("docs-live").on("postgres_changes", { event: "*", schema: "public", table: "docs" }, p => {
      const col = p.new?.col || p.old?.col; if (col && cache[col]) refresh(col); else Object.keys(cache).forEach(refresh);
    }).subscribe();
    // safety net if realtime drops: refresh what's open every 60 s while the tab is visible
    setInterval(() => { if (document.visibilityState === "visible") Object.keys(cache).forEach(c => cache[c] && refresh(c)); }, 60000);
  }

  /* ---------- user ---------- */
  const userApi = () => ({
    isOwner: () => me.role === "admin",
    canEdit: () => me.role === "admin",
    can: p => (p === "data.write" ? me.role !== "viewer" : true),
    id: async () => "u_" + me.username,
    name: async () => me.username
  });

  /* ---------- assets: Supabase Storage bucket "images" ---------- */
  const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
  const assets = {
    async upload(blob, opts = {}) {
      const id = hex();
      const { error } = await sb.storage.from("images").upload(id, blob, { contentType: opts.type || blob.type || "image/jpeg", upsert: false });
      if (error) throw error; return { id };
    },
    async delete(id) { await sb.storage.from("images").remove([id]); }
  };

  /* ---------- downloads: a normal browser download ---------- */
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = filename || "download"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    }
  };

  window.claude = {
    async use(name) {
      if (!["db", "user", "assets", "downloads"].includes(name)) return null; // chat, Gmail, web: claude.ai only
      await ready;
      if (name === "db") { subscribe(); return db; }
      if (name === "user") return userApi();
      if (name === "assets") return me.role === "admin" ? assets : null;
      return downloads;
    }
  };

  /* ---------- one-time import of the claude.ai version's data (admin) ---------- */
  window.KQ_import = async (file, progress) => {
    const dump = JSON.parse(await file.text());
    const cols = dump.collections || {};
    let n = 0, total = Object.values(cols).reduce((a, r) => a + r.length, 0) + Object.keys(dump.images || {}).length;
    for (const [id, dataUrl] of Object.entries(dump.images || {})) {
      const blob = await (await fetch(dataUrl)).blob();
      const { error } = await sb.storage.from("images").upload(id, blob, { contentType: blob.type, upsert: true });
      if (error) throw error; progress?.(++n, total);
    }
    for (const [col, rows] of Object.entries(cols)) {
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200).map(r => ({ col, id: r.id, data: r.data }));
        const { error } = await sb.from("docs").upsert(chunk); if (error) throw error;
        n += chunk.length; progress?.(n, total);
      }
      if (cache[col]) refresh(col);
    }
    return n;
  };

  sb.auth.getSession().then(({ data }) => {
    const go = () => (data.session ? afterLogin() : showLogin());
    if (document.body) go(); else document.addEventListener("DOMContentLoaded", go);
  });
})();
