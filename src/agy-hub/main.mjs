import { runHub } from './cli.mjs'

const argv = process.argv.slice(2)
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('用法：agy-hub [--hub-port 4400] [agy Hub 参数...]\n' +
    '在本机运行官方 Web UI，自动同步其他入口的会话列表。请勿分享终端中的启动地址。\n' +
    'Linux 可按端口配置 Nginx 局域网入口（默认配置路径 ~/.config/agy-hub/4400.origin）。')
} else {
  // 构建时将独立页面脚本嵌入命令，运行时无需定位源码目录或 DSH。
  runHub(argv, AGY_HUB_PAGE).then(code => { process.exitCode = code }, error => {
    console.error('agy-hub: ' + error.message)
    process.exitCode = 1
  })
}
