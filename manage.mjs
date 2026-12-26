import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const standalone = existsSync(join(root, 'package.json'))
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const own = standalone ? read(join(root, 'package.json')) : null
const actions = ['check', 'install', 'upgrade', 'remove']
const [action = 'check', ...args] = process.argv.slice(2)
const target = standalone ? own.name : args.shift() || 'all'
const profile = args.shift() || 'web'
const source = standalone && args.shift()
function fail(text) { console.error(text); process.exit(1) }
if (!actions.includes(action) || args.length ||
    !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,99}$/u.test(profile) ||
    profile.endsWith('.') || profile.toLowerCase() === 'node_modules') fail('请检查操作名和配置名称。')
if (source && !/^(?:https:\/\/github\.com\/|github:)[\w-]+\/[\w.-]+(?:#[a-f0-9]{7,40})?$/i.test(source)) {
  fail('自选来源仅支持明确的 GitHub 仓库地址，不接受附带凭据或参数的 URL。')
}

function execute(file, params) {
  const result = spawnSync(file, params, { stdio: 'inherit', shell: false, windowsHide: true })
  if (result.error || result.status !== 0) fail('命令未完成，请检查 DSH 路径、配置权限和上方提示。')
}

const available = standalone ? [own] : read(join(root, 'packages', 'manifest.json'))
const selected = available.filter(p => target === 'all' || p.name === target || p.repo === target)
if (!selected.length) fail('未识别的插件。可用 node manage.mjs check 查看本地清单。')
const paths = []
for (const pkg of selected) {
  if (!/^dsh-[a-z0-9-]+$/.test(pkg.name) || !/^\d+\.\d+\.\d+$/.test(pkg.version)) fail('插件清单格式不正确。')
  const file = pkg.name + '-' + pkg.version + '.tgz'
  if (!standalone && action !== 'remove') {
    const path = join(root, 'packages', file)
    if (!existsSync(path) || createHash('sha256').update(readFileSync(path)).digest('hex') !== pkg.sha256) {
      fail('安装包缺失或校验失败，请恢复原始交付目录。')
    }
    paths.push(path)
  }
  if (action === 'check') console.log('✓ ' + pkg.name + ' ' + pkg.version)
}
if (action === 'check') {
  console.log('未更改 DSH。可用 install、upgrade 或 remove。')
  process.exit(0)
}
if (standalone && action !== 'remove') {
  if (source) paths.push(source)
  else {
    // DSH persists file: references, so retain the archive for later reinstalls.
    const dest = join(root, '.dsh-packages')
    mkdirSync(dest, { recursive: true })
    const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const pack = ['pack', root, '--pack-destination', dest, '--offline', '--ignore-scripts', '--silent']
    if (existsSync(npm)) execute(process.execPath, [npm, ...pack])
    else if (process.platform !== 'win32') execute('npm', pack)
    else fail('未找到随 Node.js 安装的 npm。也可使用交付根目录里的预打包版本。')
    paths.push(join(dest, own.name + '-' + own.version + '.tgz'))
  }
}

const cmd = ['plugin', '--profile', profile, ...(action === 'remove'
  ? ['remove', ...selected.map(p => p.name)] : ['add', ...paths])]
const checkout = process.env.DSH_CHECKOUT || join(homedir(), 'dsh-harness')
const candidates = process.env.DSH_CLI ? [resolve(process.env.DSH_CLI)] : [
  join(checkout, 'apps', 'cli', 'lib', 'bin.js'),
  ...[dirname(process.execPath), process.env.APPDATA && join(process.env.APPDATA, 'npm')]
    .filter(Boolean).map(dir => join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')),
]
const cli = candidates.find(file => existsSync(file) && /\.[cm]?js$/i.test(file))
if (cli) execute(process.execPath, [cli, ...cmd])
else if (!process.env.DSH_CLI && process.platform !== 'win32') execute('dsh', cmd)
else fail('未找到本机 DSH。请设置 DSH_CLI 为已安装的 DSH 命令行入口 bin.js 的完整路径。')
console.log('操作完成。请在方便时重启目标 DSH 并刷新页面。')
