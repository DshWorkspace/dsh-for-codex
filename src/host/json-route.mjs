/** 会话和配置响应只对当前请求有效。 */
export function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function requestSignal(request, ownerSignal) {
  return ownerSignal ? AbortSignal.any([request.signal, ownerSignal]) : request.signal
}

export function isJsonRequest(request) {
  return request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json'
}

/** 无法解析时沿用各接口自己的字段校验和错误文案。 */
export function readJsonBody(request) {
  return request.json().catch(() => null)
}
