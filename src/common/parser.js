/**
 * 根据 responseMapping 从 API 返回的原始 JSON 中提取数据
 *
 * path 支持两种语法：
 *   "data.balance"       -> 按 . 逐级访问
 *   "balance_infos[0].total_balance" -> 支持数组索引
 *
 * @param {Object} raw         - API 返回的完整 JSON
 * @param {Object} mapping     - 供应商的 responseMapping 配置
 * @returns {Object} 提取后的结构化数据 { balance, currency, extra: {...} }
 */
export function parseResponse(raw, mapping) {
  if (!raw || !mapping) {
    return { balance: null, extra: {} }
  }

  const result = {
    balance: getPath(raw, mapping.balancePath),
    currency: getPath(raw, mapping.currencyPath) || 'CNY',
    extra: {}
  }

  // 提取所有非核心字段到 extra
  const coreKeys = ['balancePath', 'currencyPath']
  for (const key of Object.keys(mapping)) {
    if (coreKeys.includes(key)) continue
    const label = key.replace('Path', '') // 去掉 Path 后缀
    result.extra[label] = getPath(raw, mapping[key])
  }

  return result
}

function getPath(obj, path) {
  if (!path || !obj) return null

  const segments = parsePath(path)
  let current = obj

  for (const seg of segments) {
    if (current === null || current === undefined) return null
    if (seg.type === 'key') {
      current = current[seg.value]
    } else if (seg.type === 'index') {
      if (Array.isArray(current)) {
        current = current[seg.value]
      } else {
        return null
      }
    }
  }

  return current !== undefined ? current : null
}

function parsePath(path) {
  // 将 "balance_infos[0].total_balance" 解析为 [{key:'balance_infos'}, {index:0}, {key:'total_balance'}]
  const segments = []
  const parts = path.split('.')
  for (const part of parts) {
    const match = part.match(/^(.+?)\[(\d+)\]$/)
    if (match) {
      segments.push({ type: 'key', value: match[1] })
      segments.push({ type: 'index', value: parseInt(match[2], 10) })
    } else {
      segments.push({ type: 'key', value: part })
    }
  }
  return segments
}

/**
 * 将提取结果格式化为卡片展示用的数据
 */
export function formatForDisplay(parsed) {
  if (!parsed || parsed.balance === null || parsed.balance === undefined) {
    return { balanceDisplay: '—', status: 'unknown' }
  }

  const balance = Number(parsed.balance)
  const currency = parsed.currency || 'CNY'

  let balanceDisplay = ''
  if (currency === 'CNY' || currency === 'USD') {
    const symbol = currency === 'CNY' ? '¥' : '$'
    balanceDisplay = symbol + balance.toFixed(2)
  } else {
    balanceDisplay = String(balance) + ' ' + currency
  }

  const status = balance <= 0 ? 'exhausted' : balance < 10 ? 'low' : 'ok'

  return { balanceDisplay, status, balance, currency, extra: parsed.extra }
}

/**
 * 解析智谱 Coding Plan 用量（与 web 版 parseZhipuCpData 一致）
 *
 * 接口 data.limits 的条目里 percentage 是「已用」百分比、nextResetTime 是重置时刻（毫秒时间戳），
 * 这里换算成卡片要显示的「剩余百分比 remain + 距重置剩余时间 resetAt」。type 为
 * TOKENS_LIMIT（正式包 token 配额）或 CREDIT_LIMIT（GLM-7days-trial 等体验包 credit 配额）：
 *     unit === 3 -> 5 小时窗口（fiveHour）
 *     unit === 6 -> 7 天窗口（weekly）
 * 同窗口两类并存时 TOKENS_LIMIT 优先，CREDIT_LIMIT 仅在槽位为空时填入。
 *
 * @param {Object} json - 智谱 Coding Plan 接口的原始 JSON
 * @returns {null | {fiveHour?: {remain, resetAt}, weekly?: {remain, resetAt}}}
 */
export function parseZhipuCpData(json) {
  if (!json || !json.success || !json.data || !json.data.limits) return null

  const limits = json.data.limits
  const result = {}
  for (let i = 0; i < limits.length; i++) {
    const item = limits[i]
    const isTokens = item.type === 'TOKENS_LIMIT'
    const isCredit = item.type === 'CREDIT_LIMIT'
    if (!isTokens && !isCredit) continue
    const slot = { remain: clampRemain(100 - (Number(item.percentage) || 0)), resetAt: 0 }
    if (item.nextResetTime) {
      slot.resetAt = Number(item.nextResetTime)
      if (slot.resetAt < 1e12) slot.resetAt *= 1000 // 秒 → 毫秒
    }
    if (item.unit === 3) {
      if (isTokens || !result.fiveHour) result.fiveHour = slot
    } else if (item.unit === 6) {
      if (isTokens || !result.weekly) result.weekly = slot
    }
  }
  return result
}

/**
 * 解析商汤 SenseNova 各模型余量（与 web 版 parseSenseNovaData 一致）
 * 返回 [{name, pct}]，按余量升序（低的在前，便于发现快用完的模型）
 */
export function parseSenseNovaData(json, modelList) {
  if (!json || !json.model_remaining_percent) return []
  const map = json.model_remaining_percent
  return modelList.map(function (name) {
    return { name: name, pct: Math.round((Number(map[name]) || 0) * 100) / 100 }
  }).sort(function (a, b) { return a.pct - b.pct })
}

// 新版套餐（tokenplan）：pool-usage 响应 → [{name, modelIds, fiveHour:{remain,resetAt}, weekly:{remain,resetAt}}]（与 web 版一致）
export function parseSenseNovaPoolData(json) {
  const pools = (json && json.pools) || []
  return pools.map(function (p) {
    return {
      name: p.name || String(p.id || '积分池'),
      modelIds: (p.model_ids || []).slice(),
      fiveHour: snPoolWindow(p.window_5h),
      weekly: snPoolWindow(p.window_7d)
    }
  })
}

// 窗口字段是字符串形式的数字（"120000"），reset_at 为秒级时间戳，统一成与智谱 CP 一致的毫秒
function snPoolWindow(w) {
  if (!w) return null
  const limit = Number(w.limit)
  const remaining = Number(w.remaining)
  if (!isFinite(limit) || limit <= 0 || !isFinite(remaining)) return null
  let resetAt = Number(w.reset_at) || 0
  if (resetAt && resetAt < 1e12) resetAt *= 1000
  return { remain: clampRemain(Math.round(remaining / limit * 10000) / 100), resetAt: resetAt }
}

// 商汤官方「查询模型列表」响应（{data:[{id,...}]}）→ 当前可用模型 id 数组；
// 与积分池的 model_ids 不同：这里不含已下线模型。返回 null 表示没拿到（与 web 版一致）
export function parseSenseNovaModelList(json) {
  if (!json || !Array.isArray(json.data)) return null
  const ids = []
  for (let i = 0; i < json.data.length; i++) {
    const id = json.data[i] && json.data[i].id
    if (id) ids.push(String(id))
  }
  return ids.length ? ids : null
}

/**
 * 从 access_token(JWT) 解码 tenant_id 作为 account_id（与 web 版 decodeJwtTenantId 一致）
 * 快应用环境可能无 atob，用 polyfill 兜底（JWT payload 为 ASCII JSON，polyfill 足够）
 */
export function decodeJwtTenantId(token) {
  try {
    const parts = (token || '').split('.')
    if (parts.length < 2) return null
    const payload = JSON.parse(b64urlDecode(parts[1]))
    return (payload.ext && payload.ext.tenant_id) || null
  } catch (e) { return null }
}

function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/')
  while (s.length % 4) s += '='
  if (typeof atob === 'function') return atob(s)
  // polyfill（逐 4 字符解码 3 字节，ASCII 足够）
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let str = ''
  for (let i = 0; i < s.length; i += 4) {
    const a = chars.indexOf(s[i])
    const b = chars.indexOf(s[i + 1])
    const c = s[i + 2] ? chars.indexOf(s[i + 2]) : -1
    const d = s[i + 3] ? chars.indexOf(s[i + 3]) : -1
    const n = (a << 18) | (b << 12) | (c >= 0 ? c << 6 : 0) | (d >= 0 ? d : 0)
    if (c >= 0) str += String.fromCharCode((n >> 16) & 255)
    if (d >= 0) str += String.fromCharCode((n >> 8) & 255)
  }
  return str
}

/**
 * 将剩余毫秒数格式化为简短文案（与 web 版 formatRemaining 一致）
 */
export function formatRemaining(ms) {
  if (ms <= 0) return '即将重置'
  const minutes = Math.floor(ms / 1000 / 60)
  let hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  hours = hours % 24
  const mins = minutes % 60
  if (days > 0) return days + 'd' + (hours > 0 ? hours + 'h' : '')
  if (hours > 0) return hours + 'h' + (mins > 0 ? mins + 'm' : '')
  return mins + 'm'
}

function clampRemain(v) { return Math.min(100, Math.max(0, v)) }

/**
 * 兼容旧版快照：旧版 Coding Plan 把「已用百分比」存在 pct 里、算死的剩余时间文字存在 remaining 里，
 * 这里换算成现在的 remain（剩余百分比）。已是新格式的数据原样返回（与 web 版 normalizeCp 一致）
 */
export function normalizeCodingPlan(cp) {
  if (!cp) return cp
  const windows = ['fiveHour', 'weekly']
  for (let i = 0; i < windows.length; i++) {
    const w = cp[windows[i]]
    if (!w) continue
    if (w.remain === undefined && w.pct !== undefined) w.remain = clampRemain(100 - (Number(w.pct) || 0))
    delete w.pct
    delete w.remaining
  }
  return cp
}

/**
 * 倒计时的两段文案（与 web 版 resetNumText 一致）：只有数字部分（num）着色，
 * ◷ 图标和「后重置」（tail）保持默认色。已过重置时间的窗口等下次刷新才会拿到新数据；
 * 没有重置时间（resetAt 为 0）返回空串；不足 1 分钟显示「即将重置」且 tail 为空（不出现「0m后重置」）。
 */
export function resetTimeParts(resetAt) {
  if (!resetAt) return { num: '', tail: '' }
  const ms = resetAt - Date.now()
  if (ms < 60000) return { num: '即将重置', tail: '' }
  return { num: formatRemaining(ms), tail: '后重置' }
}

/**
 * 卡片更新时间的相对文案（与 web 版 timeAgo 一致）：
 * <1 分钟「刚刚」，<1 小时「X分钟前」，<24 小时「X小时前」，其余「X天前」
 */
export function timeAgo(ts) {
  const diff = Date.now() - ts
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return Math.floor(diff / 60000) + '分钟前'
  if (diff < 86400000) return Math.floor(diff / 3600000) + '小时前'
  return Math.floor(diff / 86400000) + '天前'
}
