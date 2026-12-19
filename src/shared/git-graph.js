export const gitGraphNamespace = 'codexGitGraph'
export const gitGraphPackage = 'dsh-for-codex-git-graph'

/** 只适配 WhitePlusMS 的 (Agent, 请求, signal) 接口。两端各自沿用原插件的请求与结果编解码器。 */
export function gitGraphDescriptors(descriptors) {
  const invocations = []
  for (const descriptor of descriptors) {
    const { method, namespace, parameters } = descriptor
    if (namespace !== 'gitGraph' || descriptor.id !== `@whiteplusms/dsh-git-graph#gitGraph/${method}`) continue
    const [agent, request] = parameters
    if (parameters.length !== 2 || agent.lookup !== 'agent' || request.source !== 'json') continue
    invocations.push({
      id: `${gitGraphPackage}#${gitGraphNamespace}/${method}`,
      namespace: gitGraphNamespace, service: gitGraphNamespace, method, implementation: 'forward',
      invocation: { kind: 'direct' }, cancellation: descriptor.cancellation,
      // 由 Host 在核对调用者后解析目录，避免 Gateway 提前恢复原生 Agent。
      parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: agent.codec }, request],
      result: descriptor.result,
    })
  }
  return invocations
}
