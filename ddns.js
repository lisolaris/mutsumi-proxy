// DDNS: 更新 Cloudflare DNS 记录
// 1:1 移植自 ddns-backend (FastAPI → Cloudflare Worker)
// 参考: ../ddns-backend/app/main.py, config.py, cloudflare.py, ip_utils.py

import { resolveKV } from "./kv.js";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const encoder = new TextEncoder();

// ── 配置解析 ──────────────────────────────────────────────

/**
 * 从 env.DDNS_CONFIG 解析配置
 * DDNS_CONFIG 格式 (JSON):
 *   { "zone_id": "global-zone-id",
 *     "tokens": {"tok1": ["sub1"]},
 *     "records": {"sub1": {"record_id":"...","name":"sub1.example.com","type":"A","ttl":120,"proxied":false,"zone_id":"..."}}
 *   }
 * zone_id 可全局设置，也可在每条 record 中覆盖
 */
function parseConfig(env) {
  if (!env.DDNS_CONFIG) {
    throw new Error("DDNS_CONFIG not set");
  }
  let raw;
  try {
    raw = JSON.parse(env.DDNS_CONFIG);
  } catch (e) {
    throw new Error("DDNS_CONFIG is not valid JSON");
  }

  // 验证 tokens
  const tokensRaw = raw.tokens || {};
  if (typeof tokensRaw !== "object" || Array.isArray(tokensRaw)) {
    throw new Error("DDNS_CONFIG: 'tokens' must be an object");
  }
  const tokens = {};
  for (const [token, allowed] of Object.entries(tokensRaw)) {
    const t = token.trim();
    if (!t) throw new Error("DDNS_CONFIG: empty token key in 'tokens'");
    const list = Array.isArray(allowed) ? allowed : [allowed];
    tokens[t] = list.map((s) => String(s).trim()).filter(Boolean);
  }

  // 验证 records
  const recordsRaw = raw.records || {};
  if (typeof recordsRaw !== "object" || Array.isArray(recordsRaw)) {
    throw new Error("DDNS_CONFIG: 'records' must be an object");
  }
  let hasPerRecordZone = false;
  const records = {};
  for (const [subdomain, cfg] of Object.entries(recordsRaw)) {
    const sd = subdomain.trim();
    if (typeof cfg !== "object" || cfg === null) {
      throw new Error(`DDNS_CONFIG: [records.${sd}] must be an object`);
    }
    const recordId = (cfg.record_id || "").trim();
    if (!recordId) {
      throw new Error(`DDNS_CONFIG: [records.${sd}] missing 'record_id'`);
    }
    const name = (cfg.name || sd).trim();
    const recordType = (cfg.type || "A").toUpperCase();
    if (recordType !== "A" && recordType !== "AAAA") {
      throw new Error(`DDNS_CONFIG: [records.${sd}] type must be 'A' or 'AAAA'`);
    }
    const recZone = (cfg.zone_id || "").trim() || null;
    if (recZone) hasPerRecordZone = true;
    records[sd] = {
      record_id: recordId,
      name: name,
      type: recordType,
      zone_id: recZone,
      ttl: cfg.ttl != null ? cfg.ttl : 120,
      proxied: !!cfg.proxied,
    };
  }

  // 验证 zone_id：优先 per-record 自有值，回退全局
  const zoneId = (raw.zone_id || "").trim() || null;
  if (!zoneId && !hasPerRecordZone) {
    throw new Error(
      "DDNS_CONFIG: set 'zone_id' globally or in each record"
    );
  }

  return {
    zone_id: zoneId,
    tokens: tokens,
    records: records,
    /** 查找记录配置 */
    lookupRecord(subdomain) {
      const r = this.records[subdomain];
      if (!r) throw new Error(`unknown subdomain: ${subdomain}`);
      return r;
    },
    /** 解析 zone_id: per-record 覆盖 → 全局 */
    zoneFor(subdomain) {
      const r = this.lookupRecord(subdomain);
      return r.zone_id || this.zone_id;
    },
  };
}

// ── IP 状态追踪（KV 持久化） ──────────────────────────────
// 使用 Cloudflare KV 存储上次更新的 IP，Worker 重启后仍可读取。
// KV 绑定由 resolveKV() 解析（KV_BINDING 显式配置或自动探测），
// 未配置/探测不到时自动降级为内存缓存（跨请求不持久）。
//
// key 统一加 `ddns:` 前缀，避免与其他功能的 key（如 Pastebin 的 `paste:`）混淆。

const _memFallback = new Map();

async function getLastIP(kv, subdomain) {
  if (kv) {
    try {
      const val = await kv.get(`ddns:ip:${subdomain}`);
      if (val != null) return val;
    } catch { /* 降级到内存 */ }
  }
  return _memFallback.get(subdomain) || null;
}

async function setLastIP(kv, subdomain, ip) {
  if (kv) {
    try {
      await kv.put(`ddns:ip:${subdomain}`, ip);
      return;
    } catch { /* 降级到内存 */ }
  }
  _memFallback.set(subdomain, ip);
}

// ── 子域名级别锁 ──────────────────────────────────────────

const _subdomainLocks = {};

function getLock(subdomain) {
  if (!_subdomainLocks[subdomain]) {
    _subdomainLocks[subdomain] = Promise.resolve();
  }
  return _subdomainLocks[subdomain];
}

/**
 * 简易异步互斥锁 (per-subdomain)
 * 确保同一子域名的更新请求串行执行
 */
async function withLock(subdomain, fn) {
  const prev = getLock(subdomain);
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  _subdomainLocks[subdomain] = next;
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (_subdomainLocks[subdomain] === next) {
      delete _subdomainLocks[subdomain];
    }
  }
}

// ── 辅助函数 ──────────────────────────────────────────────

function parseBool(value) {
  if (value === true || value === false) return value;
  if (value == null) return false;
  return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

// 常量时间字符串比较，避免按字符提前返回泄露前缀
function timingSafeEqualStr(a, b) {
  const ab = encoder.encode(String(a));
  const bb = encoder.encode(String(b));
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}

// ── 认证 ──────────────────────────────────────────────────

/**
 * Bearer token 验证 + 子域名权限检查（常量时间比较所有已配置 token）
 * 返回 { ok, status?, error?, token? }
 */
function authenticate(authHeader, subdomain, config) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const token = authHeader.slice(7).trim();
  let matchedAllowed = null;
  for (const [configuredToken, allowed] of Object.entries(config.tokens)) {
    if (timingSafeEqualStr(token, configuredToken)) {
      matchedAllowed = allowed;
    }
  }

  if (!matchedAllowed) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const allowedList = Array.isArray(matchedAllowed)
    ? matchedAllowed
    : [matchedAllowed];
  if (!allowedList.includes(subdomain)) {
    return { ok: false, status: 403, error: "Forbidden" };
  }

  return { ok: true, token };
}

// ── IP 解析 ──────────────────────────────────────────────

/**
 * 解析客户端 IP
 * 优先级: ?ip= 显式指定 > CF-Connecting-IP > X-Forwarded-For
 */
function resolveClientIP(request, explicitIP) {
  if (explicitIP) {
    return { value: explicitIP, source: "query" };
  }

  const cfIP = request.headers.get("CF-Connecting-IP");
  if (cfIP) {
    return { value: cfIP, source: "cf-connecting-ip" };
  }

  const xff = request.headers.get("X-Forwarded-For");
  if (xff) {
    const first = xff.split(",")[0].trim();
    if (first) {
      return { value: first, source: "x-forwarded-for" };
    }
  }

  return null;
}

function isValidIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const part = m[i];
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function isValidIPv6(ip) {
  if (!ip || !ip.includes(":") || ip.includes(":::")) return false;
  const halves = ip.split("::");
  if (halves.length > 2) return false;
  const parseSide = (side) => (side === "" ? [] : side.split(":"));
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];

  // 支持末尾 IPv4 映射形式（如 ::ffff:192.0.2.1）
  let ipv4Tail = 0;
  const targetSide = halves.length === 2 && right.length > 0 ? right : left;
  if (targetSide.length > 0 && targetSide[targetSide.length - 1].includes(".")) {
    const last = targetSide.pop();
    if (!isValidIPv4(last)) return false;
    ipv4Tail = 2;
  }

  const allGroups = left.concat(right);
  for (const g of allGroups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return false;
  }
  const totalGroups = allGroups.length + ipv4Tail;
  return halves.length === 2 ? totalGroups < 8 : totalGroups === 8;
}

/**
 * 验证 IP 格式合法且与记录类型匹配
 */
function validateIPForRecordType(ip, recordType) {
  const trimmed = String(ip || "").trim();
  if (recordType === "A") {
    if (isValidIPv6(trimmed)) {
      return { ok: false, error: "IPv6 address is not valid for A record" };
    }
    if (!isValidIPv4(trimmed)) {
      return { ok: false, error: "Invalid IPv4 address" };
    }
    return { ok: true };
  }
  if (recordType === "AAAA") {
    if (isValidIPv4(trimmed)) {
      return { ok: false, error: "IPv4 address is not valid for AAAA record" };
    }
    if (!isValidIPv6(trimmed)) {
      return { ok: false, error: "Invalid IPv6 address" };
    }
    return { ok: true };
  }
  return { ok: false, error: `Unsupported record type: ${recordType}` };
}

// ── Cloudflare API ────────────────────────────────────────

/**
 * 调用 Cloudflare API 更新 DNS 记录
 * PUT /zones/{zone_id}/dns_records/{record_id}
 */
async function updateDNSRecord(apiToken, zoneId, record, ip) {
  const url = `${CF_API_BASE}/zones/${zoneId}/dns_records/${record.record_id}`;
  const payload = {
    type: record.type,
    name: record.name,
    content: ip,
    ttl: record.ttl,
    proxied: record.proxied,
  };

  let resp;
  try {
    resp = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw new Error(`Cloudflare API request failed: ${e.message}`);
  }

  const rawText = await resp.text();
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    throw new Error(
      `Cloudflare API returned non-JSON response (HTTP ${resp.status}): ${rawText.slice(0, 1024)}`
    );
  }

  if (!resp.ok || !body.success) {
    const cfErrors = (body.errors || [])
      .map((e) => `cf_code=${e.code} cf_message=${e.message}`)
      .join(" ");
    const msg = body.errors
      ? body.errors.map((e) => e.message).join("; ")
      : `HTTP ${resp.status}`;
    throw new Error(`Cloudflare API error: ${msg}${cfErrors ? " " + cfErrors : ""}`);
  }

  return { status_code: resp.status };
}

// ── 请求入口 ──────────────────────────────────────────────

/**
 * DDNS 更新请求处理
 * 使用方式:
 *   GET  /ddns/update/<subdomain>[?ip=...][&force=true]
 *   POST /ddns/update/<subdomain>[?ip=...][&force=true]
 */
export async function handleRequest(request, env) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return new Response(
      JSON.stringify({ success: false, error: "Method Not Allowed" }),
      {
        status: 405,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Allow: "GET, POST",
        },
      }
    );
  }

  const url = new URL(request.url);

  // ── 从路径提取子域名 ──────────────────────────────────
  // /ddns/update/<subdomain> → subdomain
  const pathParts = url.pathname.split("/");
  // pathParts = ["", "ddns", "update", "subdomain"]
  // 后面可能还有尾随斜杠或其他路径，只取第一段
  const subdomain = pathParts.length >= 4 ? pathParts[3] : null;

  if (!subdomain) {
    return new Response(
      JSON.stringify({ success: false, error: "missing subdomain in URL path" }),
      { status: 400, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  // ── 解析配置 ──────────────────────────────────────────
  let config;
  try {
    config = parseConfig(env);
  } catch (e) {
    return new Response(JSON.stringify({ success: false, error: e.message }), {
      status: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // ── 解析 KV 绑定（IP 状态缓存，可选） ────────────────
  // 绑定名不做硬编码；解析失败只影响「IP 未变则跳过」的优化，
  // 因此这里降级为内存状态，而不是让整个请求失败。
  let kv = null;
  try {
    kv = resolveKV(env);
  } catch (e) {
    console.warn(`[ddns] ${e.message}; falling back to in-memory state`);
  }

  // ── 认证 ──────────────────────────────────────────────
  const auth = authenticate(request.headers.get("Authorization"), subdomain, config);
  if (!auth.ok) {
    return new Response(JSON.stringify({ success: false, error: auth.error }), {
      status: auth.status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // ── 查找记录配置 ──────────────────────────────────────
  let record;
  try {
    record = config.lookupRecord(subdomain);
  } catch (e) {
    return new Response(
      JSON.stringify({ success: false, error: `Subdomain '${subdomain}' not configured` }),
      { status: 404, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  // ── 解析 zone_id ──────────────────────────────────────
  const zoneId = config.zoneFor(subdomain);

  // ── 解析 IP ──────────────────────────────────────────
  const explicitIP = url.searchParams.get("ip");
  const resolvedIP = resolveClientIP(request, explicitIP);
  if (!resolvedIP) {
    return new Response(
      JSON.stringify({ success: false, error: "Unable to determine client IP" }),
      { status: 400, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  // ── 验证 IP 类型 ────────────────────────────────────
  const ipValid = validateIPForRecordType(resolvedIP.value, record.type);
  if (!ipValid.ok) {
    return new Response(JSON.stringify({ success: false, error: ipValid.error }), {
      status: 400,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  // ── 检查 API Token ──────────────────────────────────
  const apiToken = env.CF_API_TOKEN;
  if (!apiToken) {
    return new Response(
      JSON.stringify({ success: false, error: "CF_API_TOKEN not configured" }),
      { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  }

  const currentIP = resolvedIP.value;
  const forced = parseBool(url.searchParams.get("force"));

  // ── 带锁执行更新 ────────────────────────────────────
  return withLock(subdomain, async () => {
    const previousIP = await getLastIP(kv, subdomain);

    // IP 未变且未强制 → 跳过
    if (!forced && previousIP === currentIP) {
      return new Response(
        JSON.stringify({
          success: true,
          record: record.name,
          type: record.type,
          ip: currentIP,
          ip_source: resolvedIP.source,
          changed: false,
          cloudflare_called: false,
          forced: false,
          previous_ip: previousIP,
        }),
        { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }
      );
    }

    // ── 调 Cloudflare API ────────────────────────────
    let result;
    try {
      result = await updateDNSRecord(apiToken, zoneId, record, currentIP);
    } catch (e) {
      console.error(`[ddns] update failed for ${subdomain}:`, e && e.message);
      return new Response(
        JSON.stringify({ success: false, error: "Cloudflare API request failed" }),
        { status: 502, headers: { "Content-Type": "application/json; charset=utf-8" } }
      );
    }

    // 保存当前 IP 到 KV
    await setLastIP(kv, subdomain, currentIP);

    return new Response(
      JSON.stringify({
        success: true,
        record: record.name,
        type: record.type,
        ip: currentIP,
        ip_source: resolvedIP.source,
        changed: previousIP !== currentIP || forced,
        cloudflare_called: true,
        forced: forced,
        previous_ip: previousIP,
        cloudflare_status: result.status_code,
      }),
      { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }
    );
  });
}
