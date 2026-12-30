/**
 * Plain-Chinese error diagnosis helper for 逍遥忆录 (st-mvu-memory-bridge).
 * Translates raw HTTP/network/JSON/refusal errors into clear human cause + actionable fix steps.
 */

function extractHttpStatus(error, text) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) {
    return error.status;
  }
  const match = String(text || '').match(/\bHTTP\s*([45]\d{2})\b/i);
  return match ? Number.parseInt(match[1], 10) : null;
}

/**
 * Diagnose an error object or message string into a structured user-facing hint.
 */
export function diagnoseError(errorOrMessage, explicitCode = '') {
  const rawMessage = typeof errorOrMessage === 'string'
    ? errorOrMessage
    : (errorOrMessage?.message || String(errorOrMessage || '未知错误'));
  const code = String(explicitCode || errorOrMessage?.code || '').trim().toLowerCase();
  const status = extractHttpStatus(errorOrMessage, rawMessage);
  const lower = rawMessage.toLowerCase();

  if (code === 'aborted' || /手动取消|已取消|aborted/i.test(rawMessage)) {
    return {
      code: 'ABORTED',
      title: '已停止本次请求',
      summary: '操作已被你手动停止，或者刚才切换了对话。',
      steps: ['如果是你自己点停止的，可以忽略这条提示；想继续直接再点一次即可。'],
    };
  }

  if (code === 'not_configured' || /尚未配置|未填写|未配置/.test(rawMessage)) {
    return {
      code: 'NOT_CONFIGURED',
      title: '副接口还没配好',
      summary: '还没填写副接口网址、模型名，或未选择可用的酒馆连接预设。',
      steps: [
        '切到左侧「API 与模型」页。',
        '填好中转站网址、密钥并点「拉取模型列表」选一个模型，或者直接选「酒馆连接预设 / 借用酒馆当前模型」。',
        '点「测试连接」看到绿勾就可以正常使用。',
      ],
    };
  }

  if (status === 401 || /invalid api key|unauthorized|incorrect api key|authentication/i.test(lower)) {
    return {
      code: 'HTTP_401',
      title: '密钥不对或已失效（401）',
      summary: '中转站拒绝了当前的 API 密钥。',
      steps: [
        '到「API 与模型」检查 API 密钥有没有多复制到空格或漏字。',
        '确认这张密钥在中转站后台没有被禁用、过期或用光额度。',
      ],
    };
  }

  if (status === 403 || /forbidden|permission denied/i.test(lower)) {
    return {
      code: 'HTTP_403',
      title: '当前密钥没有权限访问这个模型（403）',
      summary: '中转站禁止使用当前模型或来源地区受限。',
      steps: [
        '检查你的中转站分组是否开通了这个模型。',
        '点「拉取模型列表」重新挑一个账户里有权限的模型再测。',
      ],
    };
  }

  if (status === 404 || /model.*not found|does not exist|404/i.test(lower)) {
    return {
      code: 'HTTP_404',
      title: '接口网址或模型名填错了（404）',
      summary: '中转站找不到你填的接口路径或模型名字。',
      steps: [
        '检查网址末尾是否需要 /v1（比如 https://你的域名/v1）。',
        '点「拉取模型列表」直接下拉选模型，避免手打拼错。',
      ],
    };
  }

  if (status === 429 || /rate limit|too many requests|quota|insufficient_quota|余额不足/i.test(lower)) {
    return {
      code: 'HTTP_429',
      title: '请求太频繁或余额不足（429）',
      summary: '中转站限流了，或者当前账户余额/免费额度用光了。',
      steps: [
        '稍等 10～30 秒后重试一次。',
        '检查中转站余额，或把「每聊几轮自动整理」调大一点（例如 3～5 轮）减少调用频率。',
      ],
    };
  }

  if ((status !== null && status >= 500) || /bad gateway|service unavailable|internal server error/i.test(lower)) {
    return {
      code: `HTTP_${status || 500}`,
      title: `中转站或上游服务器开小差了（${status || '5xx'}）`,
      summary: '不是插件坏了，是对面中转站或模型服务端暂时报错。',
      steps: [
        '等几秒钟再重试，或在「API 与模型」里把「失败自动重试次数」设为 1～2 次。',
        '如果一直 502/503，建议切换一套备用 API 预设。',
      ],
    };
  }

  if (code === 'cors_or_network_error' || /failed to fetch|cors|networkerror|load failed/i.test(lower)) {
    return {
      code: 'CORS_OR_NETWORK',
      title: '浏览器直连被跨域拦截或断网（CORS）',
      summary: '该中转站没有开放浏览器网页直连权限（CORS），所以网页直接请求被浏览器拦下了。',
      steps: [
        '最稳解法：到「API 与模型」把连接方式切为「酒馆连接预设」或「借用酒馆当前模型」（由酒馆服务端代发，100% 绕开跨域）。',
        '或者更换支持浏览器 CORS 跨域的中转站网址。',
      ],
    };
  }

  if (code === 'timeout' || /超时|timed out|timeout/i.test(lower)) {
    return {
      code: 'TIMEOUT',
      title: '副模型响应超时',
      summary: '等待副模型回复的时间超过了上限，本次任务已自动中止。',
      steps: [
        '思考模型（如带很长思考链的模型）容易慢，建议整理旧事改用响应快的轻量模型（如 Flash）。',
        '也可以到「API 与模型」把「请求超时（秒）」调大（例如 120 秒）。',
      ],
    };
  }

  if (code === 'model_refusal' || /拒答|cannot fulfill|无法处理/.test(rawMessage)) {
    return {
      code: 'MODEL_REFUSAL',
      title: '副模型拒绝整理这段剧情',
      summary: '当前副模型触发了内容拦截，未返回有效旧事（这几楼已完整保留，不会丢数据）。',
      steps: [
        '到「API 与模型」换一个尺度更宽松的副模型预设，再点「现在整理一次」。',
        '或直接在「旧事录」点「+ 手动记一条」补记关键事实。',
      ],
    };
  }

  if (code === 'json_parse_failed' || /json/i.test(lower)) {
    return {
      code: 'JSON_FORMAT',
      title: '副模型没按规定格式返回',
      summary: '副模型回复了一堆闲话，没能解析出结构化数据（待整理楼层已安全保留）。',
      steps: [
        '把「API 与模型」里的温度调低到 0.1～0.3，能让模型更乖乖按格式输出。',
        '若某个小模型老是不守格式，建议换一套更稳的副模型预设。',
      ],
    };
  }

  if (/quotaexceeded|存储空间不足/i.test(lower)) {
    return {
      code: 'STORAGE_QUOTA',
      title: '浏览器本地存储空间不足',
      summary: '当前浏览器存储快满了，密钥或缓存可能存不进去。',
      steps: [
        '清理浏览器不用的站点缓存，或避免在无痕/隐私模式下长期游玩。',
      ],
    };
  }

  return {
    code: 'UNKNOWN_ERROR',
    title: '操作执行遇到异常',
    summary: rawMessage.slice(0, 140),
    steps: [
      '到「API 与模型」点一次「测试连接」，确认接口是否畅通。',
      '如果反复出现，到「护航与数据」导出脱敏日志发出来排查。',
    ],
  };
}
