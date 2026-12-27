// KV 绑定解析
//
// 代码里不硬编码任何 binding 名（DDNS_STATE / RiNG …），改名后无需改代码。
// 解析顺序：
//   1. env.KV_BINDING —— 显式配置的 binding 名（wrangler.toml 的 [vars]）
//   2. 自动探测 env 中唯一的 KV 命名空间绑定
// 两者都没有时返回 null，由调用方决定是否降级（DDNS 可降级到内存，Pastebin 不行）。
//
// 判定特征：
//   - 具备 get / getWithMetadata / put / delete / list：
//     getWithMetadata 可以把 KV 与 R2（同样有 get / put / delete / list）区分开。
//   - 不具备 fetch：
//     Fetcher 类绑定（[assets] 的静态资产绑定、service binding 等）现在同样
//     挂着 get / put / delete / list（2025-09 的 workerd 起如此，曾导致
//     "Multiple KV bindings found (RiNG, ASSETS)"），而 KV 命名空间没有 fetch，
//     以此排除。若日后 KV 也加了 fetch，请改用 [vars] KV_BINDING 显式指定。

function isKVNamespace(value) {
  return (
    value != null &&
    typeof value === "object" &&
    typeof value.get === "function" &&
    typeof value.getWithMetadata === "function" &&
    typeof value.put === "function" &&
    typeof value.delete === "function" &&
    typeof value.list === "function" &&
    typeof value.fetch !== "function"
  );
}

export function resolveKV(env) {
  const configured =
    typeof env.KV_BINDING === "string" ? env.KV_BINDING.trim() : "";

  if (configured) {
    const binding = env[configured];
    if (!isKVNamespace(binding)) {
      throw new Error(
        `KV_BINDING "${configured}" is not a KV namespace binding`
      );
    }
    return binding;
  }

  let candidates = [];
  try {
    candidates = Object.entries(env).filter(([, value]) => isKVNamespace(value));
  } catch {
    // 个别运行时下 env 不可枚举，视为未探测到，由调用方降级。
  }

  if (candidates.length === 1) return candidates[0][1];
  if (candidates.length > 1) {
    throw new Error(
      `Multiple KV bindings found (${candidates
        .map(([name]) => name)
        .join(", ")}); set KV_BINDING to choose one`
    );
  }
  return null;
}
