var CACHE_NAME = 'apiusage-v12'

self.addEventListener('install', function(e) {
  // 立即激活，不必等旧 SW 释放
  self.skipWaiting()
})

self.addEventListener('activate', function(e) {
  // 清理旧缓存（v1/v2 会把 index.html 也缓存住，导致用户拿不到新版）
  e.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(keys.filter(function(k) {
        return k !== CACHE_NAME
      }).map(function(k) {
        return caches.delete(k)
      }))
    }).then(function() {
      return self.clients.claim()
    })
  )
})

// 页面调用代理 / 登录接口用的相对地址是「页面所在目录/api/…」，所以看路径的结尾而不是开头：
// 部署在子路径下时地址是 /apiusage/api/proxy，不以 /api/ 开头（曾经只判断开头，这些请求被当成
// 静态资源缓存住：商汤各卡的积分池查询是同一个地址，一张卡的数据被显示到了另一张卡上）
var API_PATH = /\/api\/[^/]+$/
// 只有图标、字体、manifest 才当静态资源缓存
var STATIC_ASSET = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf)$|\/manifest\.json$/

self.addEventListener('fetch', function(e) {
  var url = new URL(e.request.url)
  // API 请求、非 GET、跨域请求一律不接管，保证余额实时查询。
  // API 响应按账号各不相同而凭据只在请求头里，缓存却只按地址区分，一旦缓存就会串数据
  if (e.request.method !== 'GET' || url.origin !== location.origin || API_PATH.test(url.pathname)) {
    return
  }

  // HTML 导航请求：network-first，确保用户每次刷新都拿到最新版页面，
  // 只有离线时才回退到缓存。避免 cache-first 把旧 HTML 卡死。
  var accept = e.request.headers.get('accept') || ''
  if (e.request.mode === 'navigate' || accept.indexOf('text/html') !== -1) {
    e.respondWith(
      fetch(e.request).then(function(resp) {
        if (resp.ok) {
          var clone = resp.clone()
          caches.open(CACHE_NAME).then(function(cache) { cache.put(e.request, clone) })
        }
        return resp
      }).catch(function() {
        return caches.match(e.request).then(function(cached) {
          return cached || new Response('离线：请检查网络', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
        })
      })
    )
    return
  }

  // 图标、manifest 这类静态资源：cache-first，提速。
  // 其它请求（页面里 fetch() 的同源数据等）不接管、不缓存，每次都走网络
  if (!STATIC_ASSET.test(url.pathname)) return
  e.respondWith(
    caches.match(e.request).then(function(cached) {
      return cached || fetch(e.request).then(function(resp) {
        if (resp.ok) {
          var clone = resp.clone()
          caches.open(CACHE_NAME).then(function(cache) { cache.put(e.request, clone) })
        }
        return resp
      })
    })
  )
})
