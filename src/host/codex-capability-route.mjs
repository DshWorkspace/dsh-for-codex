import { CodexRpcError } from './app-server.mjs'
import { isJsonRequest, json, readJsonBody, requestSignal } from './json-route.mjs'

export const requiredValue = value => typeof value === 'string' && Boolean(value.trim())

export function invalidCapabilityRequest(message) {
  return new CodexRpcError({ code: -32602, message })
}

/** 只注册已实现的方法。默认按 Codex RPC 映射错误，业务接口可保留自己的失败响应。 */
export function createCodexCapabilityRoute(path, ownerSignal, get, post, failure) {
  return {
    path: `/api/codex/${path}`,
    methods: [...(get ? ['GET'] : []), ...(post ? ['POST'] : [])],
    requestBody: 'buffered',
    async fetch(request) {
      const signal = requestSignal(request, ownerSignal)
      try {
        if (request.method === 'GET') return json(await get(Object.fromEntries(new URL(request.url).searchParams), signal))
        if (!isJsonRequest(request)) return json({ error: '只接受 JSON 请求。' }, 415)
        const body = await readJsonBody(request)
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidCapabilityRequest('请求格式无效。')
        const result = await post(body, signal)
        return result instanceof Response ? result : json(result)
      } catch (error) {
        if (error instanceof CodexRpcError) {
          return json({ error: error.message }, error.code === -32602 ? 400 : 502)
        }
        if (failure) return failure(error, signal)
        return json({ error: '无法读取或更新 Codex 状态。请检查共享 App Server 是否正在运行。' }, 503)
      }
    },
  }
}
