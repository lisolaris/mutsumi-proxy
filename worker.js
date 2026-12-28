import { handleRequest as ddnsHandler } from './ddns.js';
import { handleRequest as pastebinHandler } from './pastebin.js';
import { handleRequest as shdoclcHandler, notFoundPage as shdoclcNotFound } from './shdoclc.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // / 站点能力页（GitHub README 主题，静态资产: assets/home.html）
    if (url.pathname === "/") {
      let home;
      try {
        home = await env.ASSETS.fetch(new URL("/home.html", request.url));
      } catch {
        home = null;
      }
      if (!home || !home.ok) {
        return new Response("Home page asset missing (check [assets] config in wrangler.toml)", {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      }
      return new Response(home.body, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https://s3.sorali.org; base-uri 'none'; frame-ancestors 'none'"
        }
      });
    }

    // favicon: 代理返回并利用边缘缓存，失败时优雅返回 404
    if (url.pathname === "/favicon.ico") {
      try {
        const resp = await fetch("https://s3.sorali.org/image/cucumber.ico", {
          cf: { cacheTtl: 86400, cacheEverything: true },
          signal: AbortSignal.timeout(5000)
        });
        if (!resp.ok) {
          return new Response(null, { status: 404 });
        }
        const headers = new Headers();
        headers.set("Content-Type", resp.headers.get("Content-Type") || "image/x-icon");
        headers.set("Cache-Control", "public, max-age=2592000, immutable");
        return new Response(resp.body, { status: 200, headers });
      } catch {
        return new Response(null, { status: 404 });
      }
    }


    // teapot
    if (url.pathname === "/teapot")
      return new Response("I'm a cucumber", {
        status: 418,
        statusText: "I'm a cucumber",
        headers: {
          'Content-Type': 'text/plain; charset=utf-8'
        }
      });


// 检查是否匹配代理路径
if (url.pathname.startsWith("/cors/") || url.pathname.startsWith("/api/cors/")) {
    const origin = request.headers.get("Origin");

    // 可选 Origin 白名单（在 wrangler.toml [vars] 设置 CORS_ALLOWED_ORIGINS，逗号分隔）
    if (env.CORS_ALLOWED_ORIGINS) {
        const allowed = String(env.CORS_ALLOWED_ORIGINS)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        if (allowed.length > 0 && (!origin || !allowed.includes(origin))) {
            return new Response("Origin not allowed", { status: 403 });
        }
    }

    const corsHeaders = buildCorsHeaders(request, origin);

    // 1. 安全提取目标 URL（使用 indexOf 避免目标 URL 内含 /cors/ 时被 split 截断）
    const prefix = url.pathname.startsWith("/api/cors/") ? "/api/cors/" : "/cors/";
    const prefixIdx = url.href.indexOf(prefix);
    const targetUrlString = prefixIdx >= 0 ? url.href.slice(prefixIdx + prefix.length) : "";

    let targetUrl;
    try {
        targetUrl = new URL(targetUrlString);
    } catch {
        return new Response("Invalid URL after proxy prefix", { status: 400, headers: corsHeaders });
    }

    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
        return new Response("Only http and https URLs are allowed", { status: 400, headers: corsHeaders });
    }

    if (isBlockedProxyHost(targetUrl.hostname, url.hostname)) {
        return new Response("Target host is not allowed", { status: 403, headers: corsHeaders });
    }

    // 2. OPTIONS 预检请求响应
    if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 3. 构建代理请求参数，剥离敏感/站点级请求头
    const requestHeaders = new Headers(request.headers);
    for (const key of [...requestHeaders.keys()]) {
        const lower = key.toLowerCase();
        if (
            lower === "host" ||
            lower === "cookie" ||
            lower === "x-real-ip" ||
            lower.startsWith("cf-") ||
            lower.startsWith("x-forwarded-")
        ) {
            requestHeaders.delete(key);
        }
    }

    const fetchOptions = {
        method: request.method,
        headers: requestHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(15000)
    };

    // 仅在非 GET/HEAD 请求时挂载 body
    if (request.method !== "GET" && request.method !== "HEAD") {
        fetchOptions.body = request.body;
    }

    // 执行代理请求（捕获上游网络/超时异常，返回 502）
    let resp;
    try {
        resp = await fetch(targetUrl, fetchOptions);
    } catch (e) {
        console.error("[cors] upstream fetch failed:", e && e.message);
        return new Response("Upstream request failed", { status: 502, headers: corsHeaders });
    }

    // 4. 包装响应，补全规范兼容的 CORS 头
    const newHeaders = new Headers(resp.headers);
    for (const [k, v] of corsHeaders.entries()) {
        if (k.toLowerCase() === "vary") {
            const existing = newHeaders.get("Vary");
            if (!existing) newHeaders.set("Vary", v);
            else if (!existing.toLowerCase().includes(v.toLowerCase())) {
                newHeaders.set("Vary", `${existing}, ${v}`);
            }
        } else {
            newHeaders.set(k, v);
        }
    }

    return new Response(resp.body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: newHeaders
    });
}

  // /generate_204 产生一个204响应
  if (url.pathname.startsWith("/generate_204")) {
    return new Response(null, {
        status: 204,
        headers: {
            "Cache-Control": "public, max-age=3600"
        }
    });
  }

  // /dummy 产生一个200空响应
  if (url.pathname.startsWith("/dummy")) {
    return new Response(null, {
        status: 200,
        headers: {
            "Cache-Control": "public, max-age=3600"
        }
    });
  }


  // /echo 返回请求调试信息（IP、Headers、Geo 等）
  if (url.pathname === "/echo") {
    const { cf, headers } = request;
    const echo = {
      method: request.method,
      url: request.url,
      ip: headers.get("CF-Connecting-IP") || "unknown",
      userAgent: headers.get("User-Agent") || null,
      geo: cf ? {
        country: cf.country || null,
        city: cf.city || null,
        region: cf.region || null,
        timezone: cf.timezone || null,
        colo: cf.colo || null,
        asn: cf.asn || null,
        asOrganization: cf.asOrganization || null,
        httpProtocol: cf.httpProtocol || null,
        tlsVersion: cf.tlsVersion || null,
      } : null,
      headers: Object.fromEntries(headers.entries()),
    };
    return new Response(JSON.stringify(echo), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*"
      }
    });
  }

  // /status/<code> 返回指定的 HTTP 状态码
  if (url.pathname.startsWith("/status/")) {
    const codeStr = url.pathname.replace("/status/", "");
    const statusCode = parseInt(codeStr, 10);
    // 有效的 HTTP 状态码范围: 100-599
    if (isNaN(statusCode) || statusCode < 100 || statusCode > 599) {
      return new Response(JSON.stringify({
        error: "Invalid status code",
        hint: "Provide a number between 100 and 599, e.g. /status/418"
      }), {
        status: 400,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }
    const body = url.searchParams.get("body") || `${statusCode} ${getStatusText(statusCode)}`;
    return new Response(body, {
      status: statusCode,
      statusText: getStatusText(statusCode),
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*"
      }
    });
  }

  // /uuid 生成 UUID（纯文本，每行一个）
  if (url.pathname === "/uuid") {
    const countStr = url.searchParams.get("n");
    const count = countStr ? Math.min(Math.max(parseInt(countStr, 10) || 1, 1), 100) : 1;
    const uuids = Array.from({ length: count }, () => crypto.randomUUID());
    return new Response(uuids.join("\n") + "\n", {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store"
      }
    });
  }


  // /ddns/update/<subdomain> 更新 Cloudflare DNS 记录
  // 例如: /ddns/update/my-sub-domain
  if (url.pathname.startsWith("/ddns/update/"))
    return ddnsHandler(request, env);


  // /pastebin 取回界面与管理界面，/p/<slug> 为分享链接
  if (
    url.pathname === "/pastebin" ||
    url.pathname === "/pastebin/" ||
    url.pathname === "/pastebin/admin" ||
    url.pathname === "/pastebin/admin/" ||
    url.pathname.startsWith("/p/")
  )
    return pastebinHandler(request, env);


  // /shdoclc/{code} 返回带图标的经典 IE 错误页
  if (url.pathname === "/shdoclc" || url.pathname.startsWith("/shdoclc/"))
    return shdoclcHandler(request, env);


    // 404 Not Found for unmatched routes（经典 IE 404 页）
    return shdoclcNotFound(request, env);
  }
};

// 构建符合规范的 CORS 响应头（有 Origin 时回显并允许 credentials + Vary: Origin；无 Origin 时仅用 *）
function buildCorsHeaders(request, origin) {
  const headers = new Headers();
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD");
  headers.set(
    "Access-Control-Allow-Headers",
    request.headers.get("Access-Control-Request-Headers") || "*"
  );
  headers.set("Access-Control-Max-Age", "86400");
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Vary", "Origin");
  } else {
    headers.set("Access-Control-Allow-Origin", "*");
  }
  return headers;
}

// 拦截自环请求、回环地址与常见内网/链路本地地址
function isBlockedProxyHost(hostname, selfHostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (selfHostname && host === String(selfHostname).toLowerCase()) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

// 常见 HTTP 状态码对应的状态文本
function getStatusText(code) {
  const map = {
    100: "Continue", 101: "Switching Protocols", 102: "Processing",
    200: "OK", 201: "Created", 202: "Accepted", 203: "Non-Authoritative Information",
    204: "No Content", 205: "Reset Content", 206: "Partial Content",
    300: "Multiple Choices", 301: "Moved Permanently", 302: "Found",
    304: "Not Modified", 307: "Temporary Redirect", 308: "Permanent Redirect",
    400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
    405: "Method Not Allowed", 408: "Request Timeout", 409: "Conflict",
    410: "Gone", 418: "I'm a teapot", 422: "Unprocessable Entity",
    429: "Too Many Requests", 451: "Unavailable For Legal Reasons",
    500: "Internal Server Error", 502: "Bad Gateway", 503: "Service Unavailable",
    504: "Gateway Timeout",
  };
  return map[code] || "Unknown";
}
