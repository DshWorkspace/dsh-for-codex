/** 取消一次等待不会中断仍被其他视图使用的目录或事件流。 */
export async function waitForRead(operation, signal) {
  if (!signal) return operation
  const cancelled = Promise.withResolvers()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([operation, cancelled.promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
