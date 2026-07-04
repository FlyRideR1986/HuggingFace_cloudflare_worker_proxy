# Hugging Face / Xet 全链路 Cloudflare Worker 下载代理

一个面向 Hugging Face 模型、数据集和 Xet 存储链路的只读 Cloudflare Worker 反向代理。

目标不是做通用 URL 代理，也不是镜像完整 Hugging Face 网站，而是让 Hugging Face Hub、Xet 元数据、LFS/CDN 与最终大文件下载尽可能都保持在同一个 Worker 数据路径内。

```text
下载客户端
   │
   ▼
https://你的代理域名/owner/repo/resolve/...
   │
   ▼
Cloudflare Worker
   │
   ├─ Hugging Face Hub
   ├─ Xet CAS / reconstruction
   ├─ Hugging Face CDN
   └─ 最终对象存储或未来 CDN
   │
   ▼
Cloudflare Worker 流式回传
   │
   ▼
下载客户端
```

---

## 功能概览

当前版本具有以下能力：

- 代理普通 Hugging Face Hub 请求，例如模型卡、配置文件、`resolve` 文件下载路径；
- 支持 Hugging Face Xet 下载链路，包括：
  - `xet-read-token`；
  - `casUrl` 改写；
  - `cas-bridge.xethub.hf.co`；
  - `cas-server.xethub.hf.co`；
  - `cas-server.hf.co`；
  - `transfer.xethub.hf.co`；
  - Xet reconstruction JSON 中 URL 的流式改写；
- 支持 Hugging Face LFS/CDN 与 `*.aws.cdn.hf.co`；
- 支持 HTTP `Range`，可用于大文件分段下载和断点续传；
- 对 Hub/CAS 侧的 `Location`、`Link`、`x-xet-cas-url` 与 Xet token JSON 进行路径改写；
- 对未来新增、当前未写入白名单的公开 HTTPS 下载域名，生成短期 HMAC 签名的内部代理 URL；
- 最终模型字节经 Worker 流式回传，而不是让客户端直接跳转到 Hugging Face CDN；
- 支持私有或 gated 模型的客户端 `Authorization: Bearer hf_...` 认证；
- 默认只允许 `GET`、`HEAD`、`OPTIONS`。

当前版本刻意不支持：

- 上传模型、数据集或文件；
- Hugging Face Repository commit、delete、push 等写操作；
- `xet-write-token`；
- 把浏览器 Hugging Face Cookie 复制到代理站；
- 用户手工传入任意 `?url=` 的开放代理；
- 浏览器完整镜像、登录页、OAuth、前端 JavaScript 重写。

---

## 为什么需要这个 Worker

Hugging Face 的大文件下载不一定是单一请求。

一个典型 Xet 下载链路可能是：

```text
1. 客户端请求 Hugging Face Hub 文件路径
   /owner/repo/resolve/main/model.safetensors

2. Hub 返回 302
   - 带签名的 Hugging Face CDN / AWS CDN 地址
   - Xet token / reconstruction 信息

3. 客户端读取 Xet token 与 CAS metadata

4. 客户端按 Range 请求模型数据片段

5. 最终对象存储或 CDN 返回 206 Partial Content
```

如果只代理 `huggingface.co`，客户端通常会在第二步直接跳到：

```text
us.aws.cdn.hf.co
transfer.xethub.hf.co
对象存储 / CDN 域名
```

这会导致控制面走代理，但数百 MB 至几十 GB 的模型字节仍由客户端直接下载。

本项目会把已知下载地址改写为当前 Worker 域名下的内部路径；对于未来未知的 HTTPS 下载域名，则生成短期签名 URL。这样可以尽量确保：

```text
客户端
→ 代理域名
→ Worker
→ Hugging Face / CDN / 对象存储
→ Worker
→ 客户端
```

---

## 安全模型

### 1. 不是开放代理

本项目不提供：

```text
/_hf_proxy?url=https://任意网站/任意文件
```

也不接受用户自行指定任意上游地址。

对于已知 Hugging Face/Xet/CDN 域名，Worker 使用固定路径与严格 host 规则。

对于未来未知上游，Worker 仅在 **Hugging Face/Xet 上游响应中出现了合法 HTTPS 重定向地址** 时，才会生成类似以下的短期 URL：

```text
/_hf_proxy/external?u=...&e=...&s=...
```

其中：

- `u`：上游目标 URL 的 Base64URL 编码；
- `e`：过期时间；
- `s`：HMAC-SHA256 签名。

客户端无法随意改写 host、path 或 query；改动后签名验证失败。

### 2. 凭据分层

对 Hugging Face Hub 与 CAS 请求：

- 保留客户端主动发送的 `Authorization: Bearer hf_...`；
- 用于访问私有或 gated 模型；
- 不使用 Cookie 登录态中转。

对 Blob、Xet transfer、未知 external 下载请求：

- 不转发 `Authorization`；
- 不转发 `Cookie`；
- 不转发 `Referer`；
- 只保留 `Range`、缓存校验、`Accept`、`User-Agent` 等下载所需请求头。

这是因为最终下载 URL 通常已经是预签名 URL，不应把 Hugging Face token 或 Cookie 带到 CDN、S3 或其他对象存储。

### 3. 只读边界

Worker 只允许：

```text
GET
HEAD
OPTIONS
```

下列方法会返回 `405 Method Not Allowed`：

```text
POST
PUT
PATCH
DELETE
```

此外，即使 `xet-write-token` 可能以 `GET` 暴露，Worker 也会显式返回 `403`。

---

## 架构与路由

| 客户端路径                                  | 上游                        | 用途                        |
| -------------------------------------- | ------------------------- | ------------------------- |
| `/<任意普通路径>`                            | `https://huggingface.co`  | Hub 页面、API、`resolve` 下载入口 |
| `/_hf_proxy/healthz`                   | 本地                        | 健康检查                      |
| `/_hf_proxy/blob/<host>/<path>`        | 已知 HF Blob/CDN host       | LFS/CDN/AWS CDN 文件下载      |
| `/_hf_proxy/xet/cas-bridge/...`        | `cas-bridge.xethub.hf.co` | Xet CAS bridge            |
| `/_hf_proxy/xet/cas-server-xethub/...` | `cas-server.xethub.hf.co` | Xet CAS server            |
| `/_hf_proxy/xet/cas-server-hf/...`     | `cas-server.hf.co`        | Xet CAS server            |
| `/_hf_proxy/xet/transfer/...`          | `transfer.xethub.hf.co`   | Xet transfer              |
| `/_hf_proxy/external?...`              | 动态签名上游                    | 未来未知 HTTPS CDN / 对象存储     |

已知 Blob host 包括：

```text
cdn-lfs.hf.co
cdn-lfs-us-1.hf.co
cdn-lfs-eu-1.hf.co
cdn-lfs.huggingface.co
<region>.aws.cdn.hf.co
```

其中 `<region>.aws.cdn.hf.co` 例如：

```text
us.aws.cdn.hf.co
eu.aws.cdn.hf.co
```

未来出现未列出的域名时，不需要立即修改白名单；若它来自 Hugging Face/Xet 上游的 HTTPS 重定向，Worker 会生成短期签名的 `/_hf_proxy/external` URL。

---

## 部署

### 1. 创建 Cloudflare Worker

在 Cloudflare Dashboard 中：

```text
Workers & Pages
→ Create application
→ Create Worker
```

将项目中的 Worker JavaScript 完整粘贴进去，保存并部署。

建议绑定一个独立子域名，例如：

```text
cfhf.example.com
```

不要和普通网站、博客、业务 API 共用根路径。

### 2. 绑定自定义域名

在 Worker 设置中：

```text
Workers & Pages
→ 目标 Worker
→ Settings
→ Domains & Routes
→ Add Custom Domain
```

绑定：

```text
cfhf.example.com
```

DNS 必须经过 Cloudflare 代理，即橙云状态。

### 3. 配置签名密钥

代码支持两种模式：

```text
优先级 1：Cloudflare 环境变量 / Secret
优先级 2：代码内 FALLBACK_PROXY_SIGNING_KEY
```

建议在 Cloudflare 中配置 `PROXY_SIGNING_KEY`。

路径：

```text
Workers & Pages
→ 目标 Worker
→ Settings
→ Variables and Secrets
→ Add
```

建议：

```text
Type: Secret
Variable name: PROXY_SIGNING_KEY
Value: 随机长字符串
```

可在本地生成随机值：

```sh
openssl rand -base64 48
```

设置后，Worker 会自动优先使用环境变量；无需修改代码。

> 注意：如果项目代码会公开到 GitHub，请不要依赖代码内 fallback key。公开源码中的 fallback key 等同于公开，正式环境应使用 Cloudflare Secret。

---

## 健康检查

```sh
curl -sS https://cfhf.example.com/_hf_proxy/healthz
```

预期返回：

```json
{
  "status": "ok",
  "service": "huggingface-download-proxy",
  "version": "hf-download-proxy/...",
  "mode": "all-through-worker-with-signed-dynamic-upstreams",
  "signing_key_source": "environment"
}
```

其中：

```text
signing_key_source: environment
```

表示正在使用 Cloudflare 环境变量或 Secret。

若未配置环境变量，则会显示：

```text
signing_key_source: fallback
```

---

## 使用方法

将原始 Hugging Face 地址中的：

```text
https://huggingface.co
```

替换为你的 Worker 域名：

```text
https://cfhf.example.com
```

### 普通文件

原始地址：

```text
https://huggingface.co/bert-base-uncased/resolve/main/config.json
```

代理地址：

```text
https://cfhf.example.com/bert-base-uncased/resolve/main/config.json
```

测试：

```sh
curl -sS \
  https://cfhf.example.com/bert-base-uncased/resolve/main/config.json
```

### 大模型文件

例如：

```sh
curl -L \
  -o model.safetensors \
  'https://cfhf.example.com/bert-base-uncased/resolve/main/model.safetensors'
```

### 仅测试前 1 MiB

```sh
curl -sS -L --max-redirs 8 \
  -r 0-1048575 \
  -D /tmp/hf-model-headers.txt \
  -o /dev/null \
  'https://cfhf.example.com/bert-base-uncased/resolve/main/model.safetensors'

cat /tmp/hf-model-headers.txt
```

正常情况下应看到：

```text
HTTP/2 302
location: https://cfhf.example.com/_hf_proxy/blob/us.aws.cdn.hf.co/...

HTTP/2 206
content-range: bytes 0-1048575/...
x-hf-proxy-data-path: worker
x-hf-proxy-version: hf-download-proxy/...
```

### 测试大文件实际吞吐

下面命令只下载前 100 MiB，不保存到磁盘：

```sh
curl -L --max-redirs 8 \
  -r 0-104857599 \
  -o /dev/null \
  -w '\nHTTP=%{http_code}\n下载=%{size_download} bytes\n平均速度=%{speed_download} B/s\n耗时=%{time_total} s\n最终地址=%{url_effective}\n' \
  'https://cfhf.example.com/bert-base-uncased/resolve/main/model.safetensors'
```

关键验收项：

```text
HTTP=206
最终地址=https://cfhf.example.com/_hf_proxy/blob/...
```

对于未来未知 CDN，最终地址也可能是：

```text
https://cfhf.example.com/_hf_proxy/external?u=...&e=...&s=...
```

两种情况都表示最终下载仍通过 Worker。

---

## 私有和 Gated 模型

私有或 gated 模型需要客户端主动提供 Hugging Face token。

例如：

```sh
export HF_TOKEN='hf_xxxxxxxxxxxxxxxxxxxxxxxxx'
```

使用 `curl`：

```sh
curl -L \
  -H "Authorization: Bearer ${HF_TOKEN}" \
  -o private-model.bin \
  'https://cfhf.example.com/OWNER/PRIVATE_REPO/resolve/main/model.bin'
```

注意事项：

- 不要把 `HF_TOKEN` 写进 Worker 代码；
- 不要把 token 写进 GitHub Issue、日志、截图或公开脚本；
- 不要通过 Cookie Editor 把 Hugging Face Cookie 复制到代理域名；
- Worker 只向 Hub/CAS 受控链路透传 `Authorization`；
- 最终 CDN、Xet transfer、对象存储请求不会携带该 Authorization。

---

## 下载路径示例

### 普通文件

```text
客户端
→ cfhf.example.com/owner/repo/resolve/main/config.json
→ Worker
→ huggingface.co
→ Worker
→ 客户端
```

### 已知 CDN / Xet 模型文件

```text
客户端
→ cfhf.example.com/owner/repo/resolve/main/model.safetensors
→ Worker
→ huggingface.co
→ 302: us.aws.cdn.hf.co/...
→ Worker 改写为 /_hf_proxy/blob/us.aws.cdn.hf.co/...
→ 客户端继续请求 cfhf.example.com
→ Worker follow 上游对象存储/CDN
→ Worker 流式回传模型字节
→ 客户端
```

### 未来未知 CDN / 对象存储

```text
客户端
→ cfhf.example.com/owner/repo/resolve/main/model.safetensors
→ Worker
→ Hugging Face/Xet 返回未知 HTTPS Location
→ Worker 生成 5 分钟有效的 /_hf_proxy/external?... 签名 URL
→ 客户端继续请求 cfhf.example.com
→ Worker 验签
→ Worker follow 上游
→ Worker 流式回传模型字节
```

---

## 响应头

Worker 会添加：

```http
X-HF-Proxy-Version: hf-download-proxy/...
X-HF-Proxy-Data-Path: worker
X-Content-Type-Options: nosniff
```

其中：

```text
X-HF-Proxy-Data-Path: worker
```

表示当前响应由 Worker 数据路径返回。

对于真正的大文件，应在最终 `206 Partial Content` 响应中确认这个 header。

---

## 配置项

| 配置                           | 默认值            | 用途                                     |
| ---------------------------- | --------------:| -------------------------------------- |
| `DYNAMIC_URL_TTL_SECONDS`    | `300`          | 未知外部 URL 签名有效期，单位秒                     |
| `MAX_XET_TOKEN_BYTES`        | `256 KiB`      | 允许完整读取并改写的 Xet token JSON 最大大小         |
| `STREAM_TAIL_BYTES`          | `16 KiB`       | CAS JSON 流式改写时保留的尾部，避免 URL 跨 chunk 被截断 |
| `STATIC_BLOB_HOSTS`          | 若干 HF LFS host | 已知 LFS/CDN host 白名单                    |
| `FALLBACK_PROXY_SIGNING_KEY` | 脚本内常量          | 未配置环境变量时的兜底签名 key                      |

一般不需要修改：

```text
ROUTES
ORIGINS
FORWARDED_HEADER_REMOVALS
BLOB_HEADER_ALLOWLIST
```

除非你已经确认 Hugging Face 的协议或上游域名发生了结构性变化。

---

## 设计取舍

### 为什么最终大文件也要经 Worker

优点：

- 客户端始终连接同一个代理域名；
- 可以规避客户端直连某些 Hugging Face CDN、Xet、对象存储节点时的网络问题；
- 下载链路更可控；
- 同一域名可统一做 WAF、Access、Rate Limit、日志与分析。

代价：

- 文件流量全部经过 Cloudflare Worker；
- Worker 到上游 CDN 的链路质量会影响下载速度；
- 相比客户端直连 CDN，多了一层网络中转；
- 大模型、频繁拉取、多人共享时，请求量和带宽压力会显著增加；
- 不同 Cloudflare 套餐、区域、配额、运行限制和服务条款会影响实际可用性。

因此，这个项目适合：

```text
个人使用
小团队内部使用
用于改善特定网络环境下的 Hugging Face 下载连通性
测试或短期分发
```

不建议直接公开成无访问控制的大模型公共下载站。

---

## 缓存策略

本项目没有使用 `caches.default` 主动写入 Cloudflare 缓存。

原因：

- Hugging Face 的 `latest`、`main`、branch/tag 对应文件可能变化；
- Xet token、签名 URL、外部 URL 具有时效性；
- 私有模型请求不能被错误共享；
- Range 下载和对象存储签名 URL 的缓存语义复杂；
- 缓存错误可能导致旧文件、签名过期或访问控制混乱。

对于改写过的 3xx 跳转和认证相关响应，Worker 会倾向设置：

```http
Cache-Control: no-store
```

若后续要增加缓存，建议单独设计，仅对公共、不可变、按 digest 或 commit 固定的对象评估，而不要直接缓存 token、签名 URL 或带 Authorization 的响应。

---

## 安全建议

至少完成以下配置：

1. 使用独立子域名，例如 `cfhf.example.com`；
2. 在 Cloudflare 中配置 `PROXY_SIGNING_KEY` Secret；
3. 不公开 fallback key；
4. 不把 Hugging Face token 写进 Worker；
5. 不公开分享代理地址；
6. 为域名增加 Cloudflare WAF / Rate Limit；
7. 对外部访问场景使用 Cloudflare Access 或 IP Allowlist；
8. 定期查看 Worker Analytics 和错误日志；
9. 日志中不要记录：
   - 完整签名 URL；
   - `Authorization`；
   - Hugging Face token；
   - Cookie；
   - 长 query string；
   - 对象存储签名参数。

### 为什么不能改成任意 URL 开放代理

如果允许：

```text
/_hf_proxy?url=https://任意公网网站/任意文件
```

任何人都可以让你的 Worker 代替他们下载或转发任意公网资源。

这可能造成：

- 带宽与请求额度被滥用；
- 代理被用作匿名中转；
- 域名被风控、封禁或投诉；
- 你的 Worker 被用来访问不受控制的内容；
- 若错误透传凭据，可能出现 token/Cookie 泄露。

本项目的“动态 external URL”仅解决“未来 Hugging Face 可能增加新 CDN”的兼容性问题，不等于给用户开放自定义 URL 功能。

---

## 故障排查

### 健康检查显示 `signing_key_source: fallback`

表示 Cloudflare 环境变量中没有有效的 `PROXY_SIGNING_KEY`。

功能仍可工作，但如果源码公开，fallback key 也会公开。建议配置 Secret。

### 健康检查显示 `signing_key_source: environment`

表示当前 Worker 已优先使用 Cloudflare 的环境变量或 Secret。

这是推荐状态。

### `EntryNotFound` 或 HTTP 404

通常表示 Hugging Face 文件路径、分支、tag 或文件名不正确。

检查：

```text
OWNER/REPO
resolve/main/...
文件名
URL 末尾是否多了标点、空格或其他字符
```

例如以下命令末尾的中文顿号会成为 URL 的一部分，导致 404：

```sh
curl -I 'https://cfhf.example.com/owner/repo/resolve/main/file.bin'、
```

正确形式是：

```sh
curl -I 'https://cfhf.example.com/owner/repo/resolve/main/file.bin'
```

### HTTP 401 或 403

常见原因：

- 模型是 gated；
- 仓库是私有的；
- Hugging Face token 缺少权限；
- token 没有被客户端正确发送；
- 组织或仓库访问权限不足。

使用：

```sh
curl -L \
  -H "Authorization: Bearer ${HF_TOKEN}" \
  'https://cfhf.example.com/OWNER/REPO/resolve/main/FILE'
```

不要把真实 token 输出或粘贴到公开位置。

### HTTP 400：`Signed external target has expired`

未知外部 URL 默认只在短时间内有效。

通常只要重新从原始 Hugging Face `resolve` 地址发起请求即可；Worker 会生成新的签名 URL。

不要长期保存、分享或复用 `/_hf_proxy/external?...` 地址。

### HTTP 400：`Invalid signed external target`

可能原因：

- URL 参数被修改；
- 签名过期；
- 代码中的 fallback key 更换；
- Cloudflare `PROXY_SIGNING_KEY` 更换；
- 不同环境使用了不同 key。

重新从原始 Hugging Face URL 开始请求即可。

### HTTP 502：`upstream_fetch_failed`

可能原因：

- Hugging Face、Xet、CDN 或对象存储暂时不可用；
- Worker 到上游网络异常；
- 上游返回的跳转链无法完成；
- Cloudflare 平台限制、超时或临时故障；
- 大文件下载连接中断。

建议先做最小测试：

```sh
curl -sS \
  'https://cfhf.example.com/bert-base-uncased/resolve/main/config.json'
```

再做 1 MiB Range 测试：

```sh
curl -sS -L --max-redirs 8 \
  -r 0-1048575 \
  -o /dev/null \
  'https://cfhf.example.com/bert-base-uncased/resolve/main/model.safetensors'
```

### 大文件最终仍跳到 Hugging Face CDN

检查：

```sh
curl -sS -L --max-redirs 8 \
  -r 0-1048575 \
  -D /tmp/hf-headers.txt \
  -o /dev/null \
  'https://cfhf.example.com/bert-base-uncased/resolve/main/model.safetensors'

grep -iE '^HTTP/|^location:|^x-hf-proxy-' /tmp/hf-headers.txt
```

正常的最终 `206` 应尽量出现：

```text
x-hf-proxy-data-path: worker
```

且 `url_effective` 应为你的 Worker 域名下的内部路径。

如果最终 URL 直接变成第三方 CDN，说明该路径没有被改写。请保留脱敏后的响应头，重点查看：

```text
Location
Link
x-xet-cas-url
content-type
HTTP status
```

---

## 验收清单

部署完成后，至少验证以下项目：

```text
[ ] /_hf_proxy/healthz 返回 200
[ ] signing_key_source 显示 environment 或 fallback
[ ] 普通 config.json 请求成功
[ ] 大文件初始请求返回 302
[ ] 302 Location 被改写为代理域名内部路径
[ ] Range 请求返回 206
[ ] Content-Range 正确
[ ] 最终 206 包含 X-HF-Proxy-Data-Path: worker
[ ] 私有 / gated 模型可以用 Authorization 访问
[ ] 不带签名的 /_hf_proxy/external 请求返回 400
[ ] POST / PUT / PATCH / DELETE 返回 405
[ ] /xet-write-token/ 请求返回 403
```

---

## 示例验证结果

一次正常的大文件 Range 下载通常类似：

```text
HTTP/2 302
location: https://cfhf.example.com/_hf_proxy/blob/us.aws.cdn.hf.co/...

HTTP/2 206
content-range: bytes 0-104857599/440449768
x-hf-proxy-data-path: worker
x-hf-proxy-version: hf-download-proxy/...
```

这表示：

```text
Hub 初始请求
→ Worker 改写 CDN 地址
→ 客户端继续访问 Worker 域名
→ Worker 访问上游 CDN / 对象存储
→ Worker 回传 Partial Content
```

---

## 免责声明

本项目用于个人或内部网络环境下的 Hugging Face 下载连通性测试与优化。

使用者应自行确认：

- Cloudflare Workers 的套餐限制、计费、带宽与服务条款；
- Hugging Face、Xet、上游 CDN 与对象存储的服务条款；
- 模型、数据集和文件的许可证；
- 私有模型、gated 模型与访问 token 的授权边界；
- 所在网络与地区的合规要求。

请不要将此项目用于绕过访问控制、分发无权访问的私有资源，或搭建公开滥用型代理服务。

---

## License

请根据你的发布方式选择许可证，例如：

```text
MIT
Apache-2.0
GPL-3.0-only
Proprietary / Internal Use Only
```

若项目只供自己或团队内部使用，可以删除公开 License 段落，并在仓库说明中明确“Internal Use Only”。
