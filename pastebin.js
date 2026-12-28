// 文本分享（Pastebin）：可选口令保护的文本分享
//
// 存储（KV）：
//   key      = paste:<slug>
//   value    = 正文
//   metadata = { t: 标题, l: 语言, c: 创建时间, u: 更新时间, e?: 过期时间, b?: 阅后即焚, p: 是否有口令, s?: salt, h?: hash }
//
// 路由：
//   GET  /pastebin                              取回主界面（提取码 + 可选口令）
//   POST /pastebin                              校验口令后渲染内容
//   GET  /pastebin/admin                        管理界面（无会话时显示登录表单）
//   GET  /pastebin/admin?edit=<slug>            管理界面（回填已有条目以编辑）
//   POST /pastebin/admin                        登录 / 创建 / 删除 / 退出
//   GET  /pastebin/admin?confirm_delete=<slug>  删除确认页
//   GET  /p/<slug>                              分享链接（有口令时显示口令表单）
//   POST /p/<slug>                              校验口令后渲染内容
//   GET  /p/<slug>?raw=1                        原始纯文本
//
// 口令说明：KV 中的原文并未加密，口令只用于限制读取入口。因此口令校验用
// 加盐 SHA-256 + 失败延迟，而不是 PBKDF2——前者不会把 Worker 的 CPU 配额
// 耗在每次请求上，也足以抵挡在线猜测（离线读取 KV 的人本来就能直接读到原文）。

import { resolveKV } from "./kv.js";

const KV_PREFIX = "paste:";
const MAX_CONTENT_BYTES = 1024 * 1024; // 1 MiB
const MAX_TITLE_CHARS = 100;
const SLUG_RE = /^[A-Za-z0-9_-]{1,10}$/;
const LEGACY_SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RANDOM_SLUG_LENGTH = 10;
const SESSION_COOKIE = "pb_session";
const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
const FAILURE_DELAY_MS = 400;
const HLJS_CDN = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.11.1";
const HLJS_SRI = {
  js: "sha384-RH2xi4eIQ/gjtbs9fUXM68sLSi99C7ZWBRX1vDrVv6GQXRibxXLbwO2NGZB74MbU",
  lightCss:
    "sha384-eFTL69TLRZTkNfYZOLM+G04821K1qZao/4QLJbet1pP4tcF+fdXq/9CdqAbWRl/L",
  darkCss:
    "sha384-wH75j6z1lH97ZOpMOInqhgKzFkAInZPPSPlZpYKYTOqsaizPvhQZmAtLcPKXpLyH",
};
const BASE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const DEFAULT_LANG = "plaintext";
const TTL_OPTIONS = [
  ["", "永不过期"],
  ["3600", "1 小时"],
  ["86400", "1 天"],
  ["604800", "7 天"],
  ["2592000", "30 天"],
];
const ALLOWED_TTL_VALUES = new Set(TTL_OPTIONS.map(([v]) => v));
const LANGUAGES = [
  ["plaintext", "纯文本"],
  ["bash", "Bash / Shell"],
  ["c", "C"],
  ["cpp", "C++"],
  ["csharp", "C#"],
  ["css", "CSS"],
  ["diff", "Diff"],
  ["go", "Go"],
  ["graphql", "GraphQL"],
  ["xml", "HTML / XML"],
  ["ini", "INI / TOML"],
  ["java", "Java"],
  ["javascript", "JavaScript"],
  ["json", "JSON"],
  ["kotlin", "Kotlin"],
  ["less", "Less"],
  ["lua", "Lua"],
  ["makefile", "Makefile"],
  ["markdown", "Markdown"],
  ["objectivec", "Objective-C"],
  ["perl", "Perl"],
  ["php", "PHP"],
  ["python", "Python"],
  ["r", "R"],
  ["ruby", "Ruby"],
  ["rust", "Rust"],
  ["scss", "SCSS"],
  ["shell", "Shell 会话"],
  ["sql", "SQL"],
  ["swift", "Swift"],
  ["typescript", "TypeScript"],
  ["vbnet", "VB.NET"],
  ["wasm", "WebAssembly"],
  ["yaml", "YAML"],
];
const LANG_LABELS = new Map(LANGUAGES);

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
      "找不到存储绑定：请绑定 KV 命名空间，或设置 KV_BINDING 指定绑定名。"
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
      if (!LEGACY_SLUG_RE.test(slug)) return errorPage(404, "未找到对应的内容");
      if (method === "GET") return viewPaste(kv, slug, url);
      if (method === "POST") return viewPasteWithPassword(request, kv, slug, url);
      return methodNotAllowed("GET, POST");
    }
  } catch (e) {
    if (e instanceof HttpError) return errorPage(e.status, e.message);
    console.error("[pastebin]", e);
    return errorPage(500, "服务器内部错误");
  }

  return errorPage(404, "未找到页面");
}

// ── 取回 ─────────────────────────────────────────────────

async function openPaste(request, kv) {
  const form = await readForm(request);
  const slug = String(form.get("slug") || "").trim();
  const password = String(form.get("password") || "");

  if (!SLUG_RE.test(slug)) {
    return renderLookupPage({
      error: "提取码只能包含字母、数字、下划线和短横线（1–10 位）",
      slug,
    });
  }

  const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + slug);
  if (value == null || isExpired(metadata)) {
    return renderLookupPage({ error: "没有找到对应的内容", slug });
  }

  if (metadata?.p && !(await verifyPassword(password, metadata))) {
    await delay(FAILURE_DELAY_MS);
    return renderLookupPage({ error: "口令不正确", slug });
  }

  if (metadata?.b) {
    await kv.delete(KV_PREFIX + slug);
  }

  return renderPastePage(slug, value, metadata);
}

async function viewPaste(kv, slug, url) {
  const raw = url.searchParams.get("raw") === "1";
  const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + slug);
  if (value == null || isExpired(metadata)) return errorPage(404, "未找到对应的内容");

  if (metadata?.p) {
    if (raw) {
      return rawResponse(
        401,
        `需要口令：请通过 POST 请求向 /p/${slug}?raw=1 提交 password 参数\n`
      );
    }
    return renderUnlockPage(slug, false);
  }

  if (metadata?.b) {
    await kv.delete(KV_PREFIX + slug);
  }

  return raw ? rawResponse(200, value) : renderPastePage(slug, value, metadata);
}

async function viewPasteWithPassword(request, kv, slug, url) {
  const raw = url.searchParams.get("raw") === "1";
  const form = await readForm(request);
  const password = String(form.get("password") || "");

  const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + slug);
  if (value == null || isExpired(metadata)) return errorPage(404, "未找到对应的内容");

  if (metadata?.p && !(await verifyPassword(password, metadata))) {
    await delay(FAILURE_DELAY_MS);
    return renderUnlockPage(slug, raw, "口令不正确");
  }

  if (metadata?.b) {
    await kv.delete(KV_PREFIX + slug);
  }

  return raw ? rawResponse(200, value) : renderPastePage(slug, value, metadata);
}

// ── 管理 ─────────────────────────────────────────────────

async function adminPage(request, env, kv, url) {
  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return errorPage(500, "未配置管理员口令（PASTEBIN_ADMIN_PASSWORD）");
  }

  if (!(await isAdmin(request, adminPassword))) return renderLoginPage();

  const confirm = url.searchParams.get("confirm_delete");
  if (confirm) {
    if (!LEGACY_SLUG_RE.test(confirm)) return errorPage(400, "无效的提取码");
    return renderConfirmDeletePage(confirm);
  }

  const edit = url.searchParams.get("edit");
  if (edit) {
    if (!LEGACY_SLUG_RE.test(edit)) {
      return renderAdmin(kv, { error: "无效的提取码" });
    }
    const { value, metadata } = await kv.getWithMetadata(KV_PREFIX + edit);
    if (value == null || isExpired(metadata)) {
      return renderAdmin(kv, { error: "未找到对应的内容" });
    }
    const hasExpiry = !!(metadata?.e && metadata.e > Date.now());
    return renderAdmin(kv, {
      editing: edit,
      existingExpires: hasExpiry ? metadata.e : 0,
      values: {
        slug: edit,
        title: metadata?.t || "",
        lang: normalizeLang(metadata?.l),
        ttl: hasExpiry ? "keep" : "",
        burn: !!metadata?.b,
        content: value,
        overwrite: true,
        clearPassword: false,
      },
    });
  }

  return renderAdmin(kv, {
    ok: url.searchParams.get("ok") || "",
    slug: url.searchParams.get("slug") || "",
  });
}

async function adminAction(request, env, kv) {
  const adminPassword = getAdminPassword(env);
  if (!adminPassword) {
    return errorPage(500, "未配置管理员口令（PASTEBIN_ADMIN_PASSWORD）");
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

  return errorPage(400, "未知操作");
}

async function createPaste(form, kv) {
  const content = String(form.get("content") ?? "");
  const titleInput = String(form.get("title") ?? "").trim();
  const slug = String(form.get("slug") ?? "").trim();
  const lang = normalizeLang(form.get("lang"));
  const ttlRaw = String(form.get("ttl") ?? "").trim();
  const ttl = ttlRaw === "keep" || ALLOWED_TTL_VALUES.has(ttlRaw) ? ttlRaw : "";
  const password = String(form.get("password") ?? "");
  const overwrite = form.get("overwrite") != null;
  const clearPassword = form.get("clear_password") != null;
  const burn = form.get("burn") != null;

  const values = {
    slug,
    title: titleInput,
    lang,
    ttl,
    burn,
    content,
    overwrite,
    clearPassword,
  };

  if (!slug) {
    return adminError(kv, "提取码不能为空（1–10 位）", values);
  }
  if (!SLUG_RE.test(slug)) {
    return adminError(
      kv,
      "提取码只能包含字母、数字、下划线和短横线（1–10 位）",
      values
    );
  }
  if (!content.trim()) return adminError(kv, "正文不能为空", values);
  if (encoder.encode(content).length > MAX_CONTENT_BYTES) {
    return adminError(
      kv,
      `正文超过 ${MAX_CONTENT_BYTES / 1024 / 1024} MiB 上限`,
      values
    );
  }

  const previous = await kv.getWithMetadata(KV_PREFIX + slug);
  const previousActive =
    previous.value != null && !isExpired(previous.metadata);
  if (previousActive && !overwrite) {
    return adminError(
      kv,
      `提取码「${slug}」已存在；如需覆盖，请勾选「覆盖已有内容」`,
      values
    );
  }

  const now = Date.now();
  const metadata = {
    t: (titleInput || firstLine(content) || slug).slice(0, MAX_TITLE_CHARS),
    l: lang,
    c: (previousActive && previous.metadata?.c) || now,
    u: now,
    p: false,
  };

  if (burn) metadata.b = true;

  const putOptions = { metadata };
  if (ttl === "keep" && previousActive && previous.metadata?.e > now) {
    const remainingSec = Math.max(
      60,
      Math.ceil((previous.metadata.e - now) / 1000)
    );
    metadata.e = now + remainingSec * 1000;
    putOptions.expirationTtl = remainingSec;
  } else if (ttl && ttl !== "keep") {
    const ttlSec = parseInt(ttl, 10);
    if (ttlSec >= 60) {
      metadata.e = now + ttlSec * 1000;
      putOptions.expirationTtl = ttlSec;
    }
  }

  if (password) {
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    metadata.p = true;
    metadata.s = b64Encode(salt);
    metadata.h = await derivePassword(password, salt);
  } else if (previousActive && previous.metadata?.p && !clearPassword) {
    // 覆盖时留空口令 → 保留原口令，避免误把受保护的内容暴露出去
    metadata.p = true;
    metadata.s = previous.metadata.s;
    metadata.h = previous.metadata.h;
  }

  await kv.put(KV_PREFIX + slug, content, putOptions);
  return redirect(
    `/pastebin/admin?ok=created&slug=${encodeURIComponent(slug)}`
  );
}

async function deletePaste(form, kv) {
  const slug = String(form.get("slug") || "").trim();
  if (!LEGACY_SLUG_RE.test(slug)) return errorPage(400, "无效的提取码");
  await kv.delete(KV_PREFIX + slug);
  return redirect(
    `/pastebin/admin?ok=deleted&slug=${encodeURIComponent(slug)}`
  );
}

async function listPastes(kv) {
  const items = [];
  const now = Date.now();
  let cursor;
  for (let page = 0; page < 10; page++) {
    const res = await kv.list({ prefix: KV_PREFIX, cursor, limit: 1000 });
    for (const key of res.keys) {
      const meta = key.metadata || {};
      if (meta.e && now >= meta.e) continue;
      items.push({
        slug: key.name.slice(KV_PREFIX.length),
        title: meta.t || key.name.slice(KV_PREFIX.length),
        lang: normalizeLang(meta.l),
        created: meta.c || 0,
        updated: meta.u || 0,
        expires: meta.e || 0,
        burn: !!meta.b,
        protected: !!meta.p,
      });
    }
    if (res.list_complete || !res.cursor) break;
    cursor = res.cursor;
  }
  items.sort((a, b) => b.updated - a.updated);
  return items;
}

function isExpired(metadata) {
  return !!(metadata?.e && Date.now() >= metadata.e);
}

async function generateSlug(kv, knownSlugs = null) {
  for (let i = 0; i < 10; i++) {
    const slug = randomSlug();
    if (knownSlugs && knownSlugs.has(slug)) continue;
    const existing = await kv.get(KV_PREFIX + slug);
    if (existing == null) return slug;
  }
  return null;
}

function randomSlug() {
  const alphabet =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < RANDOM_SLUG_LENGTH) {
    const bytes = crypto.getRandomValues(
      new Uint8Array(RANDOM_SLUG_LENGTH * 2)
    );
    for (const b of bytes) {
      if (b < limit) {
        out += alphabet[b % alphabet.length];
        if (out.length === RANDOM_SLUG_LENGTH) break;
      }
    }
  }
  return out;
}

function normalizeLang(value) {
  const lang = typeof value === "string" ? value.trim() : "";
  return LANG_LABELS.has(lang) ? lang : DEFAULT_LANG;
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
    throw new HttpError(415, "不支持的请求格式");
  }
  const declared = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (declared > MAX_CONTENT_BYTES + 64 * 1024) {
    throw new HttpError(413, "请求内容过大");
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

function fmtTimeHtml(ms) {
  if (!ms) return "—";
  const iso = new Date(ms).toISOString();
  return `<time datetime="${escapeHtml(iso)}">${escapeHtml(fmtTime(ms))}</time>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return b64Encode(bytes);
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

function htmlResponse(html, status = 200, csp = BASE_CSP) {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Content-Security-Policy": csp,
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
  return new Response("不允许的请求方法", {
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
    <p><a href="/pastebin">返回取回页</a></p>
  </main>`;
  return htmlResponse(page(`${status} · 文本分享`, body), status);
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
h2{font-size:12px;margin:28px 0 12px;color:var(--muted);letter-spacing:.04em}
p{margin:0 0 16px}
.muted{color:var(--muted)}
.error{color:var(--danger);margin:0}
.ok{color:var(--ok);margin:0 0 12px}
.warn{margin:14px 0 0;padding:10px 12px;border-radius:8px;background:rgba(217,119,6,.12);color:#b45309;font-size:13px}
@media (prefers-color-scheme:dark){.warn{background:rgba(251,191,36,.12);color:#fbbf24}}
.info{margin:0 0 12px;padding:10px 12px;border-radius:8px;background:rgba(37,99,235,.08);font-size:13px}
.stack{display:flex;flex-direction:column;gap:14px}
label{display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--muted)}
input,select,textarea{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:14px}
input:focus,select:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:0;border-color:transparent}
textarea{resize:vertical;min-height:180px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.55}
button{padding:10px 18px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button.link{background:none;color:var(--muted);padding:4px;font-weight:400}
button.link-btn{background:none;color:var(--accent);padding:0;font-weight:400;font-size:inherit}
button.link-btn:hover{text-decoration:underline}
button.link-btn.copied{color:var(--ok)}
button.secondary{background:var(--bg);color:var(--fg);border:1px solid var(--line);font-weight:500;padding:7px 14px;font-size:13px;flex-shrink:0}
button.secondary:hover{border-color:var(--muted)}
button.secondary.copied{color:var(--ok);border-color:var(--ok)}
button.danger{background:var(--danger)}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.sublink{margin:16px 0 0;text-align:center;font-size:13px}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.row p{margin:0}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px}
.actions{display:flex;align-items:center;gap:10px;white-space:nowrap}
.tag{display:inline-block;padding:1px 6px;border-radius:4px;font-size:11px;border:1px solid var(--line);color:var(--muted)}
.tag.burn{color:#b45309;border-color:rgba(217,119,6,.35)}
@media (prefers-color-scheme:dark){.tag.burn{color:#fbbf24;border-color:rgba(251,191,36,.35)}}
.checks{display:flex;gap:18px;flex-wrap:wrap}
label.check{flex-direction:row;align-items:center;gap:8px;font-size:13px}
label.check input{width:auto}
pre.content{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:16px;margin:18px 0 0;max-height:70vh;overflow:auto;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
pre.content.code{white-space:pre;word-break:normal}
pre.content code{display:block;font:inherit}
pre.content code.hljs{background:transparent;padding:0;overflow-x:visible}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:9px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}
th{font-size:11px;color:var(--muted);font-weight:500;letter-spacing:.04em}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
a.danger{color:var(--danger)}
.hint{font-size:12px;color:var(--muted);margin-top:12px}
.corner{position:fixed;right:18px;bottom:14px;font-size:13px;color:var(--muted)}
.corner a{color:var(--muted)}
@media(max-width:560px){.grid2,.grid3{grid-template-columns:1fr}.card{padding:20px 18px}}
`;

function page(title, body, opts = {}) {
  const headExtra = opts.headExtra || "";
  const bodyExtra = opts.bodyExtra || "";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${headExtra}<style>${BASE_CSS}</style>
</head>
<body>${body}${bodyExtra}</body>
</html>`;
}

function renderLookupPage(opts = {}) {
  const error = opts.error
    ? `<p class="error">${escapeHtml(opts.error)}</p>`
    : "";
  const body = `
  <main class="card">
    <h1>取回内容</h1>
    <p class="muted">输入提取码；如果该内容设置了口令，请一并输入。</p>
    <form method="post" action="/pastebin" class="stack">
      <label>提取码
        <input name="slug" value="${escapeHtml(opts.slug || "")}" maxlength="10" autocomplete="off" autofocus required>
      </label>
      <label>口令（可选）
        <input name="password" type="password" autocomplete="current-password">
      </label>
      ${error}
      <button type="submit">取回</button>
    </form>
    <p class="sublink"><a href="/pastebin/admin">管理页面</a></p>
  </main>`;
  return htmlResponse(page("取回内容 · 文本分享", body));
}

function renderPastePage(slug, content, metadata) {
  const title = metadata?.t || slug;
  const lang = normalizeLang(metadata?.l);
  const langLabel = LANG_LABELS.get(lang) || "纯文本";
  const nonce = randomNonce();
  // 受保护或已阅后即焚的内容无法通过 GET 取原始文本，不展示该链接
  const corner =
    metadata?.p || metadata?.b
      ? `<div class="corner"><a href="/pastebin">返回取回页</a></div>`
      : `<div class="corner"><a href="/p/${encodeURIComponent(slug)}?raw=1">原始文本</a> · <a href="/pastebin">返回取回页</a></div>`;
  const preClass = lang === DEFAULT_LANG ? "content" : "content code";
  const expiryMeta =
    metadata?.e && !metadata?.b ? ` · 过期于 ${fmtTimeHtml(metadata.e)}` : "";
  const burnNotice = metadata?.b
    ? `<p class="warn">该内容已开启阅后即焚，当前已从服务器销毁，关闭页面后将无法再次访问，请及时复制保存。</p>`
    : "";
  const body = `
  <main class="card wide">
    <div class="row">
      <div>
        <h1>${escapeHtml(title)}</h1>
        <p class="muted">提取码 <code>${escapeHtml(slug)}</code> · ${escapeHtml(langLabel)} · 更新于 ${fmtTimeHtml(metadata?.u)}${expiryMeta}</p>
      </div>
      <button type="button" id="copy-btn" class="secondary">复制</button>
    </div>
    ${burnNotice}
    <pre class="${preClass}"><code id="paste-code" class="language-${escapeHtml(lang)}">${escapeHtml(content)}</code></pre>
  </main>
  ${corner}`;
  const headExtra = `<link rel="stylesheet" href="${HLJS_CDN}/styles/github.min.css" integrity="${HLJS_SRI.lightCss}" crossorigin="anonymous" referrerpolicy="no-referrer" media="(prefers-color-scheme: light), (prefers-color-scheme: no-preference)">
<link rel="stylesheet" href="${HLJS_CDN}/styles/github-dark.min.css" integrity="${HLJS_SRI.darkCss}" crossorigin="anonymous" referrerpolicy="no-referrer" media="(prefers-color-scheme: dark)">
`;
  const bodyExtra = `
<script src="${HLJS_CDN}/highlight.min.js" integrity="${HLJS_SRI.js}" crossorigin="anonymous" referrerpolicy="no-referrer" defer></script>
<script nonce="${nonce}">
window.addEventListener("DOMContentLoaded", function () {
  ${CLIENT_HELPERS_JS}
  formatLocalTimes();

  var el = document.getElementById("paste-code");
  var rawText = el ? el.textContent : "";
  if (el && window.hljs) hljs.highlightElement(el);

  var btn = document.getElementById("copy-btn");
  if (!btn) return;
  var timer = null;
  function showState(text, ok) {
    btn.textContent = text;
    btn.classList.toggle("copied", !!ok);
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      btn.textContent = "复制";
      btn.classList.remove("copied");
    }, 1800);
  }
  btn.addEventListener("click", function () {
    copyText(rawText).then(
      function () { showState("已复制", true); },
      function () { showState("复制失败", false); }
    );
  });
});
</script>`;
  const csp = `default-src 'none'; style-src 'unsafe-inline' https://cdnjs.cloudflare.com; script-src 'nonce-${nonce}' https://cdnjs.cloudflare.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
  return htmlResponse(
    page(`${title} · 文本分享`, body, { headExtra, bodyExtra }),
    200,
    csp
  );
}

function renderUnlockPage(slug, raw = false, error = "") {
  const action = `/p/${encodeURIComponent(slug)}${raw ? "?raw=1" : ""}`;
  const body = `
  <main class="card">
    <h1>需要口令</h1>
    <p class="muted">内容 <code>${escapeHtml(slug)}</code> 设置了口令。</p>
    <form method="post" action="${action}" class="stack">
      <label>口令
        <input name="password" type="password" autocomplete="current-password" autofocus required>
      </label>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <button type="submit">取回</button>
    </form>
  </main>
  <a class="corner" href="/pastebin">返回取回页</a>`;
  return htmlResponse(page("需要口令 · 文本分享", body));
}

function renderLoginPage(error = "") {
  const body = `
  <main class="card">
    <h1>管理登录</h1>
    <p class="muted">输入管理员口令以管理内容。</p>
    <form method="post" action="/pastebin/admin" class="stack">
      <input type="hidden" name="action" value="login">
      <label>管理员口令
        <input name="password" type="password" autocomplete="current-password" autofocus required>
      </label>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <button type="submit">登录</button>
    </form>
  </main>
  <a class="corner" href="/pastebin">返回取回页</a>`;
  return htmlResponse(page("管理登录 · 文本分享", body), error ? 401 : 200);
}

function renderConfirmDeletePage(slug) {
  const body = `
  <main class="card">
    <h1>确认删除</h1>
    <p>确定要删除内容 <code>${escapeHtml(slug)}</code> 吗？此操作不可撤销。</p>
    <form method="post" action="/pastebin/admin" class="row">
      <input type="hidden" name="action" value="delete">
      <input type="hidden" name="slug" value="${escapeHtml(slug)}">
      <button type="submit" class="danger">删除</button>
      <a href="/pastebin/admin">取消</a>
    </form>
  </main>`;
  return htmlResponse(page("确认删除 · 文本分享", body));
}

async function renderAdmin(kv, opts = {}) {
  const items = await listPastes(kv);
  const hasValues = opts.values != null;
  const v = opts.values || {};
  const banner = adminBanner(opts);

  let slugValue;
  if (hasValues) {
    slugValue = v.slug || "";
  } else {
    const knownSlugs = new Set(items.map((item) => item.slug));
    if (opts.slug) knownSlugs.add(opts.slug);
    slugValue = (await generateSlug(kv, knownSlugs)) || "";
  }

  const selectedLang = normalizeLang(v.lang);
  const langOptions = LANGUAGES.map(
    ([value, label]) =>
      `<option value="${escapeHtml(value)}"${value === selectedLang ? " selected" : ""}>${escapeHtml(label)}</option>`
  ).join("");

  const ttlChoices =
    opts.existingExpires || v.ttl === "keep"
      ? [["keep", "保持原有效期"], ...TTL_OPTIONS]
      : TTL_OPTIONS;
  const selectedTtl = v.ttl || "";
  const ttlOptions = ttlChoices
    .map(
      ([value, label]) =>
        `<option value="${escapeHtml(value)}"${value === selectedTtl ? " selected" : ""}>${escapeHtml(label)}</option>`
    )
    .join("");

  const rows = items
    .map((item) => {
      const sharePath = `/p/${encodeURIComponent(item.slug)}`;
      const flags = [];
      if (item.protected) flags.push(`<span class="tag">口令</span>`);
      if (item.burn) flags.push(`<span class="tag burn">阅后即焚</span>`);
      if (item.expires) flags.push(fmtTimeHtml(item.expires));
      const statusHtml = flags.length ? flags.join(" ") : "—";
      return `<tr>
        <td><a href="${sharePath}">${escapeHtml(item.title)}</a></td>
        <td><code>${escapeHtml(item.slug)}</code></td>
        <td class="muted">${escapeHtml(LANG_LABELS.get(item.lang) || "纯文本")}</td>
        <td class="muted">${fmtTimeHtml(item.updated)}</td>
        <td class="muted">${statusHtml}</td>
        <td>
          <span class="actions">
            <button type="button" class="link-btn" data-copy-path="${escapeHtml(sharePath)}">复制链接</button>
            <a href="/pastebin/admin?edit=${encodeURIComponent(item.slug)}">编辑</a>
            <a class="danger" href="/pastebin/admin?confirm_delete=${encodeURIComponent(item.slug)}">删除</a>
          </span>
        </td>
      </tr>`;
    })
    .join("");

  const list = items.length
    ? `<table>
        <thead><tr><th>标题</th><th>提取码</th><th>语言</th><th>更新时间</th><th>属性 / 过期</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="hint">列表来自云端存储，创建或删除后最长可能有约 60 秒延迟。</p>`
    : `<p class="muted">还没有任何内容。</p>`;

  const editingNotice = opts.editing
    ? `<p class="info">正在编辑：<code>${escapeHtml(opts.editing)}</code> · <a href="/pastebin/admin">取消编辑</a></p>`
    : "";

  const nonce = randomNonce();
  const body = `
  <main class="card wide">
    <div class="row">
      <h1>文本分享管理</h1>
      <form method="post" action="/pastebin/admin">
        <input type="hidden" name="action" value="logout">
        <button type="submit" class="link">退出登录</button>
      </form>
    </div>
    ${banner}
    <h2>${opts.editing ? "编辑内容" : "新建 / 覆盖"}</h2>
    ${editingNotice}
    <form method="post" action="/pastebin/admin" class="stack">
      <input type="hidden" name="action" value="create">
      <div class="grid2">
        <label>提取码（1–10 位）
          <input id="slug-input" name="slug" value="${escapeHtml(slugValue)}" minlength="1" maxlength="10" pattern="[A-Za-z0-9_-]{1,10}" placeholder="1–10 位字母、数字、下划线或短横线" autocomplete="off" required>
        </label>
        <label>标题（可选）
          <input name="title" value="${escapeHtml(v.title || "")}" placeholder="默认取正文第一行" autocomplete="off">
        </label>
      </div>
      <div class="grid3">
        <label>语言
          <select name="lang">${langOptions}</select>
        </label>
        <label>有效期
          <select name="ttl">${ttlOptions}</select>
        </label>
        <label>口令（可选）
          <input name="password" type="password" autocomplete="new-password" placeholder="留空表示不设口令">
        </label>
      </div>
      <div class="checks">
        <label class="check"><input type="checkbox" name="overwrite"${v.overwrite ? " checked" : ""}> 覆盖已有内容</label>
        <label class="check"><input type="checkbox" name="clear_password"${v.clearPassword ? " checked" : ""}> 清除原有口令</label>
        <label class="check"><input type="checkbox" name="burn"${v.burn ? " checked" : ""}> 阅后即焚</label>
      </div>
      <label>正文
        <textarea name="content" rows="12" required>${escapeHtml(v.content || "")}</textarea>
      </label>
      <button type="submit">保存</button>
    </form>
    <h2>已保存的内容（${items.length}）</h2>
    ${list}
  </main>
  <a class="corner" href="/pastebin">返回取回页</a>`;
  const bodyExtra = `
<script nonce="${nonce}">
(function () {
  ${CLIENT_HELPERS_JS}
  formatLocalTimes();

  var el = document.getElementById("slug-input");
  if (el) {
    var selectOnMouseUp = false;
    el.addEventListener("focus", function () {
      selectOnMouseUp = true;
      el.select();
    });
    el.addEventListener("mouseup", function (e) {
      if (selectOnMouseUp) {
        e.preventDefault();
        selectOnMouseUp = false;
      }
    });
    el.addEventListener("keydown", function () {
      selectOnMouseUp = false;
    });
    el.addEventListener("blur", function () {
      selectOnMouseUp = false;
    });
  }

  document.querySelectorAll("[data-copy-path]").forEach(function (btn) {
    var timer = null;
    btn.addEventListener("click", function () {
      var fullUrl = location.origin + btn.getAttribute("data-copy-path");
      copyText(fullUrl).then(
        function () {
          btn.textContent = "已复制";
          btn.classList.add("copied");
          if (timer) clearTimeout(timer);
          timer = setTimeout(function () {
            btn.textContent = "复制链接";
            btn.classList.remove("copied");
          }, 1800);
        },
        function () {
          btn.textContent = "复制失败";
          if (timer) clearTimeout(timer);
          timer = setTimeout(function () {
            btn.textContent = "复制链接";
          }, 1800);
        }
      );
    });
  });
})();
</script>`;
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
  return htmlResponse(page("管理 · 文本分享", body, { bodyExtra }), 200, csp);
}

const CLIENT_HELPERS_JS = `
  function pad2(n) { return n < 10 ? "0" + n : String(n); }
  function formatLocalTimes() {
    document.querySelectorAll("time[datetime]").forEach(function (t) {
      var d = new Date(t.getAttribute("datetime"));
      if (isNaN(d.getTime())) return;
      t.textContent = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    });
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand("copy")) resolve();
        else reject(new Error("copy failed"));
      } catch (err) {
        reject(err);
      } finally {
        document.body.removeChild(ta);
      }
    });
  }
`;

function adminBanner(opts) {
  if (opts.error) return `<p class="error">${escapeHtml(opts.error)}</p>`;
  if (opts.ok === "created" && opts.slug) {
    const slug = escapeHtml(opts.slug);
    const href = `/p/${encodeURIComponent(opts.slug)}`;
    return `<p class="ok">已保存：<a href="${href}">/p/${slug}</a> · <button type="button" class="link-btn" data-copy-path="${escapeHtml(href)}">复制链接</button></p>`;
  }
  if (opts.ok === "deleted" && opts.slug) {
    return `<p class="ok">已删除：<code>${escapeHtml(opts.slug)}</code></p>`;
  }
  return "";
}

async function adminError(kv, message, values = {}) {
  return renderAdmin(kv, { error: message, values });
}
