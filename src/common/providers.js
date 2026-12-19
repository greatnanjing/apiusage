// 9 家供应商预置配置模板
// 用户通过 JSON 批量导入时，会合并此模板与用户数据

export const PROVIDER_TEMPLATES = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    apiKey: '',
    endpoint: 'https://api.deepseek.com/user/balance',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'balance_infos[0].total_balance',
      currencyPath: 'balance_infos[0].currency'
    }
  },
  {
    id: 'kimi',
    name: 'Kimi / 月之暗面',
    apiKey: '',
    endpoint: 'https://api.moonshot.cn/v1/users/me/balance',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'data.available_balance',
      voucherPath: 'data.voucher_balance',
      cashPath: 'data.cash_balance'
    }
  },
  {
    id: 'siliconflow',
    name: '硅基智能 / SiliconFlow',
    apiKey: '',
    endpoint: 'https://api.siliconflow.cn/v1/user/info',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'data.totalBalance',
      chargeBalancePath: 'data.chargeBalance',
      namePath: 'data.name'
    }
  },
  {
    id: 'stepfun',
    name: '阶跃星辰 / StepFun',
    apiKey: '',
    endpoint: 'https://api.stepfun.com/v1/accounts',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'balance',
      cashPath: 'total_cash_balance',
      voucherPath: 'total_voucher_balance',
      typePath: 'type'
    }
  },
  {
    id: 'zhipu',
    name: '智谱 / GLM',
    apiKey: '',
    endpoint: 'https://bigmodel.cn/api/biz/account/query-customer-account-report',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'data.balance',
      availableBalancePath: 'data.availableBalance',
      rechargePath: 'data.rechargeAmount',
      giftPath: 'data.giveAmount',
      creditPath: 'data.creditBalance'
    }
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    apiKey: '',
    endpoint: 'https://www.minimaxi.com/account/query_balance',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'available_amount',
      cashPath: 'cash_balance',
      voucherPath: 'voucher_balance',
      creditPath: 'credit_balance',
      owedPath: 'owed_amount'
    }
  },
  {
    id: 'volcengine',
    name: '火山引擎 / 豆包',
    apiKey: '',
    endpoint: 'https://ark.cn-beijing.volces.com/api/v3/balance',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'result.balance',
      currencyPath: 'result.currency'
    }
  },
  {
    id: 'iflytek',
    name: '讯飞星辰',
    apiKey: '',
    endpoint: 'https://spark-api-open.xf-yun.com/v1/user/balance',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {
      balancePath: 'data.balance',
      usedPath: 'data.used',
      totalPath: 'data.total'
    }
  },
  // 商汤 SenseNova：apiKey 填登录后的 access_token（JWT，3 小时有效）。
  // 快应用无 CORS 可直连 platform.sensenova.cn，但 JWE 自动登录难实现（需 RSA 库），
  // 故快应用端仅支持手动 token 模式（web 端另有「手机号|PIN」自动登录）。
  // account_id 从 JWT 的 ext.tenant_id 解码；新版套餐走 tokenplan/pool-usage（积分池 + 池内模型
  // + 5h/7d 窗口），pool-usage 失败或无池时回退 models + coding-plan/usages，见 fetchSenseNovaUsage。
  // skKey（可选）填 sk- API Key，用于调官方「查询模型列表」接口拿当前可用模型。
  {
    id: 'sensenova',
    name: '商汤 SenseNova',
    apiKey: '',
    endpoint: 'https://platform.sensenova.cn/lite/console/v1/models',
    method: 'GET',
    authType: 'bearer',
    responseMapping: {}
  }
]

// 生成完整 JSON 模板（「加载预置模板」按钮用；条目不带 uid）
export function generateImportTemplate() {
  return JSON.stringify({ providers: PROVIDER_TEMPLATES }, null, 2)
}

// 导入框的默认内容（与 web 版 exportCurrentConfig 一致）：已配置的实例（带 uid 和真实值）在前，
// 未配置的供应商补空模板在后。带着 uid，原样再导入一次就是原地更新，不会堆出重复实例。
export function exportCurrentConfig(providers) {
  var configured = providers || []
  var exported = []
  var seenTids = {}
  for (var i = 0; i < configured.length; i++) {
    var p = configured[i]
    if (p.apiKey && p.apiKey.trim()) {
      seenTids[p.tid || p.id] = true
      exported.push({
        id: p.tid || p.id,
        uid: p.uid,
        name: p.name,
        endpoint: p.endpoint,
        apiKey: p.apiKey,
        account: p.account || '',
        skKey: p.skKey || '',
        method: p.method, authType: p.authType, responseMapping: p.responseMapping
      })
    }
  }
  // 追加未配置的供应商空模板（商汤带 account / skKey 字段提示）
  for (var j = 0; j < PROVIDER_TEMPLATES.length; j++) {
    if (seenTids[PROVIDER_TEMPLATES[j].id]) continue
    var tpl = JSON.parse(JSON.stringify(PROVIDER_TEMPLATES[j]))
    if (tpl.id === 'sensenova') { tpl.account = ''; tpl.skKey = '' }
    exported.push(tpl)
  }
  return JSON.stringify({ providers: exported }, null, 2)
}

// 根据 id 查找模板
export function getTemplateById(id) {
  return PROVIDER_TEMPLATES.find(p => p.id === id) || null
}
