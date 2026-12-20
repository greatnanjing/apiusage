# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目简介

AI API 余额/用量查询工具，同一套功能在**两个独立平台**各实现一遍：

- `src/` — **快应用**（Quick App，小米/HyperOS 原生），`.ux` 单文件组件 + `@system.*` 接口，用 hap-toolkit 构建。
- `web/` — **PWA**，`index.html` 是一个单文件全栈应用（HTML+CSS+JS 全部内联，无打包步骤），可纯静态托管。

两个平台功能基本对等（拖拽排序、导出当前配置、商汤自动登录目前只有 web 端有），供应商模板、请求逻辑、解析逻辑都各自维护一份手写副本——这是改动时最容易遗漏的点（见下文「重要约束」）。

## 常用命令

```bash
# 快应用（需要 hap-toolkit，npm install 后可用）
npm start            # hap server --watch，开发热更新（配合小米快应用调试器）
npm run build        # hap build，产物为 .rpk 包（dist/）
npm run release      # hap release，发布构建

# 测试（零依赖，用 Node 内置测试框架）
npm test             # node --test test/*.test.js，改完两端任一侧都要跑

# web（无构建步骤）
node web/server.js   # 启动 3456 端口：静态托管 web/ + /api/proxy 代理 + /api/sensenova/login
                     # 局域网地址会打印到控制台，供手机访问
# 可选：设置环境变量 PROXY_TOKEN 开启访问令牌（见下文「代理的三条安全约定」）
# 也可用任意静态服务器托管 web/（python -m http.server --directory web 等）
```

部署：push 到 `main` 即触发 GitHub Pages 自动部署，站点路径为 `/apiusage/web/`（web 资源用相对路径，必须部署在仓库的 `web/` 子目录下）。

### 测试怎么组织的

`test/` 下四个文件对应四块代码，全部在 Node 里跑、不开浏览器：

- `test/harness.js` — 公共夹具：`loadWeb()` 把 `index.html` 的内联脚本放进带假 DOM / localStorage / fetch 的沙箱执行；`loadQuickApp()` 执行 `index.ux` 的 `<script>`（`@system.*` 用桩替换，可传 `modules` 整体替换 `api.js` 替身），`loadEsmFunctions()` 直接执行 `src/common/*.js` 的源码，`loadModule(relPath, stubs)` 执行带 `import` 的模块（如 `api.js`，import 目标用桩替换），`loadServiceWorker()` 执行 `sw.js`（假的 `self` / `caches` / `fetch`）。所以 **`parser.js` / `providers.js` 里不要写 `import` 语句**（用 `loadEsmFunctions()` 读它们的用例会报错），带 import 的逻辑放 `api.js` 用 `loadModule()` 读。
- `test/web.test.js`、`test/quickapp.test.js` — 同一个行为两边各测一遍（解析、渲染、导入、旧数据迁移），保证双份代码不打架。
- `test/server.test.js` — 启动真实的 `server.js`（随机端口）验证代理行为；其中一个用例要联网，离线时自动跳过。
- `test/sw.test.js` — 对真实的 `sw.js` 触发 `fetch` 事件，断言哪些请求它接管、哪些原样放行；请求地址覆盖根路径和 `/apiusage/` 子路径两种部署方式（见下文 service worker 一节）。

## 架构

### 1. 双平台、双份代码（最关键的「big picture」）

同一个功能在 `web/index.html`（原生 JS）和 `src/`（快应用 ES module + `.ux`）里各写一遍。两边对应关系：

| 关注点 | 快应用 | web |
|--------|--------|-----|
| 供应商模板 | `src/common/providers.js` `PROVIDER_TEMPLATES` | `index.html` `TEMPLATES` |
| 发请求 | `src/common/api.js` `queryBalance`（`@system.fetch`，无 CORS 限制） | `index.html` `callApi`（`fetch`，受 CORS） |
| 解析响应 | `src/common/parser.js` `parseResponse`/`getPath` | `index.html` `buildCard`/`getPath` |
| 智谱 Coding Plan | `api.js` `fetchZhipuCodingPlan` + `parser.js` `parseZhipuCpData` | `index.html` `queryZhipuCodingPlan`/`parseZhipuCpData` |
| 商汤积分池/模型余量 | `api.js` `fetchSenseNovaUsage` + `parser.js` `parseSenseNovaPoolData`/`parseSenseNovaData`（仅手动 token） | `index.html` `querySenseNovaUsage`/`parseSenseNovaPoolData`/`parseSenseNovaData`/`decodeJwtTenantId` |
| 商汤官方「可用模型」列表 | `api.js` `fetchSenseNovaUsage` 的 `skKey` 参数 + `parser.js` `parseSenseNovaModelList` | `index.html` `snFetchModelList`/`parseSenseNovaModelList` |
| 存储 | `src/common/storage.js`（`@system.storage`） | `index.html`（`localStorage`） |
| 页面 | `src/pages/index/index.ux`（单页：卡片、添加、编辑、导入都在这一页，没有子组件目录） | `index.html` |

**新增/修改供应商、调整解析逻辑时，两边的模板字段、请求头、路径表达式必须保持一致。**

### 2. 9 家供应商 + 配置驱动解析

支持 DeepSeek、Kimi、硅基流动、阶跃星辰、智谱、MiniMax、火山引擎、讯飞、商汤 SenseNova（见 `PROVIDER_TEMPLATES`）。前 8 家每家是一份「模板」：`endpoint` + `method` + `authType` + `responseMapping`。

`responseMapping` 用点路径 + 数组索引描述如何从各家形状各异的 JSON 里取值，如 `"balance_infos[0].total_balance"`、`"data.balance"`。`getPath`/`parsePath`（快应用）和 `getPath`（web）实现这套路径语法——新增供应商只需配 mapping，不必写专门解析代码。

**商汤是例外**：主端点 `platform.sensenova.cn/lite/console/v1/tokenplan/pool-usage` 返回 `{pools: [{name, model_ids, window_5h, window_7d}]}`（按积分池给**当前模型列表** + 5 小时/7 天窗口余量，窗口字段 `{limit, used, remaining}` 字符串数字 + `reset_at` 秒级时间戳），无法用 responseMapping 表达，走独立查询函数（web: `querySenseNovaUsage`/`parseSenseNovaPoolData`，快应用： `api.js` `fetchSenseNovaUsage` + `parser.js` `parseSenseNovaPoolData`，参考智谱 CP 模式）；`remain` = `remaining/limit*100`、`reset_at` 秒转毫秒，池窗口行复用智谱 CP 的展示（剩余百分比 + ◷重置倒计时、同款颜色分档）。pool-usage 失败（旧套餐 404）或 200 无池时回退旧流程 `/models` + `/user/coding-plan/usages`（`model_remaining_percent`，各模型 5 小时窗口余量）。`/models` 接口返回的模型列表是**过时的**，这就是改走 pool-usage 的原因。鉴权也不同于前 8 家（见下文）。

**「池内模型」≠「可用模型」**：pool-usage 的 `model_ids` 是**积分池覆盖的模型全集**（2026-12 实测通用池 12 个，其中 glm-5.2、kimi-k3、sensenova-6.8-flash、sensenova-mask、sensenova-pe、sensenova-u1.5-fast、sensenova-u1.5-lite 已下线），说成「可用模型」会误导用户。真正「当前可用模型」只有官方 `GET https://token.sensenova.cn/v1/models`（`{data:[{id, context_length, businesses:[...]}]}`，2026-12-19 实测 7 个：sensenova-6.8-flash-lite、kimi-k3、deepseek-flash、sensenova-6.8-flash、glm-5.3、sensenova-u1.6-lite、sensenova-6.9-flash——12 月初同一端点只有 5 个，**名单是官方实时给的，代码里没有任何写死的模型名**），但它**只认控制台创建的 `sk-` API Key**——拿 OAuth2 JWT 调返回 `401 {"error":{"code":16,"message":"Forbidden"}}`，不带 token 返回 `Authorization Not Found`。其它候选都不可用：控制台 `/lite/console/v1/metered/models` 返回 `{"models":[]}`，`/lite/console/v1/tokenplan/{models,model-list,catalog,plan,subscription,model-quota,models-available}` 全 404，`tokenplan/credit-usage-trend` 只返回**实际有消耗**的模型。
因此商汤配置多一个**可选** `skKey` 字段（模板/导入导出/编辑框/添加弹窗都带，仅商汤实例显示；空则不请求）：填了就额外查上面那个端点，结果存卡片 `availableModels`，并**按池归类显示**——每个池的模型行只列「池 modelIds ∩ availableModels」（已下线模型自然被滤掉），标签是「模型(N)」；availableModels 里没归进任何池的模型单列一行「其他模型(M)」，不丢数据。未填 `skKey`（或该请求失败）时拿不到可用模型名单，退回显示池 modelIds 全集，标签用「池内模型(N)」。

**池名单独一行当标题，窗口行不带池名前缀**：池名本身要 170~208px（「通用积分池」5 个汉字、「Flash-Lite积分池」更长），跟「剩余 % ◷倒计时」挤在一行在手机上必然折行。所以每个池先输出一行池名标题（web `.detail-item.pool-head` 用 `width:100%` 在 flex-wrap 里强制换行；快应用是 `snRows` 里 `headCls:'detail-head'` 的行），下面才是「5小时剩余:」「7天剩余:」「模型(N):」。web 端 `.pool-head .dl` 加粗变色，快应用 `.detail-head .detail-label`。另外卡片上的 刷新/编辑/删除 三个按钮都在 `card-main` 那一排——第二排详情区曾要跟按钮抢宽度（只剩 224px），整行放不下。

**商汤卡片不显示汇总行，窄屏卡片头「能放一排就放一排」**：商汤的 `balanceText` 恒为空（「N 个池·5h 最低 X%」这类汇总曾和详情行重复，已去掉；`status`/`statusLabel` 仍按 5h 最低余量算），web 渲染时 `balanceText` 为空就不输出 `.card-balance` span。另外窄屏（≤620px）下卡片头从卡名到删除按钮能放一排就放一排；放不下时才从第一个放不下的项起折到第二排，三个按钮整组靠右（「商汤 SenseNova-138xxxx 正常」/「14分钟前 ⋯⋯ [刷新][编辑][删除]」）。实现全靠 CSS（`@media (max-width:620px)`）：`.card-main` flex-wrap + `.card-body`/`.card-name-row` 用 `display:contents` 把卡名/状态/余额摊平成 `card-main` 的直接 flex 项——这样换行判定按各项完整宽度算，哪一项放不下就从哪一项起折，不会在卡名中间折字。**不要**改回 `flex:1`/`flex-basis:0` 的包一层写法：basis 为 0 时 flex 永远不换行（按钮总能挤进去，长卡名被压成好几行）。`.card-name` 的 `max-width:calc(100% - 26px)` 保证名字再长也和拖拽把手同排（放不下就省略号，不会把把手孤零零留在上一排）；`.card-balance` 的折行写在基础样式里（`white-space:normal;overflow-wrap:anywhere`，所有宽度生效——桌面窄窗口同样不撑破卡片），否则较长的报错文案会横向撑破卡片。

**通用积分池是超集，模型归「覆盖它的最小池」**：实测通用池把 Flash-Lite 积分池的模型也列进自己的 `model_ids`（2026-12-19 通用池 12 个，Flash-Lite 积分池只覆盖 `sensenova-6.8-flash-lite` 这 1 个），直接取交集会把 `sensenova-6.8-flash-lite` 同时挂在两个池下。所以每个模型只归到**覆盖它的最小池**（`model_ids` 数量最少的池），覆盖范围相同的池都显示、不丢信息；这样 `sensenova-6.8-flash-lite` 只出现在 Flash-Lite 积分池那一行。两端一致（web `renderCard` 的商汤分支 / 快应用 `_applySenseNovaFields`）。web 端 `snFetchModelList`/`parseSenseNovaModelList`（渲染在 `renderCard` 的商汤分支），快应用端 `fetchSenseNovaUsage(account, apiKey, skKey)` 返回 `{pools, models, usages, availableModels}` + `parser.js` `parseSenseNovaModelList`（渲染在 `_applySenseNovaFields`）。

**智谱 Coding Plan 的两个窗口**（5 小时 / 7 天）两边都解析成 `{ fiveHour: { remain, resetAt }, weekly: { remain, resetAt } }`：`remain` 是**剩余**百分比（= 100 − 接口返回的已用 `percentage`，夹在 0–100 之间），`resetAt` 是重置时间戳（毫秒）。卡片每个窗口显示一行，如「5小时剩余: 65%  ◷4h12m后重置」「7天剩余: 38%  ◷3d4h后重置」。几条展示规则两端一致：

- 剩余时间按当前时间算、不存成死文字（web 由每分钟的定时器只改文本，快应用在每次渲染时重算）；不足 1 分钟显示「◷即将重置」，不会出现「0m后重置」。
- 颜色按卡片上**显示出来的**（四舍五入后的）百分比分档：≥50 绿 / 20–50 橙 / <20 红。
- 距重置的倒计时**也着色**，分母是这个窗口的长度（5 小时窗口用 5h、7 天窗口用 7d）：还剩 ≥50% 的时间绿 / 20–50% 橙 / <20% 红，和百分比同一套档位（所以 5 小时窗口只剩 1 小时就变橙）。**只有那段数字着色**，`◷` 图标和「后重置」保持默认灰色（否则一行灰绿混杂，看着像坏了对比度）：倒计时被拆成图标 / 数字 / 尾巴三段，两端一致——web 端 `.dt-i` / `.dt-num` / `.dt-t` 三个 span，快应用是三个 `<text>`（数字段带 `{{ cp5TimeCls }}` / `{{ row.timeCls }}`）；文案由 `resetTimeParts`（快应用 parser.js）/ `resetNumText`（web）给出，不足 1 分钟时数字段是「即将重置」且尾巴为空串。web 端每分钟的定时器连数字文本带颜色一起重算（尾巴文字也一并改），颜色会随时间跨档；快应用在每次渲染时算。
- 「剩余 N%」和「◷…后重置」在 web 端包在同一个 `.cpv` 里（`white-space:nowrap`）：它们是一个整体，永远不拆成两行；整行放不下时整组一起换行。快应用用 `.detail-cp { flex-shrink: 0 }` 达到同样效果。
- 窗口数据里没有 `remain`（残缺的旧数据）时这一行不显示，不能出现 `NaN%`。
- 旧快照里的 `pct` / `remaining` 字段在加载时由 `normalizeCp`（web）/ `normalizeCodingPlan`（快应用）转换，用户升级后不会丢上次的结果。

### 3. 鉴权规则

- 前 8 家供应商：`Authorization: Bearer <apiKey>`。
- **例外：智谱 Coding Plan 配额接口**（`open.bigmodel.cn/api/monitor/usage/quota/limit`）——apiKey **原样放入 Authorization（不加 Bearer 前缀）**，且需要 `Accept-Language: en-US,en`。响应里 `type==='TOKENS_LIMIT'`（正式包 token 配额）与 `type==='CREDIT_LIMIT'`（GLM-7days-trial 等体验包 credit 配额）的条目均按 `unit` 区分窗口：`unit===3` → 5 小时，`unit===6` → 7 天；同窗口两类并存时 TOKENS_LIMIT 优先。
- **例外：商汤 SenseNova**——鉴权是 **OAuth2 JWT access_token**（非 API key），需走完整 OAuth2 PKCE + JWE(`RSA-OAEP`/`A256GCM` 加密密码) 登录 `iam.sensecoreapi.cn/iam/authn/v1/auth/nova/login` 拿取；token 3 小时有效，无 refresh_token。web 端 `server.js` 提供 `/api/sensenova/login` 端点自动登录（`senseNovaLogin`，按 username 缓存 token 3h；登录链路上的每个上游请求都有 15s 超时和「连接中断」处理，不会让浏览器一直等）；前端 `querySenseNovaUsage` 支持「手机号\|PIN」自动登录与 access_token 手动两种模式。`account_id` 从 JWT payload 的 `ext.tenant_id` 解码，用户免填。另有一个**可选的 `skKey` 字段**（商汤独有的 `sk-` API Key）：它不是登录凭据，只用来调 `token.sensenova.cn/v1/models` 查「当前可用模型」，两端都支持（见上文「池内模型 ≠ 可用模型」）。

### 4. web 的 CORS 双模式（`index.html` 启动时自动选择）

`detectProxy()` 请求 `/api/proxy`，据响应判定运行环境：

- **有代理**（`web/server.js` 跑着）：浏览器请求 `/api/proxy?url=<编码后的 endpoint>`，由服务器转发，可访问**任何**供应商（绕过 CORS）。鉴权通过自定义头 `X-Auth`（加 Bearer）/ `X-Auth-Raw`（原样，给智谱 CP）/ `X-Accept-Lang` 传入，服务器再拼回标准头。
- **无代理**（静态托管如 GitHub Pages）：浏览器直连各供应商 endpoint。此时**只能用支持 CORS 的供应商**（DeepSeek/Kimi/硅基/阶跃/智谱等），MiniMax/火山/讯飞/商汤会被浏览器 CORS 拦截（商汤 `platform.sensenova.cn` 控制台接口跨域实测被拦）。直连模式下浏览器禁止设置 `Accept-Language`，但解析字段与语言无关，智谱 CP 仍可用。商汤自动登录需 server.js 的 `/api/sensenova/login`，静态模式不可用。

快应用走 `@system.fetch`，不存在 CORS 问题，所有供应商都能用。

**代理的三条安全约定**（`web/server.js` 按「本机 / 局域网自用」设计，改动时不要破坏）：

- **只服务自己的页面**：带 `Origin` 且与请求的 `Host` 不一致的请求一律 403（`forbidden_origin`）；不返回任何 `Access-Control-Allow-*` 头——页面和代理永远同源，用不到 CORS。正文一律按 utf8 解码（`setEncoding`）：多字节字符可能跨 TCP 分段到达，逐段 `+= chunk` 会把字截坏；上游中途断开、超时都要回错误响应，不能让浏览器一直等。（以前是 `Access-Control-Allow-Origin: *` 的开放代理，任意网站都能借它发请求、读响应。若将来放到 nginx 等反向代理后面，需透传原始 `Host`。）
- **只转发到公网**：`url` 参数指向本机 / 内网 / 链路本地 / 组播等地址时返回 403 `blocked_target`，只接受 http / https。域名目标在**建立连接时**由 `publicOnlyLookup` 校验解析结果（避免「先检查再连接」之间被换成内网地址），直接写 IP 的目标由 `isPublicIp` 校验。`198.18.0.0/15` 故意放行：Clash / mihomo 等 TUN「fake-ip」模式下所有域名都解析到这个网段，拦了供应商请求会全部失败。注意：代理所在的机器自己开着 fake-ip 时，域名全部落进这个放行网段，域名目标就只剩协议限制，内网保护只对直接写 IP 的目标有效。
- **可选访问令牌**：设置环境变量 `PROXY_TOKEN` 后，没有令牌 cookie 的请求返回 401；其它设备先用 `http://<地址>:<端口>/?token=<令牌>` 打开一次，服务器下发 `apiusage_token` cookie（HttpOnly、SameSite=Strict、30 天）并跳回不带令牌的本站地址。令牌只能用字母、数字、下划线和连字符（要放进 URL），否则进程启动时直接报错退出。不设置时行为与以前一样，局域网内可直接访问。

另外，代理转发的响应一律带 `Cache-Control: no-store`（`proxyRequest` 里的 `respond()`）：同一个代理地址、不同 `X-Auth` 头，响应按账号各不相同，而各种缓存（浏览器 HTTP 缓存、反向代理、CDN）只按地址区分请求、不看请求头，存下来就会拿一张卡的响应去回答另一张卡。商汤各卡的 pool-usage 正是同一个地址、凭据只在请求头里。

### 5. 数据存储（仅设备本地）

- 快应用：`@system.storage`，key 为 `providers_config`（配置）和 `last_snapshot`（上次查询快照）。
- web：`localStorage`，key 为 `apiusage_providers`、`apiusage_cards`、`apiusage_cards_order`（后者记录用户拖拽排序）。

**导入 = 按 uid 更新 + 追加**（两端一致）：导入的每条 `providers` 条目按 `uid`（且 `tid` 相同）匹配已有实例——匹配到就只更新 `name` / `endpoint` / `apiKey` / `account`，匹配不到才追加为新实例；`apiKey` 为空的新条目直接跳过。以前是纯追加，同一份配置导入两次会堆出一批重复和空卡片。导入框打开时默认填入的是当前真实配置（带 uid），原样点「导入」等于原地更新；`apiKey` / `account` 存进来时统一转成字符串（手改 JSON 时写成数字很常见，不转会让页面崩溃），加载旧配置时同样修正。

## 重要约束

- **API KEY 绝不入库**：仓库里的模板 `apiKey` 恒为空字符串，真实 key 只存在用户设备（手机 storage / 浏览器 localStorage），因此仓库可安全公开。商汤的「手机号\|PIN」和 `skKey`（商汤 `sk-` API Key）同样只存用户设备，模板与导出模板里恒为空字符串，server.js 的 token 缓存只在内存（重启清空）。
- **商汤自动登录需 server.js**：`/api/sensenova/login` 端点（OAuth2 PKCE + JWE 加密密码）只在 `node web/server.js` 代理模式可用；GitHub Pages 静态模式商汤自动登录不可用（卡片显示「自动登录需代理」），手动 access_token 模式也需代理转发（CORS 实测被拦）。快应用已同步商汤（`fetchSenseNovaUsage` 走 pool-usage 主端点 + 旧流程回退，`@system.fetch` 无 CORS 可直连商汤），但 JWE 自动登录难在快应用实现（需 RSA 库），所以快应用端只有手动 access_token 模式；`sk-` Key 查「可用模型」两端都支持（快应用直接 `@system.fetch` 调 `token.sensenova.cn`，不需要代理）。
- **web/index.html 是单文件**：HTML/CSS/JS 全部内联，改 web 端只动这一个文件；新增供应商要在文件内同步改 `TEMPLATES`、`LABEL_MAP`、解析与渲染逻辑。
- **快应用受 manifest 约束**：`src/manifest.json` 声明了 `system.fetch`/`storage`/`clipboard`/`prompt`/`shortcut`/`router` 等 feature 与 `origin: *` 权限；`designWidth: 750`。新增系统接口需在此声明。
- **service worker（重点踩坑历史）**：`web/sw.js` 的缓存策略必须分两类——**HTML 导航请求用 network-first**（曾经误用 cache-first，把旧 `index.html` 卡死，用户永远拿不到新版），图标 / 字体 / `manifest.json` 这类静态资源才用 cache-first（`STATIC_ASSET` 白名单）；其余请求一律不接管（不调用 `respondWith`，原样交给浏览器）：非 GET、跨域、**API 请求**，以及白名单以外的同源 GET。**API 请求的判断必须看路径结尾、不能只看开头**（`API_PATH`：结尾是 `/api/<名字>`）：页面用相对地址 `api/proxy` 调接口，部署在子路径下时路径是 `/apiusage/api/proxy`。曾经写成 `pathname.indexOf('/api/') === 0`，只认以 `/api/` 开头，于是挂在 `/apiusage/` 下的线上部署里代理请求被当成静态资源 cache-first 缓存——缓存只按地址区分、不看 `X-Auth`，商汤各卡的 pool-usage 又是同一个地址，结果一张卡的数据显示到了另一张卡上，其它供应商的余额则冻结到下次换缓存名；本机根路径部署（`node web/server.js`）不复现，所以只在本机验证发现不了，`test/sw.test.js` 覆盖了子路径部署，改 sw.js 必跑。修改 sw.js 时务必三件事一起做：① 递增 `CACHE_NAME` 并在 `activate` 里清理旧缓存；② 同步递增 `index.html` 里 `register('sw.js?v=N')` 的版本号——GitHub Pages 对 sw.js 返回 `Cache-Control: max-age=600`，不带版本号浏览器最多 10 分钟检测不到 SW 更新；③ 页面已监听 `controllerchange` 自动 reload，让用户无感拿到新版。若用户浏览器被旧 SW 卡死，访问 `/web/unregister.html`（新 URL，旧 SW 的 cache-first 未命中 → 回退网络加载该页）可注销全部 SW + 清空缓存后跳回主页恢复。
