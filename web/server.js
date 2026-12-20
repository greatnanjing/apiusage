// Tiny proxy to bypass CORS for AI API providers
//
// 按「本机 / 局域网自用」设计，有三条约定：
//   1. 只服务本服务自己的页面：带外站 Origin 的请求一律 403，也不返回任何跨域许可头
//   2. 只转发到公网地址：不转发到本机 / 内网（含域名解析到内网的情况），避免被当作跳板
//   3. 可选访问令牌：设置环境变量 PROXY_TOKEN 后，其它设备需先用
//      http://<地址>:<端口>/?token=<令牌> 打开一次，换取 cookie 后才能访问
const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const dns = require('dns')
const net = require('net')

const PORT = process.env.PORT || 3456
// 可选访问令牌，只用字母、数字、下划线和连字符（它会放在地址栏的 ?token= 里，
// 其它字符可能被地址编码改写，导致设了令牌却永远换不到 cookie）。
// 不设置时不启用，局域网内的任何设备都能访问
const TOKEN = process.env.PROXY_TOKEN || ''
const TOKEN_COOKIE = 'apiusage_token'
const TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/

// MIME types for static files
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.css': 'text/css'
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

// 只服务本服务自己的页面：带 Origin 的请求，其 Origin 必须就是本服务的地址
// （浏览器里其它网站的页面发来的请求都带 Origin；页面导航、同源 GET、curl 不带）
function isSameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  let host
  try { host = new URL(origin).host } catch (e) { return false }
  return host === req.headers.host
}

// 定长比较，不通过响应时间泄露令牌内容
function sameSecret(a, b) {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a)).digest(),
    crypto.createHash('sha256').update(String(b)).digest()
  )
}

function hasTokenCookie(req) {
  const cookies = String(req.headers.cookie || '').split(';')
  for (const part of cookies) {
    const eq = part.indexOf('=')
    if (part.slice(0, eq).trim() !== TOKEN_COOKIE) continue
    try {
      const value = decodeURIComponent(part.slice(eq + 1).trim())
      if (value && sameSecret(value, TOKEN)) return true
    } catch (e) {}
  }
  return false
}

// 是否允许把请求转发到这个地址：本机、内网、链路本地、组播等都不是本代理该去的地方
function isPublicIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number)
    if (p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224) return false   // 0.0.0.0/8、10.0.0.0/8、127.0.0.0/8、组播 / 保留
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false                  // 100.64.0.0/10 运营商级 NAT
    if (p[0] === 169 && p[1] === 254) return false                                // 169.254.0.0/16 链路本地
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false                    // 172.16.0.0/12 私有
    if (p[0] === 192 && (p[1] === 168 || (p[1] === 0 && (p[2] === 0 || p[2] === 2)))) return false   // 192.168.0.0/16 私有、192.0.0.0/24、192.0.2.0/24
    // 198.18.0.0/15 不拦：Clash / mihomo 等 TUN「fake-ip」模式下所有域名都被解析到这个网段，拦了供应商请求会全部失败
    if (p[0] === 198 && p[1] === 51 && p[2] === 100) return false                 // 198.51.100.0/24
    if (p[0] === 203 && p[1] === 0 && p[2] === 113) return false                  // 203.0.113.0/24
    return true
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase()
    // ::ffff:a.b.c.d / ::ffff:7f00:1 这类 IPv4 映射地址，按其中的 IPv4 判定
    const mapped = v.match(/^::ffff:(?:(\d+)\.(\d+)\.(\d+)\.(\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
    if (mapped) {
      if (mapped[1]) return isPublicIp(mapped.slice(1, 5).join('.'))
      const hi = parseInt(mapped[5], 16), lo = parseInt(mapped[6], 16)
      return isPublicIp([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'))
    }
    // 只放行全球单播 2000::/3（回环、唯一本地 fc00::/7、链路本地 fe80::/10、组播都不在其中）；
    // 2002::/16 是 6to4，地址里嵌着 IPv4，一并排除
    return /^[23]/.test(v) && !/^2002:/.test(v)
  }
  return false
}

// 建立连接那一刻才解析目标域名，解析结果里有禁用网段就拒绝连接
// （不是"先解析检查、再连接"，否则两次解析之间可能被换成内网地址）
function publicOnlyLookup(hostname, options, callback) {
  dns.lookup(hostname, options, function (err, address, family) {
    if (err) return callback(err)
    // options.all 为 true 时 dns.lookup 返回地址数组 [{address, family}]，否则返回单个 address
    const list = Array.isArray(address) ? address : [{ address: address }]
    const blocked = list.some(function (a) { return !isPublicIp(a.address) })
    if (blocked) {
      const e = new Error('目标地址不在允许访问的范围内')
      e.code = 'ERR_BLOCKED_TARGET'
      return callback(e)
    }
    callback(null, address, family)
  })
}

// Proxy endpoint: /api/proxy?url=ENCODED_URL
function proxyRequest(req, res, url) {
  const target = url.searchParams.get('url')
  if (!target) return sendJson(res, 400, { error: 'missing_url', message: 'Missing url param' })

  let targetUrl
  try {
    targetUrl = new URL(target)
  } catch (e) {
    return sendJson(res, 400, { error: 'invalid_url', message: '无效的目标地址' })
  }
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return sendJson(res, 400, { error: 'invalid_url', message: '目标地址只支持 http / https' })
  }
  const blockedMessage = { error: 'blocked_target', message: '不允许访问本机 / 内网地址' }
  // 目标直接写成 IP 时不会经过域名解析（lookup），在这里单独判定
  const literalHost = targetUrl.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(literalHost) && !isPublicIp(literalHost)) return sendJson(res, 403, blockedMessage)

  const headers = {}
  // Forward auth header
  // X-Auth-Raw: pass as-is (for 智谱 coding plan etc.)
  // X-Auth: add Bearer prefix
  const rawAuth = req.headers['x-auth-raw']
  const bearerAuth = req.headers['x-auth']
  if (rawAuth) {
    headers['Authorization'] = rawAuth
  } else if (bearerAuth) {
    headers['Authorization'] = bearerAuth
  }
  // 智谱 coding plan API 需要特定 Accept-Language
  const acceptLang = req.headers['x-accept-lang']
  if (acceptLang) headers['Accept-Language'] = acceptLang
  headers['Accept'] = 'application/json'
  headers['User-Agent'] = 'apiusage-pwa/1.0'

  // 每个请求只回一次响应：超时处理里销毁上游请求后还会再触发一次 error 事件，
  // 那时响应已经发出，再写响应头会让进程崩溃
  let responded = false
  function respond(status, body) {
    if (responded) return
    responded = true
    // 同一个代理地址、不同 X-Auth 头，响应按账号各不相同，而各种缓存只按地址区分请求：
    // 明确声明不可存储，免得被浏览器 HTTP 缓存 / 反向代理 / CDN 留下，拿去回答另一张卡的请求
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(body)
  }

  const client = targetUrl.protocol === 'https:' ? https : http
  const proxy = client.request({
    hostname: targetUrl.hostname,
    port: targetUrl.port,
    path: targetUrl.pathname + targetUrl.search,
    method: req.method || 'GET',
    headers: headers,
    timeout: 15000,
    lookup: publicOnlyLookup
  }, function (proxyRes) {
    // 按 utf8 解码：多字节字符可能跨 TCP 分段到达，逐段转字符串会把字截坏
    proxyRes.setEncoding('utf8')
    let body = ''
    proxyRes.on('data', function (chunk) { body += chunk })
    proxyRes.on('end', function () { respond(proxyRes.statusCode, body) })
    // 上游没发完就断开时，请求上不会触发 error / timeout 事件，不处理的话浏览器会一直等
    function onAborted() { respond(502, JSON.stringify({ error: 'upstream_aborted', message: '上游连接中断' })) }
    proxyRes.on('aborted', onAborted)
    proxyRes.on('close', function () { if (!proxyRes.complete) onAborted() })
  })

  proxy.on('error', function (e) {
    if (e.code === 'ERR_BLOCKED_TARGET') return respond(403, JSON.stringify(blockedMessage))
    respond(502, JSON.stringify({ error: 'proxy_error', message: e.message }))
  })
  proxy.on('timeout', function () {
    proxy.destroy()
    respond(504, JSON.stringify({ error: 'timeout', message: '请求超时' }))
  })
  proxy.end()
}

// ==================== 商汤 SenseNova 自动登录 ====================
// 用 OAuth2 PKCE + JWE(RSA-OAEP+A256GCM) 加密密码，拿 access_token。
// access_token 3 小时有效，按 username 缓存（留 60s 余量），避免每次刷新都登录。
const snTokenCache = new Map() // username -> {token, tenantId, exp}

function snB64url(buf) { return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_') }

async function snJweEncrypt(password, jwkN, jwkE) {
  // JWE Compact: RSA-OAEP 包外层 CEK，A256GCM 加密明文，AAD=protected header
  const pub = crypto.createPublicKey({ key: { kty: 'RSA', n: jwkN, e: jwkE }, format: 'jwk' })
  const header = snB64url(Buffer.from(JSON.stringify({ alg: 'RSA-OAEP', enc: 'A256GCM' })))
  const cek = crypto.randomBytes(32)
  const iv = crypto.randomBytes(12)
  const encKey = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, cek)
  const cipher = crypto.createCipheriv('aes-256-gcm', cek, iv)
  cipher.setAAD(Buffer.from(header))
  const ct = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return header + '.' + snB64url(encKey) + '.' + snB64url(iv) + '.' + snB64url(ct) + '.' + snB64url(tag)
}

function snReq(url, cookieJar, headers, method, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const cookieStr = Object.keys(cookieJar).map(k => k + '=' + cookieJar[k]).join('; ')
    const h = Object.assign({}, headers || {})
    if (cookieStr) h['Cookie'] = cookieStr
    const opts = { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: method || 'GET', headers: h }
    const r = https.request(opts, res => {
      const sc = res.headers['set-cookie']
      if (sc) for (const c of sc) { const m = c.match(/^([^=]+)=([^;]*)/); if (m) cookieJar[m[1].trim()] = m[2] }
      // 上游没发完就断开时，请求上不会触发 error / timeout 事件，不处理的话浏览器会一直等
      function onAborted() { reject(new Error('商汤服务连接中断')) }
      res.on('aborted', onAborted)
      res.on('close', function () { if (!res.complete) onAborted() })
      // 按 utf8 解码：多字节字符（如中文错误信息）可能跨 TCP 分段到达，逐段转字符串会把字截坏
      res.setEncoding('utf8')
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }))
    })
    r.on('error', reject)
    // 商汤的服务不响应时不能一直挂着（与代理的 15s 一致）
    r.on('timeout', function () {
      r.destroy()
      reject(new Error('连接商汤服务超时'))
    })
    r.setTimeout(15000)
    if (body) r.write(body)
    r.end()
  })
}

async function senseNovaLogin(username, password) {
  const cached = snTokenCache.get(username)
  if (cached && cached.exp > Math.floor(Date.now() / 1000) + 60) return cached

  const cookieJar = {}
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const state = crypto.randomBytes(16).toString('hex')
  const authUrl = 'https://platform.sensenova.cn/oauth2/auth?client_id=nova&redirect_uri=' + encodeURIComponent('https://platform.sensenova.cn') + '&response_type=code&scope=' + encodeURIComponent('openid offline offline_access') + '&state=' + state + '&code_challenge=' + challenge + '&code_challenge_method=S256'
  const ar = await snReq(authUrl, cookieJar, { 'User-Agent': 'apiusage-pwa/1.0' })
  const lcM = (ar.headers.location || '').match(/login_challenge=([a-f0-9]+)/)
  if (!lcM) throw new Error('authorize 失败: ' + ar.status)
  const loginChallenge = lcM[1]

  const jr = await snReq('https://signin.sensecore.cn/.well-known/jwks.json', cookieJar)
  const jwk = JSON.parse(jr.body).keys.find(x => x.kid === 'public:hydra.openid.id-token')
  if (!jwk) throw new Error('jwk 公钥未找到')

  const encPw = await snJweEncrypt(password, jwk.n, jwk.e)
  const loginBody = JSON.stringify({ username: username, password: encPw, challenge: loginChallenge, is_encrypt: true })
  const lr = await snReq('https://iam.sensecoreapi.cn/iam/authn/v1/auth/nova/login', cookieJar, { 'Content-Type': 'application/json', 'Origin': 'https://platform.sensenova.cn', 'Referer': 'https://platform.sensenova.cn/' }, 'POST', loginBody)
  let redirectUrl
  try { redirectUrl = JSON.parse(lr.body).redirect } catch (e) {}
  if (!redirectUrl) throw new Error('nova/login 失败: ' + lr.status + ' ' + lr.body.slice(0, 200))

  // 跟随 302 链（consent → consent_verifier → code）
  let curUrl = redirectUrl, code = null
  for (let i = 0; i < 8; i++) {
    const rr = await snReq(curUrl, cookieJar, { 'Origin': 'https://platform.sensenova.cn', 'Referer': 'https://platform.sensenova.cn/' })
    const loc = rr.headers.location || ''
    const cm = loc.match(/[?&]code=([^&]+)/)
    if (cm) { code = decodeURIComponent(cm[1]); break }
    if (!loc || (rr.status !== 302 && rr.status !== 303 && rr.status !== 307)) throw new Error('重定向链在第 ' + i + ' 步中断: ' + rr.status + ' ' + loc.slice(0, 150))
    curUrl = loc.startsWith('http') ? loc : 'https://platform.sensenova.cn' + loc
  }
  if (!code) throw new Error('未拿到 authorization code')

  const tokenBody = 'code=' + encodeURIComponent(code) + '&redirect_uri=' + encodeURIComponent('https://platform.sensenova.cn') + '&code_verifier=' + verifier + '&state=' + state + '&client_id=nova&grant_type=authorization_code'
  const tr = await snReq('https://platform.sensenova.cn/oauth2/token', cookieJar, { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': 'https://platform.sensenova.cn' }, 'POST', tokenBody)
  let tokenJson
  try { tokenJson = JSON.parse(tr.body) } catch (e) { throw new Error('token 响应非 JSON: ' + tr.body.slice(0, 200)) }
  if (!tokenJson.access_token) throw new Error('token 交换失败: ' + tr.status + ' ' + tr.body.slice(0, 200))

  const payload = JSON.parse(Buffer.from(tokenJson.access_token.split('.')[1], 'base64').toString())
  const tenantId = payload.ext && payload.ext.tenant_id
  const result = { token: tokenJson.access_token, tenantId: tenantId, exp: payload.exp }
  snTokenCache.set(username, result)
  return result
}

// /api/sensenova/login  POST {username, password} → {access_token, tenant_id, exp}
function senseNovaLoginHandler(req, res) {
  let body = ''
  // 按 utf8 解码：请求体里的多字节字符（如中文用户名）可能跨 TCP 分段到达，逐段转字符串会把字截坏
  req.setEncoding('utf8')
  req.on('data', c => body += c)
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}')
      if (!data.username || !data.password) return sendJson(res, 400, { error: 'missing_username_or_password' })
      const r = await senseNovaLogin(data.username, data.password)
      sendJson(res, 200, { access_token: r.token, tenant_id: r.tenantId, exp: r.exp })
    } catch (e) {
      sendJson(res, 502, { error: 'login_failed', message: e.message })
    }
  })
}

// Serve static files
function serveStatic(req, res) {
  let filePath = (req.url === '/' ? '/index.html' : req.url).split('?')[0]
  filePath = path.join(__dirname, filePath)

  // 防路径穿越：解析后的绝对路径必须仍位于 web/ 目录内
  if (!filePath.startsWith(__dirname + path.sep)) {
    res.writeHead(403)
    return res.end('Forbidden')
  }

  const ext = path.extname(filePath)
  const mime = MIME[ext] || 'application/octet-stream'

  fs.readFile(filePath, function (err, data) {
    if (err) {
      res.writeHead(404)
      return res.end('Not found')
    }
    res.writeHead(200, { 'Content-Type': mime })
    res.end(data)
  })
}

const server = http.createServer(function (req, res) {
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch (e) {
    return sendJson(res, 400, { error: 'bad_request' })
  }

  // 只服务本服务自己的页面：外站页面发来的请求一律拒绝，也不返回任何跨域许可头
  if (!isSameOrigin(req)) return sendJson(res, 403, { error: 'forbidden_origin' })

  // 用地址里的 token 换取 cookie，再跳回不带 token 的同一地址（token 不会留在地址栏和历史记录里）
  if (TOKEN && url.searchParams.has('token')) {
    if (!sameSecret(url.searchParams.get('token'), TOKEN)) return sendJson(res, 401, { error: 'bad_token', message: '令牌不正确' })
    url.searchParams.delete('token')
    res.writeHead(302, {
      'Set-Cookie': TOKEN_COOKIE + '=' + encodeURIComponent(TOKEN) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000',
      'Location': url.pathname + (url.searchParams.toString() ? '?' + url.searchParams.toString() : ''),
      'Cache-Control': 'no-store'
    })
    return res.end()
  }

  if (TOKEN && !hasTokenCookie(req)) {
    return sendJson(res, 401, { error: 'token_required', message: '本服务已启用访问令牌：请在地址后加上 ?token=你的令牌 再打开' })
  }

  if (url.pathname === '/api/sensenova/login') return senseNovaLoginHandler(req, res)
  if (url.pathname === '/api/proxy') return proxyRequest(req, res, url)

  serveStatic(req, res)
})

// 直接运行（node web/server.js）时才监听端口；被 require 时只导出，供测试使用
if (require.main === module) {
  // 令牌含无法在地址栏原样传递的字符时直接报错退出，而不是启动后所有请求都 401、让人摸不着头脑
  if (TOKEN && !TOKEN_PATTERN.test(TOKEN)) {
    console.error('PROXY_TOKEN 只能包含字母、数字、下划线和连字符（它会通过 ?token= 传递），请更换后重新启动')
    process.exit(1)
  }
  server.listen(PORT, function () {
    console.log('API 用量 PWA 服务已启动: http://localhost:' + PORT)
    if (TOKEN) console.log('已启用访问令牌（PROXY_TOKEN）：其它设备需用 http://<地址>:' + PORT + '/?token=<令牌> 打开一次')
    // Print LAN IP
    const os = require('os')
    const ifaces = os.networkInterfaces()
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          console.log('局域网地址: http://' + iface.address + ':' + PORT)
        }
      }
    }
  })
}

module.exports = { server, proxyRequest, isPublicIp, publicOnlyLookup }
