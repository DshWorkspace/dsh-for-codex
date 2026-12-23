import { isMainThread } from 'node:worker_threads'
import { runHub } from './cli.mjs'

// 通知线程与命令共用同一个构建文件，只有主线程可以启动 Hub。
if (isMainThread) main()

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：agy-hub [--hub-port 4400] [agy Hub 参数...]\n' +
      '在本机运行官方 Web UI，自动同步其他入口的会话列表。请勿分享终端中的启动地址。\n' +
      'Linux 可按端口配置 Nginx 局域网入口（默认配置路径 ~/.config/agy-hub/4400.origin）。\n' +
      '同目录的 telegram-link 符号链接指向 dsh-telegram-link 插件时，启动后向已配置的私聊发送局域网链接。')
  } else {
    // 构建时将独立页面脚本嵌入命令，运行时无需定位源码目录或 DSH。
    runHub(argv, AGY_HUB_PAGE).then(code => { process.exitCode = code }, error => {
      console.error('agy-hub: ' + error.message)
      process.exitCode = 1
    })
  }
}
