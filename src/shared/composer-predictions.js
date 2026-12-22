export const predictionSettingsEndpoint = 'prediction-settings'
export const predictionsEndpoint = 'predictions'
export const predictionCacheEndpoint = 'predictions-cache'

export const defaultPredictionSettings = Object.freeze({ enabled: true })

export function normalizePredictionEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const turnId = typeof entry.turnId === 'string' ? entry.turnId.trim() : ''
  const text = typeof entry.text === 'string' ? entry.text.trim() : ''
  if (!turnId || !text) return null
  return { turnId, text, updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0 }
}

export const predictionOutputSchema = Object.freeze({
  type: 'object',
  properties: {
    suggestion: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
  required: ['suggestion'],
  additionalProperties: false,
})

export function isPredictionSettingValue(key, value) {
  return key === 'enabled' && typeof value === 'boolean'
}

/** 优先使用远程下发的带 Schema 提示词；缺失时按官方约定拼接严格 JSON 输出约束。 */
export function buildPredictionPrompt(config) {
  if (typeof config?.prompt_with_schema === 'string' && config.prompt_with_schema.trim()) {
    return config.prompt_with_schema
  }
  if (typeof config?.prompt === 'string' && config.prompt.trim()) {
    return `${config.prompt}\n\nReturn only JSON matching this schema: ${JSON.stringify(predictionOutputSchema)}.`
  }
  return null
}

/** 仅接受符合官方 JSON 结构的非空单行建议，放弃预测或格式异常时统一返回 null。 */
export function parsePredictionText(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  let parsed
  try {
    parsed = JSON.parse(text.trim())
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.suggestion !== 'string') return null
  const normalized = parsed.suggestion.replace(/\s+/g, ' ').trim()
  return normalized || null
}
