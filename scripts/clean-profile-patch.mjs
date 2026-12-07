#!/usr/bin/env node
// 清理 DSH profile patch 里的「已卸载插件 disabled 残留条目」。
//
// 为什么需要这个脚本：
//   dsh-super-injector 的 dev_uninject_plugin 会往
//   ~/.dsh/profiles/<profile>/cordis.patch.yml 追加一条
//     - id: <插件名>
//       disabled: true
//   用来阻断该插件的 bundle patch 被官方装配路径自动加回。
//   但注入器里没有「删除条目」的函数（writePatch 只追加、按 id 去重），
//   所以卸载→重新注入之后，这条 disabled: true 会永久留在 patch 文件里。
//   对走 loader.create 幽灵 entry 的注入路径无害（本次运行实测正常），
//   但会屏蔽官方装配路径（dsh plugin add / dev_install_package）——
//   那条路径读的是 patch 文件里的 disabled。
//
// 用法：
//   node scripts/clean-profile-patch.mjs --dry-run          # 只列出将要删的条目
//   node scripts/clean-profile-patch.mjs --plugin dsh-free-model-router   # 真删
//   node scripts/clean-profile-patch.mjs --all               # 删所有 disabled 残留
//
// 安全约定：
//   - 只动 ~/.dsh/profiles/*/cordis.patch.yml，不碰其它文件；
//   - 每个文件先备份成 <file>.bak-<时间戳>；
//   - 幂等：没找到目标条目就什么都不做、退出码 0；
//   - 默认 dry-run，必须显式给 --plugin/--all 才真改。
//
// ⚠️ 本脚本会写 ~/.dsh/**（Agent 的写入边界之外），所以由用户手动执行，
//    Agent 只负责交付脚本与命令，不代跑。

import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, copyFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

const PLUGIN_ID = 'dsh-free-model-router'
const args = process.argv.slice(2)

const dryRun = args.includes('--dry-run') || !args.includes('--plugin') && !args.includes('--all')
const onlyPlugin = (() => {
  const i = args.indexOf('--plugin')
  return i >= 0 && args[i + 1] ? args[i + 1] : null
})()
const removeAll = args.includes('--all')

if (!dryRun && !onlyPlugin && !removeAll) {
  console.error('用法: node scripts/clean-profile-patch.mjs [--dry-run] [--plugin <id>] [--all]')
  process.exit(2)
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function profilesDir() {
  return join(dshHome(), 'profiles')
}

if (!existsSync(profilesDir())) {
  console.log(`找不到 profiles 目录: ${profilesDir()}`)
  process.exit(0)
}

// cordis.patch.yml 的结构是若干 "- id: xxx" 块；我们按块切分，
// 只删掉「id 命中目标」且「块内含 disabled: true」的块。
function splitBlocks(text) {
  const lines = text.split(/\r?\n/)
  const blocks = []
  let current = null
  for (const line of lines) {
    if (/^\s*-\s+id:/.test(line)) {
      if (current) blocks.push(current)
      current = { header: line, body: [] }
      continue
    }
    if (current) current.body.push(line)
    else {
      // 块之前的前言内容
      if (!blocks.length) blocks.push({ header: null, body: [line] })
      else blocks[blocks.length - 1].body.push(line)
    }
  }
  if (current) blocks.push(current)
  return blocks
}

function blockId(block) {
  if (!block.header) return null
  const m = block.header.match(/^\s*-\s+id:\s*(\S+)/)
  return m ? m[1] : null
}

function blockIsDisabledResidue(block) {
  return block.body.some((l) => /^\s*disabled:\s*true\s*$/.test(l))
}

function blockText(block) {
  const body = block.body.length ? block.body.join('\n') : ''
  return block.header === null ? body : `${block.header}\n${body}`
}

let changed = 0
let scanned = 0

for (const profile of readdirSync(profilesDir())) {
  const patchFile = join(profilesDir(), profile, 'cordis.patch.yml')
  if (!existsSync(patchFile) || !statSync(patchFile).isFile()) continue
  scanned++

  const original = readFileSync(patchFile, 'utf8')
  const blocks = splitBlocks(original)

  const kept = []
  const removed = []
  for (const block of blocks) {
    const id = blockId(block)
    const match = id && (removeAll || id === onlyPlugin) && blockIsDisabledResidue(block)
    if (match) removed.push({ id, text: blockText(block) })
    else kept.push(block)
  }

  if (!removed.length) continue
  changed++

  console.log(`\n[${profile}] ${patchFile}`)
  for (const r of removed) console.log(`  - 删残留条目: id=${r.id}（含 disabled: true）`)

  if (dryRun) continue

  const rebuilt = kept
    .map((b) => (b.header === null ? b.body.join('\n') : `${b.header}\n${b.body.join('\n')}`))
    .join('\n')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${patchFile}.bak-${stamp}`
  copyFileSync(patchFile, backup)
  writeFileSync(patchFile, rebuilt, 'utf8')
  console.log(`  ✓ 已写回；备份: ${backup}`)
}

console.log(
  `\n扫描 profile 数: ${scanned}；命中残留的文件数: ${changed}；模式: ${dryRun ? 'dry-run（未改任何文件）' : '实际写入'}`,
)
if (dryRun && changed) {
  console.log('要真正清理，请加 --plugin <id> 或 --all 重跑。')
}
