import protobuf from 'protobufjs'
import { AcpHostError } from '../errors.mjs'
import { stepEntry, turnOutcome, userEntry } from './projection.mjs'

// agent.v1 revision 1 的历史由内容寻址的 protobuf 构成。仅声明投影使用的字段，
// 未识别的步骤不能当作文本解码，也不把原始 blob、工具凭据或上下文传给网页。
const { root } = protobuf.parse(`
syntax = "proto3";
message Turn { Agent agent = 1; Shell shell = 2; }
message Agent { bytes user = 1; repeated bytes steps = 2; string requestId = 3; Run run = 17; }
message Run { string id = 1; uint32 status = 2; uint64 start = 3; uint64 end = 4; uint32 interruptReason = 6; }
message Shell { bytes command = 1; bytes output = 2; }
message User {
  string text = 1; string messageId = 2; Context selectedContext = 3; uint32 mode = 4; bytes history = 10;
  bytes textBlobId = 18; bool turnSteer = 24; uint64 startedAtMs = 25;
}
message Context { repeated Image selectedImages = 1; repeated File files = 4; }
message File { string path = 2; }
message Image { bytes blobId = 1; string mimeType = 7; bytes data = 8; }
message Step { Text textDelta = 1; Tool tool = 2; Text thinkingDelta = 3; }
message Text { string text = 1; uint64 startedAtMs = 2; uint64 completedAtMs = 3; }
message Tool {
  ShellCall shellToolCall = 1; PathCall deleteToolCall = 3; GlobCall globToolCall = 4;
  ReadCall readToolCall = 8; TodoCall updateTodosToolCall = 9; EditCall editToolCall = 12; PathCall lsToolCall = 13;
  bytes grepToolCall = 5; bytes mcpToolCall = 15; bytes taskToolCall = 19;
  SearchCall webSearchToolCall = 18; FetchCall webFetchToolCall = 37; SearchCall xSearchToolCall = 82;
  bytes askQuestionToolCall = 23; string toolCallId = 57; uint64 startedAtMs = 59;
}
// WebSearch 和 XSearch 的首字段都是查询词。只还原审批目标与失败状态，不读取网页正文。
message SearchCall { SearchArgs args = 1; WebResult result = 2; }
message SearchArgs { string query = 1; }
message FetchCall { FetchArgs args = 1; WebResult result = 2; }
message FetchArgs { string url = 1; }
message WebResult { bytes error = 2; WebRejected rejected = 3; }
message WebRejected { string reason = 1; }
message TodoCall { TodoArgs args = 1; }
message TodoArgs { repeated Todo todos = 1; bool merge = 2; }
message Todo { string id = 1; string content = 2; uint32 status = 3; }
message PathCall { Path args = 1; }
message Path { string path = 1; }
message ReadCall { ReadArgs args = 1; ReadResult result = 2; }
message ReadArgs { string path = 1; int32 offset = 2; int32 limit = 3; }
message ReadResult { ReadSuccess success = 1; ReadError error = 2; }
message ReadSuccess {
  string content = 1; bool isEmpty = 2; bool exceededLimit = 3; uint32 totalLines = 4;
  ReadRange readRange = 8; bytes contentBlobId = 10;
}
message ReadRange { uint32 startLine = 1; uint32 endLine = 2; }
message ReadError { string errorMessage = 1; }
message GlobCall { GlobArgs args = 1; GlobResult result = 2; }
message GlobArgs { string targetDirectory = 1; string globPattern = 2; }
message GlobResult { GlobSuccess success = 1; GlobError error = 2; }
message GlobSuccess {
  string pattern = 1; string path = 2; repeated string files = 3; int32 totalFiles = 4;
  bool clientTruncated = 5; bool ripgrepTruncated = 6;
}
message GlobError { string error = 1; }
message EditCall { Path args = 1; EditResult result = 2; }
message EditResult { Edit success = 1; bytes writePermissionDenied = 4; bytes rejected = 6; bytes error = 7; }
message Edit { string path = 1; string beforeFullFileContent = 6; string afterFullFileContent = 7; }
message ShellCall { Command args = 1; ShellResult result = 2; }
message Command { string command = 1; string description = 15; }
message ShellResult { Output success = 1; ShellFailure failure = 2; bytes timeout = 3; bytes rejected = 4; bytes permissionDenied = 7; }
// 两种回执的合并输出字段不同。只有失败回执实际记录了非零退出码。
message Output { string workingDirectory = 2; string stdout = 5; string stderr = 6; uint64 executionTime = 7; string interleavedOutput = 10; }
message ShellFailure {
  string workingDirectory = 2; int32 exitCode = 3; string stdout = 5; string stderr = 6;
  uint64 executionTime = 7; string interleavedOutput = 9;
}
message ShellOutput { string stdout = 1; string stderr = 2; }
`)

function decode(name, data) {
  const type = root.lookupType(name)
  return type.toObject(type.decode(Buffer.from(data, 'base64')), { bytes: String, longs: Number })
}

// GetSessionBlobs 每次最多接受 64 个引用，单轮的步骤也可能超限。部分返回时只补当前批的缺项。
const blobBatchSize = 64

async function fetchBlobs(peer, sessionId, cache, ids, signal, optional = false) {
  signal?.throwIfAborted()
  const missing = [...new Set(ids.filter(id => id && !cache.has(id)))]
  for (let start = 0; start < missing.length; start += blobBatchSize) {
    let batch = missing.slice(start, start + blobBatchSize)
    while (batch.length) {
      const result = await peer.call('GetSessionBlobs', { sessionId, blobIds: batch }, signal)
      signal?.throwIfAborted()
      for (const blob of result.blobs ?? []) cache.set(blob.blobId, blob.data ?? '')
      const next = batch.filter(id => !cache.has(id))
      if (next.length === batch.length) {
        if (optional) break
        throw new AcpHostError('Grok 会话历史不完整，请重新连接。', 409)
      }
      batch = next
    }
  }
}

/** 大段 Read 文本可以单独存放。只取原生文本引用，缺失时保留其余历史，不重读当前磁盘文件。 */
export async function loadReadContents(peer, sessionId, reads, signal, cache = new Map()) {
  await fetchBlobs(peer, sessionId, cache, reads.map(read => read.contentBlobId), signal, true)
  for (const read of reads) {
    const data = cache.get(read.contentBlobId)
    if (data != null) read.content = Buffer.from(data, 'base64').toString()
  }
}

async function readPage(peer, sessionId, ids, cache, submitted, signal) {
  await fetchBlobs(peer, sessionId, cache, ids, signal)
  const turns = ids.map(id => decode('Turn', cache.get(id)))
  await fetchBlobs(peer, sessionId, cache, turns.flatMap(({ agent, shell }) =>
    agent ? [agent.user, ...agent.steps ?? []] : [shell?.command, shell?.output]), signal)
  const users = turns.map(({ agent }) => agent?.user && decode('User', cache.get(agent.user)))
  const reads = []
  const steps = turns.map(({ agent }) => agent?.steps?.map(id => {
    const step = decode('Step', cache.get(id))
    const read = step.tool?.readToolCall?.result?.success
    if (read?.contentBlobId) reads.push(read)
    if (step.tool) step.toolCallCompleted = { toolCall: step.tool, callId: id }
    return step
  }))
  await fetchBlobs(peer, sessionId, cache, users.flatMap(user =>
    [user?.textBlobId, ...(user?.selectedContext?.selectedImages ?? []).map(image => image.blobId)]), signal)
  if (reads.length) await loadReadContents(peer, sessionId, reads, signal, cache)
  const log = []
  for (const [index, { agent, shell }] of turns.entries()) {
    if (shell) {
      const args = decode('Command', cache.get(shell.command))
      const success = shell.output && decode('ShellOutput', cache.get(shell.output))
      // 原生 Shell 自成一轮。保留边界，让重放、分支校验和用量索引能区别于模型发起的工具。
      const toolCall = { shellToolCall: { args, result: { success } } }
      log.push({ ...stepEntry({ toolCallCompleted: { callId: ids[index], toolCall } }, 0), kind: 'shell' })
      continue
    }
    const user = users[index]
    if (!user) throw new AcpHostError('Grok 返回了不支持的历史轮次。', 409)
    if (user.textBlobId) user.text = Buffer.from(cache.get(user.textBlobId), 'base64').toString()
    for (const image of user.selectedContext?.selectedImages ?? []) if (image.blobId) image.data = cache.get(image.blobId)
    const entry = userEntry(user, agent.run?.start, submitted?.get(user.messageId))
    if (agent.run?.start && entry.kind === 'prompt') entry.time = agent.run.start
    entry.nativeTurn = agent.requestId ?? agent.run?.id
    entry.before = user.history
    log.push(entry)
    for (const step of steps[index] ?? []) {
      const part = stepEntry(step, step.textDelta?.startedAtMs || step.tool?.startedAtMs || entry.time)
      if (part) log.push(part)
    }
    if (agent.run?.end) {
      const status = { 3: 'FAILED', 4: 'INTERRUPTED' }[agent.run.status]
      // TurnInterruptReason.MAX_STEPS 属于每轮自己的运行记录，lastRun 只描述最后一轮。
      log.push({ kind: 'done', time: agent.run.end, ...turnOutcome(status, agent.run.interruptReason === 2) })
    }
  }
  return log.map(entry => ({ ...entry, replay: true }))
}

/** 以附着时的轮次引用为准。ListSessionTurns 会略过在途轮次，缺少的内容从同一 daemon 读取。 */
export async function grokHistory(peer, sessionId, state, submitted, signal, recent) {
  const turns = state?.turns ?? []
  const pages = []
  let before
  for (let end = turns.length; end > 0; end -= 32) {
    signal?.throwIfAborted()
    const ids = turns.slice(Math.max(0, end - 32), end)
    const cache = new Map()
    if (peer.caps.includes('agent_host_list_session_turns.v1') && (!pages.length || before)) {
      const { page } = await peer.call('ListSessionTurns', { sessionId, before, pageParams: { limit: ids.length } }, signal)
      for (const blob of page.blobs ?? []) cache.set(blob.blobId, blob.data)
      before = page.nextCursor
    }
    pages.unshift(await readPage(peer, sessionId, ids, cache, submitted, signal))
    if (pages.length === 1 && end > ids.length) recent?.(pages[0])
  }
  return pages.flat()
}
