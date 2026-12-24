// 原生 ID 来自 agy models 和本机记录（含 Hydrogen 的 tiered-high）。以下模型的缓存读取和输出均为输入的 0.05 和 5 倍，
// 因此每百万等价 Token 只需乘输入单价。价格来源和生效范围见 agy Web UI 用量设计。
export const antigravityPrices = new Map()
const levels = ['low', 'medium', 'high']
const extended = [...levels, 'xhigh']
for (const [pool, model, price, efforts, since = 0] of [
  ['gemini', 'gemini-helium', 1.5, extended],
  ['gemini', 'gemini-4-hydrogen', 1.5, [...extended, 'tiered-high']],
  ['gemini', 'gemini-4-neon', 3, extended],
  ['gemini', 'gemini-4-carbon', 4, levels, Date.UTC(2026, 11, 1)],
  ['3p', 'claude-opus-5-5', 4, levels],
  ['3p', 'claude-sonnet-5-5', 2, levels],
]) {
  for (const effort of efforts) antigravityPrices.set(model + '-' + effort, { pool, price, since })
}

/** 标价仅用原生模型及该次计量，独立于订阅余量和校准状态。 */
export function antigravityCost(model, time, tokens) {
  const entry = antigravityPrices.get(model)
  if (!entry || entry.since && !(time >= entry.since) || !Number.isFinite(tokens) || tokens < 0) return
  return tokens * entry.price / 1e6
}
