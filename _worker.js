"use strict";

/**
 * Hugging Face / Xet all-through-Worker download proxy.
 *
 * 功能：
 * - 只读代理：GET / HEAD / OPTIONS
 * - Hugging Face Hub、Xet、LFS、HF AWS CDN 下载经 Worker
 * - 未来未知 HTTPS 重定向域名也可经短期签名 URL 继续走 Worker
 * - 不把 Cookie / Authorization 转发到 CDN、对象存储或未知外部域名
 * - 支持 Range 分段下载
 *
 * 密钥策略：
 * - 优先使用 Cloudflare Worker env.PROXY_SIGNING_KEY
 * - 未配置环境变量时，使用 FALLBACK_PROXY_SIGNING_KEY
 *
 * 不支持：
 * - 上传模型
 * - 提交、删除仓库内容
 * - Xet 写入 token
 * - 通用用户自定义 ?url= 开放代理
 */

const VERSION =
  "hf-download-proxy/2026-07-05-v5-env-priority-fallback-key";

const INTERNAL_PREFIX = "/_hf_proxy";

const DYNAMIC_URL_TTL_SECONDS = 300;
const MAX_XET_TOKEN_BYTES = 256 * 1024;
const STREAM_TAIL_BYTES = 16 * 1024;

/*
 * 仅用于没有配置 Cloudflare Secret 时的兜底。
 *
 * 若此代码公开，任何人都能看到这个 key。
 * 正式使用时，请在 Cloudflare Worker Variables and Secrets 中设置：
 *
 * PROXY_SIGNING_KEY = 你自己的随机长字符串
 *
 * 设置后会自动优先使用环境变量，不会使用此 fallback。
 */
const FALLBACK_PROXY_SIGNING_KEY =
  "7fb78508da51bf93c3c370c12e0d6f15ac56388247f914df9d5ecad2e0a2a243";

/*
 * 按实际 key 缓存 CryptoKey。
 *
 * 不使用单一全局 hmacKeyPromise，
 * 避免环境变量改动后仍复用旧 key。
 */
const hmacKeyCache = new Map();

const ROUTES = Object.freeze({
  HEALTH: `${INTERNAL_PREFIX}/healthz`,

  // 已识别的 HF CDN / Blob 入口。
  BLOB_PREFIX: `${INTERNAL_PREFIX}/blob/`,

  // 未知未来上游，仅接受 Worker 生成的 HMAC 短期签名 URL。
  EXTERNAL: `${INTERNAL_PREFIX}/external`,

  CAS_BRIDGE: `${INTERNAL_PREFIX}/xet/cas-bridge`,
  CAS_SERVER_XETHUB: `${INTERNAL_PREFIX}/xet/cas-server-xethub`,
  CAS_SERVER_HF: `${INTERNAL_PREFIX}/xet/cas-server-hf`,
  TRANSFER: `${INTERNAL_PREFIX}/xet/transfer`,
});

const ORIGINS = Object.freeze({
  hub: "https://huggingface.co",

  casBridge: "https://cas-bridge.xethub.hf.co",
  casServerXetHub: "https://cas-server.xethub.hf.co",
  casServerHf: "https://cas-server.hf.co",
  transfer: "https://transfer.xethub.hf.co",
});

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const REDIRECT_STATUSES = new Set([
  301,
  302,
  303,
  307,
  308,
]);

/*
 * 已知 Hugging Face LFS / CDN host。
 *
 * 未来遇到未知 CDN 不必预先加到这里：
 * 上游返回的未知 HTTPS Location 会自动转为
 * /_hf_proxy/external?u=...&e=...&s=...
 */
const STATIC_BLOB_HOSTS = new Set([
  "cdn-lfs.hf.co",
  "cdn-lfs-us-1.hf.co",
  "cdn-lfs-eu-1.hf.co",
  "cdn-lfs.huggingface.co",
]);

const FORWARDED_HEADER_REMOVALS = [
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",

  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",

  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
];

/*
 * JSON / HTML-like body 经 Worker 改写后，
 * 原始内容相关 header 不再可信，必须清除。
 */
const MODIFIED_BODY_HEADER_REMOVALS = [
  "content-length",
  "content-encoding",
  "etag",
  "content-md5",
  "digest",
  "accept-ranges",
];

/*
 * Blob / Transfer / External 最终可能跟随跳转到：
 * - AWS CDN
 * - CloudFront
 * - S3
 * - 未来对象存储
 *
 * 因此只透传下载、Range、缓存校验相关头。
 * 不透传 Authorization、Cookie、Referer。
 */
const BLOB_HEADER_ALLOWLIST = [
  "accept",
  "accept-language",
  "cache-control",

  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",

  "range",
  "user-agent",
];

export default {
  async fetch(request, env = {}) {
    const clientUrl = new URL(request.url);

    const signingKey = getSigningKey(env);

    if (!READ_METHODS.has(request.method)) {
      return errorResponse(
        405,
        "This proxy is read-only. Only GET, HEAD and OPTIONS are allowed.",
        {
          Allow: "GET, HEAD, OPTIONS",
        },
      );
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: baseHeaders({
          Allow: "GET, HEAD, OPTIONS",
          "Cache-Control": "no-store",
        }),
      });
    }

    if (clientUrl.pathname === ROUTES.HEALTH) {
      return healthResponse(request.method, env);
    }

    let route;

    try {
      route = await resolveRoute(clientUrl, signingKey);
    } catch (error) {
      return errorResponse(
        400,
        error instanceof Error
          ? error.message
          : "Invalid proxy route.",
      );
    }

    if (!route) {
      return errorResponse(404, "Unknown internal proxy route.");
    }

    /*
     * Xet write token 虽然可能是 GET，
     * 但属于写入链路，必须显式禁用。
     */
    if (
      route.kind === "hub" &&
      clientUrl.pathname.includes("/xet-write-token/")
    ) {
      return errorResponse(
        403,
        "Xet write-token endpoints are not exposed by this read-only proxy.",
      );
    }

    try {
      return await proxyReadRequest(
        request,
        clientUrl,
        route,
        signingKey,
      );
    } catch {
      /*
       * 不回显：
       * - 上游完整 URL
       * - 签名 URL
       * - Cookie
       * - Authorization
       * - HF Token
       */
      return errorResponse(502, "Upstream request failed.", {
        "X-HF-Proxy-Error": "upstream_fetch_failed",
      });
    }
  },
};

/**
 * 优先使用 Cloudflare Secret / Variable。
 * 未配置时回退到脚本内固定 key。
 */
function getSigningKey(env) {
  const envKey =
    typeof env?.PROXY_SIGNING_KEY === "string"
      ? env.PROXY_SIGNING_KEY.trim()
      : "";

  return envKey || FALLBACK_PROXY_SIGNING_KEY;
}

/**
 * 解析客户端请求路径，确定固定或签名后的上游。
 */
async function resolveRoute(clientUrl, signingKey) {
  const { pathname, search } = clientUrl;

  /*
   * 未知外部目标。
   *
   * 必须携带 Worker 签发的 u / e / s 参数。
   * 不存在有效签名时无法变成通用 ?url= 代理。
   */
  if (pathname === ROUTES.EXTERNAL) {
    return {
      kind: "external",
      upstreamUrl: await verifySignedExternalTarget(
        clientUrl,
        signingKey,
      ),
    };
  }

  /*
   * 已知 HF Blob/CDN host。
   *
   * 路径格式：
   * /_hf_proxy/blob/us.aws.cdn.hf.co/xet-bridge-us/...
   */
  if (pathname.startsWith(ROUTES.BLOB_PREFIX)) {
    const rest = pathname.slice(ROUTES.BLOB_PREFIX.length);
    const firstSlash = rest.indexOf("/");

    if (firstSlash <= 0) {
      throw new Error("Invalid blob proxy path.");
    }

    const host = normalizeHost(rest.slice(0, firstSlash));
    const targetPath = rest.slice(firstSlash);

    if (!isKnownBlobHost(host)) {
      throw new Error("Blob upstream host is not allowed.");
    }

    return {
      kind: "blob",
      upstreamUrl: new URL(
        `https://${host}${targetPath}${search}`,
      ),
    };
  }

  const fixedRoute = resolveFixedXetRoute(pathname, search);

  if (fixedRoute) {
    return fixedRoute;
  }

  /*
   * 防止未知 /_hf_proxy/* 路径退回 Hugging Face Hub。
   */
  if (
    pathname === INTERNAL_PREFIX ||
    pathname.startsWith(`${INTERNAL_PREFIX}/`)
  ) {
    return null;
  }

  /*
   * 普通请求默认转发 Hugging Face Hub。
   */
  return {
    kind: "hub",
    upstreamUrl: new URL(`${ORIGINS.hub}${pathname}${search}`),
  };
}

function resolveFixedXetRoute(pathname, search) {
  const candidates = [
    [ROUTES.CAS_BRIDGE, "casBridge", ORIGINS.casBridge],
    [
      ROUTES.CAS_SERVER_XETHUB,
      "casServer",
      ORIGINS.casServerXetHub,
    ],
    [
      ROUTES.CAS_SERVER_HF,
      "casServer",
      ORIGINS.casServerHf,
    ],
    [ROUTES.TRANSFER, "transfer", ORIGINS.transfer],
  ];

  for (const [prefix, kind, origin] of candidates) {
    if (
      pathname === prefix ||
      pathname.startsWith(`${prefix}/`)
    ) {
      const suffix = pathname.slice(prefix.length) || "/";

      return {
        kind,
        upstreamUrl: new URL(`${origin}${suffix}${search}`),
      };
    }
  }

  return null;
}

/**
 * 执行上游只读请求，并按路径类型处理 redirect、header 与 JSON。
 */
async function proxyReadRequest(
  request,
  clientUrl,
  route,
  signingKey,
) {
  const rewriteXetToken =
    route.kind === "hub" &&
    request.method === "GET" &&
    isXetReadTokenPath(clientUrl.pathname);

  const rewriteCasJson =
    route.kind === "casServer" &&
    request.method === "GET";

  const upstreamHeaders = buildUpstreamHeaders(
    request.headers,
    route.kind,
    rewriteXetToken || rewriteCasJson,
  );

  /*
   * Hub / CAS:
   * - redirect: manual
   * - 让 Worker 看见 3xx 后改写 Location
   *
   * Blob / Transfer / External:
   * - redirect: follow
   * - Worker 跟随最终对象存储跳转
   * - 文件数据经 Worker 流式返回客户端
   */
  const redirect =
    route.kind === "blob" ||
    route.kind === "transfer" ||
    route.kind === "external"
      ? "follow"
      : "manual";

  const upstreamResponse = await fetch(route.upstreamUrl, {
    method: request.method,
    headers: upstreamHeaders,
    redirect,
  });

  const responseHeaders = new Headers(upstreamResponse.headers);

  /*
   * 禁止上游在代理域名写入 Hugging Face Cookie。
   */
  responseHeaders.delete("set-cookie");

  await rewriteResponseHeaders(
    responseHeaders,
    upstreamResponse.status,
    route.upstreamUrl,
    clientUrl.origin,
    signingKey,
  );

  if (rewriteXetToken && isJsonResponse(upstreamResponse)) {
    return rewriteXetTokenResponse(
      upstreamResponse,
      responseHeaders,
      clientUrl.origin,
      signingKey,
    );
  }

  if (
    rewriteCasJson &&
    isJsonResponse(upstreamResponse) &&
    upstreamResponse.body
  ) {
    return rewriteCasJsonResponse(
      upstreamResponse,
      responseHeaders,
      clientUrl.origin,
      signingKey,
    );
  }

  responseHeaders.set("X-Content-Type-Options", "nosniff");
  responseHeaders.set("X-HF-Proxy-Version", VERSION);
  responseHeaders.set("X-HF-Proxy-Data-Path", "worker");

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}

/**
 * 构造上游请求头。
 */
function buildUpstreamHeaders(
  incomingHeaders,
  routeKind,
  bodyWillBeRewritten,
) {
  /*
   * 最终大文件或对象存储请求：
   * - 只保留 Range 等必要头
   * - 绝不把 HF Authorization / Cookie 带去 CDN 或 S3
   */
  if (
    routeKind === "blob" ||
    routeKind === "transfer" ||
    routeKind === "external"
  ) {
    const headers = new Headers();

    for (const name of BLOB_HEADER_ALLOWLIST) {
      const value = incomingHeaders.get(name);

      if (value) {
        headers.set(name, value);
      }
    }

    return headers;
  }

  /*
   * Hub / CAS 等受控上游可保留客户端 Authorization，
   * 以支持私有模型和 gated model。
   */
  const headers = new Headers(incomingHeaders);

  for (const name of FORWARDED_HEADER_REMOVALS) {
    headers.delete(name);
  }

  /*
   * 不做代理域名 Cookie 登录态转发。
   *
   * 私有模型应由客户端主动发：
   * Authorization: Bearer hf_xxx
   */
  headers.delete("cookie");
  headers.delete("origin");
  headers.delete("referer");

  /*
   * 即将修改 JSON body 时，要求上游给明文，
   * 避免 Content-Encoding 和实际 body 不一致。
   */
  if (bodyWillBeRewritten) {
    headers.set("accept-encoding", "identity");
  }

  return headers;
}

/**
 * 改写 Location、x-xet-cas-url、Link。
 */
async function rewriteResponseHeaders(
  headers,
  status,
  upstreamUrl,
  proxyOrigin,
  signingKey,
) {
  const location = headers.get("location");

  if (location && REDIRECT_STATUSES.has(status)) {
    const rewritten = await rewriteOutgoingUrl(
      location,
      upstreamUrl,
      proxyOrigin,
      signingKey,
    );

    headers.set("location", rewritten);

    /*
     * 302 内容中若携带签名 URL，
     * 不能被 CDN 按原始逻辑长期缓存。
     */
    if (rewritten !== location) {
      headers.set("cache-control", "no-store");
    }
  }

  const xetCasUrl = headers.get("x-xet-cas-url");

  if (xetCasUrl) {
    headers.set(
      "x-xet-cas-url",
      await rewriteOutgoingUrl(
        xetCasUrl,
        upstreamUrl,
        proxyOrigin,
        signingKey,
      ),
    );
  }

  const linkHeader = headers.get("link");

  if (linkHeader) {
    headers.set(
      "link",
      await rewriteLinkHeader(
        linkHeader,
        upstreamUrl,
        proxyOrigin,
        signingKey,
      ),
    );
  }
}

/**
 * 重写 RFC Link header 中的 URL。
 */
async function rewriteLinkHeader(
  linkHeader,
  upstreamUrl,
  proxyOrigin,
  signingKey,
) {
  const pattern = /<([^>]+)>/g;

  let output = "";
  let lastIndex = 0;
  let match;

  while ((match = pattern.exec(linkHeader)) !== null) {
    output += linkHeader.slice(lastIndex, match.index);

    const rewritten = await rewriteOutgoingUrl(
      match[1],
      upstreamUrl,
      proxyOrigin,
      signingKey,
    );

    output += `<${rewritten}>`;

    lastIndex = match.index + match[0].length;
  }

  return output + linkHeader.slice(lastIndex);
}

/**
 * 将已知 HF/Xet/CDN URL 改写回当前 Worker。
 *
 * 未知但合法的公网 HTTPS URL：
 * - 转为短期签名的 /_hf_proxy/external URL
 * - 客户端不能手工传任意目标地址
 */
async function rewriteOutgoingUrl(
  rawUrl,
  baseUrl,
  proxyOrigin,
  signingKey,
) {
  let destination;

  try {
    destination = new URL(rawUrl, baseUrl);
  } catch {
    return rawUrl;
  }

  /*
   * 不是 https 或带 user:pass@host 的 URL，
   * 不进行代理改写。
   */
  if (
    destination.protocol !== "https:" ||
    destination.username ||
    destination.password
  ) {
    return rawUrl;
  }

  const host = normalizeHost(destination.hostname);

  const suffix =
    `${destination.pathname}${destination.search}${destination.hash}`;

  if (host === "huggingface.co") {
    return `${proxyOrigin}${suffix}`;
  }

  if (isKnownBlobHost(host)) {
    return `${proxyOrigin}${ROUTES.BLOB_PREFIX}${host}${suffix}`;
  }

  if (host === "cas-bridge.xethub.hf.co") {
    return `${proxyOrigin}${ROUTES.CAS_BRIDGE}${suffix}`;
  }

  if (host === "cas-server.xethub.hf.co") {
    return `${proxyOrigin}${ROUTES.CAS_SERVER_XETHUB}${suffix}`;
  }

  if (host === "cas-server.hf.co") {
    return `${proxyOrigin}${ROUTES.CAS_SERVER_HF}${suffix}`;
  }

  if (host === "transfer.xethub.hf.co") {
    return `${proxyOrigin}${ROUTES.TRANSFER}${suffix}`;
  }

  /*
   * 未来未知 CDN、CloudFront、对象存储等。
   */
  return createSignedExternalUrl(
    destination,
    proxyOrigin,
    signingKey,
  );
}

/**
 * 改写 xet-read-token 返回中的 casUrl。
 */
async function rewriteXetTokenResponse(
  response,
  responseHeaders,
  proxyOrigin,
  signingKey,
) {
  try {
    const text = await readTextWithLimit(
      response.clone(),
      MAX_XET_TOKEN_BYTES,
    );

    const payload = JSON.parse(text);

    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload)
    ) {
      throw new Error("Unexpected Xet token JSON.");
    }

    if (typeof payload.casUrl === "string") {
      payload.casUrl = await rewriteOutgoingUrl(
        payload.casUrl,
        ORIGINS.hub,
        proxyOrigin,
        signingKey,
      );
    }

    const headers = headersForChangedBody(responseHeaders);

    headers.set("content-type", "application/json; charset=utf-8");
    headers.set("cache-control", "no-store");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-HF-Proxy-Version", VERSION);
    headers.set("X-HF-Proxy-Data-Path", "worker");

    return new Response(JSON.stringify(payload), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    /*
     * CAS URL 若无法可靠改写，不静默绕过 Worker。
     */
    return errorResponse(
      502,
      "Unable to safely rewrite Xet token response.",
      {
        "X-HF-Proxy-Error": "xet_token_rewrite_failed",
      },
    );
  }
}

/**
 * 流式改写 CAS reconstruction JSON。
 *
 * 不 JSON.parse 整个响应，以避免大模型 metadata 被整体缓冲到 Worker 内存。
 */
function rewriteCasJsonResponse(
  response,
  responseHeaders,
  proxyOrigin,
  signingKey,
) {
  const transformedBody = response.body.pipeThrough(
    createCasJsonRewriter(
      ORIGINS.casServerXetHub,
      proxyOrigin,
      signingKey,
    ),
  );

  const headers = headersForChangedBody(responseHeaders);

  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-HF-Proxy-Version", VERSION);
  headers.set("X-HF-Proxy-Data-Path", "worker");

  return new Response(transformedBody, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * 对 CAS JSON 内的普通 / 转义 HTTPS URL 进行流式替换。
 */
function createCasJsonRewriter(
  baseUrl,
  proxyOrigin,
  signingKey,
) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  let carry = "";

  return new TransformStream({
    async transform(chunk, controller) {
      carry += decoder.decode(chunk, { stream: true });

      if (carry.length <= STREAM_TAIL_BYTES) {
        return;
      }

      const proposedCut = carry.length - STREAM_TAIL_BYTES;
      const safeCut = findSafeTextCut(carry, proposedCut);

      const ready = carry.slice(0, safeCut);
      carry = carry.slice(safeCut);

      if (ready) {
        const rewritten = await rewriteJsonTextUrls(
          ready,
          baseUrl,
          proxyOrigin,
          signingKey,
        );

        controller.enqueue(encoder.encode(rewritten));
      }
    },

    async flush(controller) {
      carry += decoder.decode();

      if (carry) {
        const rewritten = await rewriteJsonTextUrls(
          carry,
          baseUrl,
          proxyOrigin,
          signingKey,
        );

        controller.enqueue(encoder.encode(rewritten));
      }
    },
  });
}

/**
 * 处理 JSON 文本中的：
 *
 * 普通 URL：
 * https://host/path
 *
 * 转义 URL：
 * https:\/\/host\/path
 */
async function rewriteJsonTextUrls(
  text,
  baseUrl,
  proxyOrigin,
  signingKey,
) {
  /*
   * 先改写普通 URL。
   *
   * URL 不包含：
   * - 双引号
   * - 空格
   * - 反斜杠
   *
   * 因此不会吞掉 JSON 字符串结束符。
   */
  let output = await replaceAsync(
    text,
    /https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g,
    async (rawUrl) =>
      rewriteOutgoingUrl(
        rawUrl,
        baseUrl,
        proxyOrigin,
        signingKey,
      ),
  );

  /*
   * 再处理 JSON 中的 \/ 转义 URL。
   */
  output = await replaceAsync(
    output,
    /https:\\\/\\\/(?:[A-Za-z0-9._~:%?#[\]@!$&'()*+,;=-]|\\\/)+/g,
    async (escapedUrl) => {
      const normalUrl = escapedUrl.replaceAll("\\/", "/");

      const rewritten = await rewriteOutgoingUrl(
        normalUrl,
        baseUrl,
        proxyOrigin,
        signingKey,
      );

      return rewritten.replaceAll("/", "\\/");
    },
  );

  return output;
}

/**
 * Async replace helper。
 */
async function replaceAsync(text, regex, replacer) {
  regex.lastIndex = 0;

  const matches = [];

  let match;

  while ((match = regex.exec(text)) !== null) {
    matches.push({
      index: match.index,
      value: match[0],
    });

    /*
     * 防御空匹配正则导致死循环。
     */
    if (match[0] === "") {
      regex.lastIndex += 1;
    }
  }

  if (matches.length === 0) {
    return text;
  }

  let output = "";
  let cursor = 0;

  for (const item of matches) {
    output += text.slice(cursor, item.index);

    output += await replacer(item.value);

    cursor = item.index + item.value.length;
  }

  return output + text.slice(cursor);
}

/**
 * 避免 URL 刚好被 chunk 边界截断。
 */
function findSafeTextCut(text, proposedCut) {
  const plainUrlStart = text.lastIndexOf(
    "https://",
    proposedCut,
  );

  const escapedUrlStart = text.lastIndexOf(
    "https:\\/\\/",
    proposedCut,
  );

  const urlStart = Math.max(plainUrlStart, escapedUrlStart);

  if (urlStart < 0) {
    return proposedCut;
  }

  const terminator = findUrlTerminator(text, urlStart);

  /*
   * URL 没结束，或结束位置在拟输出边界之后。
   * 保留整个 URL 到下一 chunk。
   */
  if (terminator === -1 || terminator >= proposedCut) {
    return urlStart;
  }

  return proposedCut;
}

function findUrlTerminator(text, startIndex) {
  for (
    let index = startIndex;
    index < text.length;
    index += 1
  ) {
    const char = text[index];

    if (
      char === `"` ||
      char === `<` ||
      char === `>` ||
      /\s/.test(char)
    ) {
      return index;
    }
  }

  return -1;
}

/**
 * 创建未知外部上游的短期签名 URL。
 */
async function createSignedExternalUrl(
  targetUrl,
  proxyOrigin,
  signingKey,
) {
  const validated = validateExternalUrl(targetUrl);

  const rawUrl = validated.toString();

  const expiresAt =
    Math.floor(Date.now() / 1000) + DYNAMIC_URL_TTL_SECONDS;

  const signature = await signExternalUrl(
    rawUrl,
    expiresAt,
    signingKey,
  );

  const params = new URLSearchParams({
    u: encodeBase64Url(rawUrl),
    e: String(expiresAt),
    s: signature,
  });

  return `${proxyOrigin}${ROUTES.EXTERNAL}?${params.toString()}`;
}

/**
 * 验证 /_hf_proxy/external 的短期签名 URL。
 */
async function verifySignedExternalTarget(
  clientUrl,
  signingKey,
) {
  const encodedUrl = clientUrl.searchParams.get("u");
  const expiresText = clientUrl.searchParams.get("e");
  const signature = clientUrl.searchParams.get("s");

  if (!encodedUrl || !expiresText || !signature) {
    throw new Error(
      "Missing signed external target parameters.",
    );
  }

  const expiresAt = Number(expiresText);
  const now = Math.floor(Date.now() / 1000);

  if (
    !Number.isInteger(expiresAt) ||
    expiresAt < now ||
    expiresAt > now + DYNAMIC_URL_TTL_SECONDS + 30
  ) {
    throw new Error("Signed external target has expired.");
  }

  const rawUrl = decodeBase64Url(encodedUrl);

  const expectedSignature = await signExternalUrl(
    rawUrl,
    expiresAt,
    signingKey,
  );

  if (!constantTimeEqual(signature, expectedSignature)) {
    throw new Error("Invalid signed external target.");
  }

  return validateExternalUrl(new URL(rawUrl));
}

/**
 * HMAC-SHA256 签名。
 */
async function signExternalUrl(
  rawUrl,
  expiresAt,
  signingKey,
) {
  const cryptoKey = await getHmacKey(signingKey);

  const data = new TextEncoder().encode(
    `${expiresAt}\n${rawUrl}`,
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    data,
  );

  return bytesToBase64Url(new Uint8Array(signature));
}

/**
 * 按 key 内容缓存导入后的 CryptoKey。
 */
function getHmacKey(signingKey) {
  if (!hmacKeyCache.has(signingKey)) {
    hmacKeyCache.set(
      signingKey,
      crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(signingKey),
        {
          name: "HMAC",
          hash: "SHA-256",
        },
        false,
        ["sign"],
      ),
    );
  }

  return hmacKeyCache.get(signingKey);
}

/**
 * 动态外部 URL 只允许：
 * - HTTPS
 * - 无用户名/密码
 * - 非 localhost / local / private IP
 *
 * 注意：
 * 这不是开放用户 URL 参数接口。
 * 外部 URL 必须先通过有效 HMAC 签名。
 */
function validateExternalUrl(url) {
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "External target must be a plain HTTPS URL.",
    );
  }

  const host = normalizeHost(url.hostname);

  if (isPrivateOrLocalHost(host)) {
    throw new Error(
      "Private or local external targets are not allowed.",
    );
  }

  return url;
}

function isPrivateOrLocalHost(host) {
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  if (
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^0\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return true;
  }

  /*
   * HF / CDN 正常下载通常使用公网域名。
   * 因此拒绝裸 IPv4 与 IPv6 literal。
   */
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.includes(":")
  );
}

/**
 * 已知 Blob host：
 * - 固定 HF LFS host
 * - <region>.aws.cdn.hf.co
 */
function isKnownBlobHost(host) {
  const normalized = normalizeHost(host);

  return (
    STATIC_BLOB_HOSTS.has(normalized) ||
    /^[a-z0-9-]+\.aws\.cdn\.hf\.co$/.test(normalized)
  );
}

function isXetReadTokenPath(pathname) {
  return pathname.includes("/xet-read-token/");
}

function isJsonResponse(response) {
  return (response.headers.get("content-type") || "")
    .toLowerCase()
    .includes("application/json");
}

/**
 * 改写 response body 后，移除旧 body 对应 header。
 */
function headersForChangedBody(headers) {
  const result = new Headers(headers);

  for (const name of MODIFIED_BODY_HEADER_REMOVALS) {
    result.delete(name);
  }

  return result;
}

/**
 * 小型 Xet token JSON 才允许完整读取。
 */
async function readTextWithLimit(response, maxBytes) {
  const declaredLength = Number(
    response.headers.get("content-length") || 0,
  );

  if (
    Number.isFinite(declaredLength) &&
    declaredLength > maxBytes
  ) {
    throw new Error("Response exceeds rewrite limit.");
  }

  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();

  const chunks = [];

  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      total += value.byteLength;

      if (total > maxBytes) {
        throw new Error("Response exceeds rewrite limit.");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);

  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
}

function encodeBase64Url(text) {
  const bytes = new TextEncoder().encode(text);

  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeBase64Url(value) {
  let base64 = value
    .replaceAll("-", "+")
    .replaceAll("_", "/");

  while (base64.length % 4 !== 0) {
    base64 += "=";
  }

  const binary = atob(base64);

  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return new TextDecoder().decode(bytes);
}

function bytesToBase64Url(bytes) {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }

  let diff = 0;

  for (let index = 0; index < left.length; index += 1) {
    diff |=
      left.charCodeAt(index) ^
      right.charCodeAt(index);
  }

  return diff === 0;
}

function normalizeHost(host) {
  return host.toLowerCase().replace(/\.$/, "");
}

function healthResponse(method, env) {
  const envKeyExists =
    typeof env?.PROXY_SIGNING_KEY === "string" &&
    env.PROXY_SIGNING_KEY.trim().length > 0;

  const body =
    method === "HEAD"
      ? null
      : JSON.stringify({
          status: "ok",
          service: "huggingface-download-proxy",
          version: VERSION,
          mode:
            "all-through-worker-with-signed-dynamic-upstreams",
          signing_key_source: envKeyExists
            ? "environment"
            : "fallback",
        });

  return new Response(body, {
    status: 200,
    headers: baseHeaders({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "X-HF-Proxy-Data-Path": "worker",
    }),
  });
}

function errorResponse(status, message, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: baseHeaders({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    }),
  });
}

function baseHeaders(extraHeaders = {}) {
  return new Headers({
    "X-Content-Type-Options": "nosniff",
    "X-HF-Proxy-Version": VERSION,
    ...extraHeaders,
  });
}
