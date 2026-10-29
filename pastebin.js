// Pastebin：可选口令保护的文本分享
//
// 存储（KV）：
//   key      = paste:<slug>
//   value    = 原文
//   metadata = { t: 标题, c: 创建时间, u: 更新时间, p: 是否有口令, s: salt, h: hash }
//
// 路由：
//   GET  /pastebin                              取回主界面（slug + 可选口令）
//   POST /pastebin                              校验口令后渲染内容
//   GET  /pastebin/admin                        管理界面（无会话时显示登录表单）
//   POST /pastebin/admin                        登录 / 创建 / 删除 / 退出
//   GET  /pastebin/admin?confirm_delete=<slug>  删除确认页
//   GET  /p/<slug>                              分享链接（有口令时显示口令表单）
//   POST /p/<slug>                              校验口令后渲染内容
//   GET  /p/<slug>?raw=1                        纯文本
//
// 口令说明：KV 中的原文并未加密，口令只用于限制读取入口。因此口令校验用
// 加盐 SHA-256 + 失败延迟，而不是 PBKDF2——前者不会把 Worker 的 CPU 配额
// 耗在每次请求上，也足以抵挡在线猜测（离线读取 KV 的人本来就能直接读到原文）。

import { resolveKV } from "./kv.js";

const KV_PREFIX = "paste:";
const MAX_CONTENT_BYTES = 1024 * 1024; // 1 MiB
const MAX_TITLE_CHARS = 100;
const SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RANDOM_SLUG_LENGTH = 8;
const SESSION_COOKIE = "pb_session";
const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
const FAILURE_DELAY_MS = 400;
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const encoder = new TextEncoder();

// ── 入口 ─────────────────────────────────────────────────

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();

  let kv;
  try {
    kv = resolveKV(env);
  } catch (e) {
    return errorPage(500, e.message);
  }
  if (!kv) {
    return errorPage(
      500,
      "找不到 KV 绑定：请绑定 KV 命名空间，或设置 KV_BINDING 指定 binding 名。"
    );
  }

  try {
    if (path === "/pastebin") {
      if (method === "GET") return renderLookupPage();
      if (method === "POST") return openPaste(request, kv);
      return methodNotAllowed("GET, POST");
    }

    if (path === "/pastebin/admin") {
      if (method === "GET") return adminPage(request, env, kv, url);
      if (method === "POST") return adminAction(request, env, kv);
      return methodNotAllowed("GET, POST");
    }

    if (path.startsWith("/p/")) {
      const slug = path.slice(3);
      if (!SLUG_RE.test(slug)) return errorPage(404, "Not Found");
      if (method === "GET") return viewPaste(kv, slug, url);
      if (method === "POST") return viewPasteWithPassword(request, kv, slug, url);
      return methodNotAllowed("GET, POST");
    }
  } catch (e) {
    if (e instanceof HttpError) return errorPage(e.status, e.message);
    console.error("[pastebin]", e);
    return errorPage(500, "Internal Error");
  }

  return errorPage(404, "Not Found");
}

// ── 取回 ─────────────────────────────────────────────────

async function openPaste(request, kv) {
  const form = await readForm(request);
  const slug = String(form.get("slug") || "").trim();
  const password = String(form.get("password") || "");

  if (!SLUG_RE.test(slug)) {
    return renderLookupPage({
      error: "slug 只能包含字母、数字、下划线和短横线（1–64 位）",
      slug,
    });
  }

  const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + slug);
  if (value == null) {
    return renderLookupPage({ error: "没有找到这个 memo", slug });
  }

  if (metadata?.p && !(await verifyPassword(password, metadata))) {
    await delay(FAILURE_DELAY_MS);
    return renderLookupPage({ error: "口令不正确", slug });
  }

  return renderPastePage(slug, value, metadata);
}

async function viewPaste(kv, slug, url) {
  const raw = url.searchParams.get("raw") === "1";
  const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + slug);
  if (value == null) return errorPage(404, "Not Found");

  if (metadata?.p) {
    if (raw) {
      return rawResponse(
        401,
        `Password required. POST the password to /p/${slug}?raw=1\n`
      );
    }
    return renderUnlockPage(slug, false);
  }

  return raw ? rawResponse(200, value) : renderPastePage(slug, value, metadata);
}

async function viewPasteWithPassword(request, kv, slug, url) {
  const raw = url.searchParams.get("raw") === "1";
  const form = await readForm(request);
  const password = String(form.get("password") || "");

  const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + slug);
  if (value == null) return errorPage(404, "Not Found");

  if (metadata?.p && !(await verifyPassword(password, metadata))) {
    await delay(FAILURE_DELAY_MS);
    return renderUnlockPage(slug, raw, "口令不正确");
  }

  return raw ? rawResponse(200, value) : renderPastePage(slug, value, metadata);
}

// ── 管理 ─────────────────────────────────────────────────

async function adminPage(request, env, kv, url) {
  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return errorPage(500, "PASTEBIN_ADMIN_PASSWORD is not configured");
  }

  if (!(await isAdmin(request, adminPassword))) return renderLoginPage();

  const confirm = url.searchParams.get("confirm_delete");
  if (confirm) {
    if (!SLUG_RE.test(confirm)) return errorPage(400, "Invalid slug");
    return renderConfirmDeletePage(confirm);
  }

  return renderAdmin(kv, {
    ok: url.searchParams.get("ok") || "",
    slug: url.searchParams.get("slug") || "",
  });
}

async function adminAction(request, env, kv) {
  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return errorPage(500, "PASTEBIN_ADMIN_PASSWORD is not configured");
  }

  const form = await readForm(request);
  const action = String(form.get("action") || "");

  if (action === "login") {
    const password = String(form.get("password") || "");
    if (!timingSafeEqualStr(password, adminPassword)) {
      await delay(FAILURE_DELAY_MS);
      return renderLoginPage("口令不正确");
    }
    return redirect("/pastebin/admin", {
      "Set-Cookie": sessionCookie(await adminToken(adminPassword)),
    });
  }

  if (!(await isAdmin(request, adminPassword))) {
    return renderLoginPage("请先登录");
  }

  if (action === "logout") {
    return redirect("/pastebin", { "Set-Cookie": clearSessionCookie() });
  }

  if (action === "create") return createPaste(form, kv);
  if (action === "delete") return deletePaste(form, kv);

  return errorPage(400, "Unknown action");
}

async function createPaste(form, kv) {
  const content = String(form.get("content") ?? "");
  const titleInput = String(form.get("title") ?? "").trim();
  let slug = String(form.get("slug") ?? "").trim();
  const password = String(form.get("password") ?? "");
  const overwrite = form.get("overwrite") != null;
  const clearPassword = form.get("clear_password") != null;

  const values = { slug, title: titleInput, content, overwrite, clearPassword };

  if (!content.trim()) return adminError(kv, "内容不能为空", values);
  if (encoder.encode(content).length > MAX_CONTENT_BYTES) {
    return adminError(
      kv,
      `内容超过 ${MAX_CONTENT_BYTES / 1024 / 1024} MiB 上限`,
      values
    );
  }

  let previous = null;
  if (slug) {
    if (!SLUG_RE.test(slug)) {
      return adminError(
        kv,
        "slug 只能包含字母、数字、下划线和短横线（1–64 位）",
        values
      );
    }
    previous = await kv.getWithMetadata(KV_PREFIX + slug);
    if (previous.value != null && !overwrite) {
      return adminError(
        kv,
        `slug「${slug}」已存在；如需覆盖，请勾选「覆盖已有条目」`,
        values
      );
    }
  } else {
    slug = await generateSlug(kv);
    if (!slug) return adminError(kv, "生成随机 slug 失败，请重试", values);
    values.slug = slug;
  }

  const now = Date.now();
  const metadata = {
    t: (titleInput || firstLine(content) || slug).slice(0, MAX_TITLE_CHARS),
    c: previous?.metadata?.c || now,
    u: now,
    p: false,
  };

  if (password) {
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    metadata.p = true;
    metadata.s = b64Encode(salt);
    metadata.h = await derivePassword(password, salt);
  } else if (previous?.metadata?.p && !clearPassword) {
    // 覆盖时留空口令 → 保留原口令，避免误把受保护的内容暴露出去
    metadata.p = true;
    metadata.s = previous.metadata.s;
    metadata.h = previous.metadata.h;
  }

  await kv.put(KV_PREFIX + slug, content, { metadata });
  return redirect(
    `/pastebin/admin?ok=created&slug=${encodeURIComponent(slug)}`
  );
}

async function deletePaste(form, kv) {
  const slug = String(form.get("slug") || "").trim();
  if (!SLUG_RE.test(slug)) return errorPage(400, "Invalid slug");
  await kv.delete(KV_PREFIX + slug);
  return redirect(
    `/pastebin/admin?ok=deleted&slug=${encodeURIComponent(slug)}`
  );
}

async function listPastes(kv) {
  const items = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    const res = await kv.list({ prefix: KV_PREFIX, cursor, limit: 1000 });
    for (const key of res.keys) {
      const meta = key.metadata || {};
      items.push({
        slug: key.name.slice(KV_PREFIX.length),
        title: meta.t || key.name.slice(KV_PREFIX.length),
        created: meta.c || 0,
        updated: meta.u || 0,
        protected: !!meta.p,
      });
    }
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  items.sort((a, b) => b.updated - a.updated);
  return items;
}

async function generateSlug(kv) {
  for (let i = 0; i < 5; i++) {
    const slug = randomSlug();
    const existing = await kv.get(KV_PREFIX + slug);
    if (existing == null) return slug;
  }
  return null;
}

function randomSlug() {
  const alphabet =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const bytes = crypto.getRandomValues(new Uint8Array(RANDOM_SLUG_LENGTH));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

// ── 认证 / 口令 ──────────────────────────────────────────

function getAdminPassword(env) {
  return typeof env.PASTEBIN_ADMIN_PASSWORD === "string"
    ? env.PASTEBIN_ADMIN_PASSWORD
    : "";
}

async function isAdmin(request, adminPassword) {
  const token = readCookie(request.headers.get("Cookie") || "", SESSION_COOKIE);
  if (!token) return false;
  return timingSafeEqualStr(token, await adminToken(adminPassword));
}

async function adminToken(password) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode("pastebin-admin-v1")
  );
  return b64urlEncode(new Uint8Array(sig));
}

function sessionCookie(token) {
  return `${SESSION_COOKIE}=${token}; Path=/pastebin; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_MAX_AGE}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/pastebin; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

async function derivePassword(password, salt) {
  const pw = encoder.encode(password);
  const data = new Uint8Array(salt.length + pw.length);
  data.set(salt, 0);
  data.set(pw, salt.length);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return b64Encode(new Uint8Array(digest));
}

async function verifyPassword(password, metadata) {
  if (!password || !metadata.s || !metadata.h) return false;
  let salt;
  try {
    salt = b64Decode(metadata.s);
  } catch {
    return false;
  }
  return timingSafeEqualStr(await derivePassword(password, salt), metadata.h);
}

// 常量时间比较，避免按字符提前返回泄露前缀
function timingSafeEqualStr(a, b) {
  const ab = encoder.encode(String(a));
  const bb = encoder.encode(String(b));
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── 通用 ─────────────────────────────────────────────────

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readForm(request) {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  if (
    !type.includes("application/x-www-form-urlencoded") &&
    !type.includes("multipart/form-data")
  ) {
    throw new HttpError(415, "Unsupported Media Type");
  }
  const declared = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (declared > MAX_CONTENT_BYTES + 64 * 1024) {
    throw new HttpError(413, "Request body too large");
  }
  return request.formData();
}

function firstLine(text) {
  return (text.split(/\r?\n/, 1)[0] || "").trim().slice(0, MAX_TITLE_CHARS);
}

function fmtTime(ms) {
  if (!ms) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function b64Encode(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function b64Decode(str) {
  const binary = atob(str);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function b64urlEncode(bytes) {
  return b64Encode(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": PAGE_CSP,
    },
  });
}

function rawResponse(status, text) {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

function redirect(location, extraHeaders = {}) {
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed(allow) {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      Allow: allow,
      "Cache-Control": "no-store",
    },
  });
}

function errorPage(status, message) {
  const body = `
  <main class="card">
    <h1>${status}</h1>
    <p class="muted">${escapeHtml(message)}</p>
    <p><a href="/pastebin">返回 pastebin</a></p>
  </main>`;
  return htmlResponse(page(`${status} · pastebin`, body), status);
}

// ── 页面 ─────────────────────────────────────────────────

const BASE_CSS = `
:root{color-scheme:light dark;--bg:#f4f4f5;--card:#fff;--fg:#18181b;--muted:#71717a;--line:#e4e4e7;--accent:#2563eb;--danger:#dc2626;--ok:#15803d}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0d;--card:#151518;--fg:#f4f4f5;--muted:#a1a1aa;--line:#2a2a2e;--accent:#60a5fa;--danger:#f87171;--ok:#4ade80}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:40px 16px 72px;background:var(--bg);color:var(--fg);font:15px/1.65 system-ui,-apple-system,"Segoe UI","Noto Sans SC",sans-serif;display:flex;flex-direction:column;align-items:center}
.card{width:100%;max-width:640px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px 26px 28px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
.card.wide{max-width:880px}
h1{font-size:22px;margin:0 0 6px;letter-spacing:-.01em}
h2{font-size:12px;margin:28px 0 12px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
p{margin:0 0 16px}
.muted{color:var(--muted)}
.error{color:var(--danger);margin:0}
.ok{color:var(--ok);margin:0 0 12px}
.stack{display:flex;flex-direction:column;gap:14px}
label{display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--muted)}
input,textarea{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:14px}
input:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:0;border-color:transparent}
textarea{resize:vertical;min-height:180px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.55}
button{padding:10px 18px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button.link{background:none;color:var(--muted);padding:4px;font-weight:400}
button.danger{background:var(--danger)}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.checks{display:flex;gap:18px;flex-wrap:wrap}
label.check{flex-direction:row;align-items:center;gap:8px;font-size:13px}
label.check input{width:auto}
pre.content{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:16px;margin:18px 0 0;max-height:70vh;overflow:auto;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:9px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
th{font-size:11px;color:var(--muted);font-weight:500;text-transform:uppercase;letter-spacing:.06em}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
a.danger{color:var(--danger)}
.hint{font-size:12px;color:var(--muted);margin-top:12px}
.corner{position:fixed;right:18px;bottom:14px;font-size:13px;color:var(--muted)}
@media(max-width:560px){.grid2{grid-template-columns:1fr}.card{padding:20px 18px}}
`;

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${BASE_CSS}</style>
</head>
<body>${body}</body>
</html>`;
}

function renderLookupPage(opts = {}) {
  const error = opts.error
    ? `<p class="error">${escapeHtml(opts.error)}</p>`
    : "";
  const body = `
  <main class="card">
    <h1>取回 memo</h1>
    <p class="muted">输入 slug；如果这条 memo 设置了口令，再输入口令。</p>
    <form method="post" action="/pastebin" class="stack">
      <label>slug
        <input name="slug" value="${escapeHtml(opts.slug || "")}" autocomplete="off" autofocus required>
      </label>
      <label>口令（可选）
        <input name="password" type="password" autocomplete="current-password">
      </label>
      ${error}
      <button type="submit">打开</button>
    </form>
  </main>
  <a class="corner" href="/pastebin/admin">管理</a>`;
  return htmlResponse(page("取回 memo · pastebin", body));
}

function renderPastePage(slug, content, metadata) {
  const title = metadata?.t || slug;
  // 受保护的 memo 无法通过 GET 取 raw（需要 POST 口令），不展示该链接
  const corner = metadata?.p
    ? `<a class="corner" href="/pastebin">pastebin</a>`
    : `<a class="corner" href="/p/${encodeURIComponent(slug)}?raw=1">原始文本</a>`;
  const body = `
  <main class="card wide">
    <div class="row">
      <div>
        <h1>${escapeHtml(title)}</h1>
        <p class="muted">slug <code>${escapeHtml(slug)}</code> · 更新于 ${fmtTime(metadata?.u)}</p>
      </div>
    </div>
    <pre class="content">${escapeHtml(content)}</pre>
  </main>
  ${corner}`;
  return htmlResponse(page(`${title} · pastebin`, body));
}

function renderUnlockPage(slug, raw = false, error = "") {
  const action = `/p/${encodeURIComponent(slug)}${raw ? "?raw=1" : ""}`;
  const body = `
  <main class="card">
    <h1>需要口令</h1>
    <p class="muted">memo <code>${escapeHtml(slug)}</code> 设置了口令。</p>
    <form method="post" action="${action}" class="stack">
      <label>口令
        <input name="password" type="password" autocomplete="current-password" autofocus required>
      </label>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <button type="submit">打开</button>
    </form>
  </main>
  <a class="corner" href="/pastebin">pastebin</a>`;
  return htmlResponse(page("需要口令 · pastebin", body));
}

function renderLoginPage(error = "") {
  const body = `
  <main class="card">
    <h1>管理登录</h1>
    <p class="muted">输入管理员口令以管理 memo。</p>
    <form method="post" action="/pastebin/admin" class="stack">
      <input type="hidden" name="action" value="login">
      <label>管理员口令
        <input name="password" type="password" autocomplete="current-password" autofocus required>
      </label>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <button type="submit">登录</button>
    </form>
  </main>
  <a class="corner" href="/pastebin">pastebin</a>`;
  return htmlResponse(page("管理登录 · pastebin", body), error ? 401 : 200);
}

function renderConfirmDeletePage(slug) {
  const body = `
  <main class="card">
    <h1>确认删除</h1>
    <p>要删除 memo <code>${escapeHtml(slug)}</code> 吗？此操作不可撤销。</p>
    <form method="post" action="/pastebin/admin" class="row">
      <input type="hidden" name="action" value="delete">
      <input type="hidden" name="slug" value="${escapeHtml(slug)}">
      <button type="submit" class="danger">删除</button>
      <a href="/pastebin/admin">取消</a>
    </form>
  </main>`;
  return htmlResponse(page("确认删除 · pastebin", body));
}

async function renderAdmin(kv, opts = {}) {
  const items = await listPastes(kv);
  const v = opts.values || {};
  const banner = adminBanner(opts);

  const rows = items
    .map(
      (item) => `<tr>
        <td><a href="/p/${encodeURIComponent(item.slug)}">${escapeHtml(item.title)}</a></td>
        <td><code>${escapeHtml(item.slug)}</code></td>
        <td class="muted">${fmtTime(item.updated)}</td>
        <td>${item.protected ? "有" : "—"}</td>
        <td><a class="danger" href="/pastebin/admin?confirm_delete=${encodeURIComponent(item.slug)}">删除</a></td>
      </tr>`
    )
    .join("");

  const list = items.length
    ? `<table>
        <thead><tr><th>标题</th><th>slug</th><th>更新时间</th><th>口令</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint">列表来自 KV，创建或删除后最长可能有约 60 秒延迟。</p>`
    : `<p class="muted">还没有任何 memo。</p>`;

  const body = `
  <main class="card wide">
    <div class="row">
      <h1>pastebin 管理</h1>
      <form method="post" action="/pastebin/admin">
        <input type="hidden" name="action" value="logout">
        <button type="submit" class="link">退出</button>
      </form>
    </div>
    ${banner}
    <h2>新建 / 覆盖</h2>
    <form method="post" action="/pastebin/admin" class="stack">
      <input type="hidden" name="action" value="create">
      <div class="grid2">
        <label>slug（留空随机）
          <input name="slug" value="${escapeHtml(v.slug || "")}" placeholder="留空生成 8 位随机 slug" autocomplete="off">
        </label>
        <label>标题（可选）
          <input name="title" value="${escapeHtml(v.title || "")}" placeholder="默认取正文第一行" autocomplete="off">
        </label>
      </div>
      <label>口令（可选）
        <input name="password" type="password" autocomplete="new-password" placeholder="留空 = 无口令">
      </label>
      <div class="checks">
        <label class="check"><input type="checkbox" name="overwrite"${v.overwrite ? " checked" : ""}> 覆盖已有条目</label>
        <label class="check"><input type="checkbox" name="clear_password"${v.clearPassword ? " checked" : ""}> 清除原有口令</label>
      </div>
      <label>内容
        <textarea name="content" rows="12" required>${escapeHtml(v.content || "")}</textarea>
      </label>
      <button type="submit">保存</button>
    </form>
    <h2>已存储的 memo（${items.length}）</h2>
    ${list}
  </main>
  <a class="corner" href="/pastebin">取回界面</a>`;
  return htmlResponse(page("管理 · pastebin", body));
}

function adminBanner(opts) {
  if (opts.error) return `<p class="error">${escapeHtml(opts.error)}</p>`;
  if (opts.ok === "created" && opts.slug) {
    const slug = escapeHtml(opts.slug);
    const href = `/p/${encodeURIComponent(opts.slug)}`;
    return `<p class="ok">已保存：<a href="${href}">/p/${slug}</a></p>`;
  }
  if (opts.ok === "deleted" && opts.slug) {
    return `<p class="ok">已删除：<code>${escapeHtml(opts.slug)}</code></p>`;
  }
  return "";
}

async function adminError(kv, message, values = {}) {
  return renderAdmin(kv, { error: message, values });
}
