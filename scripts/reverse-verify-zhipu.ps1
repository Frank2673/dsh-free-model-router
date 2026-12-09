# 智谱清言 provider 新增判据的反向验证
#
# 目的：证明 tests/check-zhipu-web.mjs 里那几条新判据**不是白捡的绿灯** ——
# 把实现改坏，对应判据必须变红。改完必须还原。
#
# 每一条：
#   1. 备份源文件（绝对路径，见下方教训）
#   2. 改坏一处
#   3. 跑测试，确认变红
#   4. 还原，确认还原成功
#
# 教训（Kimi 那轮踩过）：PowerShell 的 Set-Location 不影响 [System.IO.File] 静态调用
# 的工作目录，备份/还原必须用绝对路径 Join-Path。

$ErrorActionPreference = 'Continue'
$Project = 'E:\AI_Project\Deepseek Harness resource\19-dsh-free-model-router'
$Src = Join-Path $Project 'src\zhipu-web.ts'
$Providers = Join-Path $Project 'src\web-providers.ts'
$Test = 'tests/check-zhipu-web.mjs'

$results = @()

function Backup([string]$Path) {
    $copy = "$Path.reverse.bak"
    Copy-Item -LiteralPath $Path -Destination $copy -Force
    return $copy
}

function Restore([string]$Path, [string]$Copy) {
    Copy-Item -LiteralPath $Copy -Destination $Path -Force
    $ok = (Get-FileHash -LiteralPath $Path).Hash -eq (Get-FileHash -LiteralPath $Copy).Hash
    Remove-Item -LiteralPath $Copy -Force
    return $ok
}

function Patch([string]$Path, [string]$Old, [string]$New, [string]$Label) {
    $text = [System.IO.File]::ReadAllText($Path)
    $count = ([regex]::Matches($text, [regex]::Escape($Old))).Count
    if ($count -ne 1) {
        return @{ label = $Label; patched = $false; count = $count }
    }
    $text = $text.Replace($Old, $New)
    [System.IO.File]::WriteAllText($Path, $text, (New-Object System.Text.UTF8Encoding($false)))
    return @{ label = $Label; patched = $true; count = $count }
}

function RunZhipuTest() {
    Push-Location $Project
    $out = & node $Test 2>&1 | Out-String
    $code = $LASTEXITCODE
    Pop-Location
    return @{ code = $code; out = $out }
}

Write-Host '=== 反向验证 1：额度判据必须排在鉴权前面 ==='
Write-Host '（把 classifyZhipuStatus 里的 quota/auth 两条判断调换顺序）'
$bak = Backup $Src
try {
    $old = @"
  if (quotaish && status !== 401 && status !== 403) return 429
  if (authish) return 401
"@
    $new = @"
  if (authish) return 401
  if (quotaish && status !== 401 && status !== 403) return 429
"@
    $p = Patch $Src $old $new '额度/鉴权顺序'
    Write-Host "  改坏: patched=$($p.patched) count=$($p.count)"
    if ($p.patched) {
        $r = RunZhipuTest
        $hit = $r.out -match '限流文案同时含额度词'
        Write-Host "  测试退出码: $($r.code)  额度优先判据变红: $hit"
        ($r.out -split "`n" | Select-String -Pattern '^\s*x ' | Select-Object -First 4) | ForEach-Object { Write-Host "    $_" }
        $results += [pscustomobject]@{
            label = '额度判据优先于鉴权'
            passed = ($r.code -ne 0 -and $hit)
            detail = "exit=$($r.code) 判据变红=$hit"
        }
    }
} finally {
    $ok = Restore $Src $bak
    Write-Host "  还原: $ok"
}

Write-Host ''
Write-Host '=== 反向验证 2：末尾全量快照不能整段重吐 ==='
Write-Host '（把"严格前缀延长"的 delta 从"只吐尾巴"改成"整段重吐"）'
$bak = Backup $Src
try {
    $old = "    return { kind: 'extend', delta: b.slice(a.length).join(''), canonical: incoming }"
    $new = "    return { kind: 'extend', delta: incoming, canonical: incoming }"
    $p = Patch $Src $old $new 'extend 的 delta'
    Write-Host "  改坏: patched=$($p.patched) count=$($p.count)"
    if ($p.patched) {
        $r = RunZhipuTest
        $hit = $r.out -match '末尾全量快照不重复吐|真机 20 帧完整序列'
        Write-Host "  测试退出码: $($r.code)  快照去重判据变红: $hit"
        ($r.out -split "`n" | Select-String -Pattern '^\s*x ' | Select-Object -First 4) | ForEach-Object { Write-Host "    $_" }
        $results += [pscustomobject]@{
            label = '末尾全量快照不重吐'
            passed = ($r.code -ne 0 -and $hit)
            detail = "exit=$($r.code) 判据变红=$hit"
        }
    }
} finally {
    $ok = Restore $Src $bak
    Write-Host "  还原: $ok"
}

Write-Host ''
Write-Host '=== 反向验证 3：think 通道的字段名是 think 不是 text ==='
Write-Host '（把 think 分流改成只读 text —— 真机里思考链整段会丢失）'
$bak = Backup $Src
try {
    $old = "      const raw = type === 'think' ? (item?.think ?? item?.text) : item?.text"
    $new = "      const raw = item?.text"
    $p = Patch $Src $old $new 'think 字段名'
    Write-Host "  改坏: patched=$($p.patched) count=$($p.count)"
    if ($p.patched) {
        $r = RunZhipuTest
        $hit = $r.out -match '载荷字段名是 think'
        Write-Host "  测试退出码: $($r.code)  think 字段判据变红: $hit"
        ($r.out -split "`n" | Select-String -Pattern '^\s*x ' | Select-Object -First 4) | ForEach-Object { Write-Host "    $_" }
        $results += [pscustomobject]@{
            label = 'think 走 think 字段'
            passed = ($r.code -ne 0 -and $hit)
            detail = "exit=$($r.code) 判据变红=$hit"
        }
    }
} finally {
    $ok = Restore $Src $bak
    Write-Host "  还原: $ok"
}

Write-Host ''
Write-Host '=== 反向验证 4：智谱必须注册进统一登记表（产物层） ==='
Write-Host '（把 web-providers.ts 里的智谱条目删掉，重 build 后 check-bundle 必须红）'
$bak = Backup $Providers
try {
    $text = [System.IO.File]::ReadAllText($Providers)
    $start = $text.IndexOf("  {`r`n    id: ZHIPU_PROVIDER,")
    if ($start -lt 0) { $start = $text.IndexOf("  {`n    id: ZHIPU_PROVIDER,") }
    $end = $text.IndexOf("  },", $start)
    if ($start -ge 0 -and $end -gt $start) {
        $text = $text.Remove($start, $end - $start + 5)
        [System.IO.File]::WriteAllText($Providers, $text, (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "  改坏: 已删除智谱条目"
        Push-Location $Project
        & node scripts/build.mjs *> $null
        $out = & node tests/check-bundle.mjs 2>&1 | Out-String
        $code = $LASTEXITCODE
        Pop-Location
        $hit = $out -match '智谱清言网页版注册进了登记表'
        Write-Host "  产物核对退出码: $code  登记表判据变红: $hit"
        ($out -split "`n" | Select-String -Pattern '智谱' | Select-Object -First 5) | ForEach-Object { Write-Host "    $_" }
        $results += [pscustomobject]@{
            label = '智谱注册进统一登记表'
            passed = ($code -ne 0 -and $hit)
            detail = "exit=$code 判据变红=$hit"
        }
    } else {
        Write-Host '  改坏: 找不到智谱条目（源码结构变了）'
        $results += [pscustomobject]@{ label = '智谱注册进统一登记表'; passed = $false; detail = '未能定位条目' }
    }
} finally {
    $ok = Restore $Providers $bak
    Write-Host "  还原: $ok"
    Push-Location $Project
    & node scripts/build.mjs *> $null
    Pop-Location
    Write-Host '  已重新构建产物（回到干净状态）'
}

Write-Host ''
Write-Host '=== 反向验证结论 ==='
$results | ForEach-Object {
    $mark = if ($_.passed) { 'PASS' } else { 'FAIL' }
    Write-Host "  [$mark] $($_.label) —— $($_.detail)"
}
$allOk = ($results | Where-Object { -not $_.passed }).Count -eq 0
Write-Host ""
Write-Host "REVERSE_ALL_PASS: $allOk"
exit ($(if ($allOk) { 0 } else { 1 }))
