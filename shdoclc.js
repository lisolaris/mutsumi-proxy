// /shdoclc/{code} 路由 —— 经典 IE（shdoclc.dll）错误页
// 页面内容不在 bundle 内：存于 assets/shdoclc/，经 ASSETS binding 取用，
// 由本模块映射到对应 HTTP 状态码后返回（保持"错误页附带真实状态码"语义）。
//
// 页面唯一来源: assets/shdoclc/*.html（图标已 base64 内嵌；小写连字符命名，
// 勿用裸 404.html——为 wrangler 保留名）。新增/修改页面直接编辑该目录。

// HTTP 状态码 → 页面映射（未列出的 4xx/5xx 落到 http_gen 通用错误页）
const CODE_MAP = {
  400: "http_400",
  403: "http_403",
  404: "http_404",
  406: "http_406",
  408: "servbusy",
  409: "servbusy",
  410: "http_410",
  500: "http_500",
  501: "http_501",
};

// 路径别名 → [页面, 返回状态码]
const ALIAS_MAP = {
  dns: ["dnserror", 502],
  syntax: ["syntax", 400],
  servbusy: ["servbusy", 408],
  gen: ["http_gen", 500],
};

// 页面 key → assets/shdoclc/ 下的文件名（下划线转连字符）
function pageFile(pageKey) {
  return `/shdoclc/${pageKey.replace(/_/g, "-")}.html`;
}

const HELP_TEXT = [
  "shdoclc - classic Internet Explorer error pages (icons embedded)",
  "",
  "Usage: /shdoclc/{code}",
  "",
  "Status codes:",
  "  /shdoclc/400        Bad Request",
  "  /shdoclc/403        Forbidden",
  "  /shdoclc/404        Not Found",
  "  /shdoclc/406        Not Acceptable",
  "  /shdoclc/408, 409   Server too busy",
  "  /shdoclc/410        Gone",
  "  /shdoclc/500        Internal Server Error",
  "  /shdoclc/501        Not Implemented",
  "  /shdoclc/{other}    any other 4xx/5xx code -> generic error page",
  "",
  "Aliases:",
  "  /shdoclc/dns        Cannot find server / DNS error (returns 502)",
  "  /shdoclc/syntax     Invalid syntax error (returns 400)",
  "  /shdoclc/servbusy   Server too busy (returns 408)",
  "  /shdoclc/gen        Generic error page (returns 500)",
].join("\n");

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const code = url.pathname.slice("/shdoclc/".length).replace(/\/+$/, "");

  if (code === "") {
    return new Response(HELP_TEXT + "\n", {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=3600",
        "Access-Control-Allow-Origin": "*",
      },
    });
  }

  let pageKey;
  let status;

  if (/^\d+$/.test(code)) {
    const n = parseInt(code, 10);
    // shdoclc 错误页仅覆盖 4xx/5xx 客户端与服务器错误
    if (n < 400 || n > 599) {
      return jsonResponse(
        {
          error: "Unsupported status code",
          hint: "shdoclc pages cover 400-599, e.g. /shdoclc/404. Aliases: dns, syntax, servbusy, gen. See /shdoclc/",
        },
        400
      );
    }
    pageKey = CODE_MAP[n] || "http_gen";
    status = n;
  } else {
    const alias = ALIAS_MAP[code.toLowerCase()];
    if (!alias) {
      return jsonResponse(
        {
          error: "Unknown page",
          hint: "See /shdoclc/ for available codes and aliases",
        },
        404
      );
    }
    [pageKey, status] = alias;
  }

  // 从 Static Assets 取页面内容
  let asset;
  try {
    asset = await env.ASSETS.fetch(new URL(pageFile(pageKey), request.url));
  } catch {
    return jsonResponse(
      { error: "ASSETS binding unavailable", hint: "Check [assets] config in wrangler.toml" },
      500
    );
  }
  if (!asset.ok) {
    return jsonResponse(
      { error: "Page asset missing", hint: pageFile(pageKey) },
      500
    );
  }

  // 套上真实状态码返回（资产本身以 200 服务，状态码由本路由决定）
  return new Response(asset.body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
