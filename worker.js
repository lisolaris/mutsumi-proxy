import { handleRequest as ddnsHandler } from './ddns.js';
import { handleRequest as pastebinHandler } from './pastebin.js';
import { handleRequest as shdoclcHandler, notFoundPage as shdoclcNotFound } from './shdoclc.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const css_paths = ["/bing.css", "/bing-no-logo.css", "/bing-no-logo-search.css"]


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
          "Content-Security-Policy": "img-src 'self' https://s3.sorali.org"
        }
      });
    }

    // favicon: 代理返回，避免跨域 CSP 问题
    if (url.pathname === "/favicon.ico") {
      const resp = await fetch("https://s3.sorali.org/image/cucumber.ico");
      const newResp = new Response(resp.body, resp);
      newResp.headers.set("Cache-Control", "public, max-age=2592000, immutable");
      return newResp;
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
    
    // 1. 动态安全地提取目标 URL
    const prefix = url.pathname.startsWith("/api/cors/") ? "/api/cors/" : "/cors/";
    const targetUrlString = url.toString().split(prefix)[1];

    let targetUrl;
    try {
        targetUrl = new URL(targetUrlString);
    } catch (e) {
        return new Response("Invalid URL after proxy prefix", { status: 400 });
    }

    // 2. 完善 OPTIONS 预检请求响应
    if (request.method === "OPTIONS") {
        return new Response(null, {
            status: 204,
            headers: {
                "Access-Control-Allow-Origin": request.headers.get("Origin") || "*",
                "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, HEAD",
                // 动态允许前端请求带过来的所有自定义 Headers
                "Access-Control-Allow-Headers": request.headers.get("Access-Control-Request-Headers") || "*",
                "Access-Control-Max-Age": "86400",
                "Access-Control-Allow-Credentials": "true"
            }
        });
    }

    // 3. 构建代理请求参数
    const requestHeaders = new Headers(request.headers);
    requestHeaders.delete("host");

    const fetchOptions = {
        method: request.method,
        headers: requestHeaders,
        redirect: 'follow'
    };

    // 避坑：仅在非 GET/HEAD 请求时才挂载 body
    if (request.method !== "GET" && request.method !== "HEAD") {
        fetchOptions.body = request.body;
    }

    // 执行代理请求
    const resp = await fetch(targetUrl, fetchOptions);

    // 4. 包装响应，重写并补全 CORS 头
    const newHeaders = new Headers(resp.headers);
    newHeaders.set("Access-Control-Allow-Origin", request.headers.get("Origin") || "*");
    newHeaders.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, HEAD");
    newHeaders.set("Access-Control-Allow-Headers", request.headers.get("Access-Control-Request-Headers") || "*");
    newHeaders.set("Access-Control-Max-Age", "86400");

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
