<#
  Держит кэш сборки C:\bt\bars в пределе (решение автора 24-12-2026: 20 ГБ).
  Описание: docs/knowledge/build.md, раздел «Предел размера кэша сборки».

  Использование:  pwsh -File scripts/limit-build-cache.ps1 [-LimitGB 20] [-ReportOnly]
  Пока идёт cargo или запущена программа из кэша, ничего не удаляет.
#>
param([double]$LimitGB = 20, [switch]$ReportOnly)
$ErrorActionPreference = 'Stop'

# Путь задан здесь, а не берётся из CARGO_TARGET_DIR: чужой каталог этот скрипт не удалит.
$cache = Join-Path $env:SystemDrive 'bt\bars'
if (-not (Test-Path -LiteralPath $cache)) { Write-Host "Кэша сборки $cache нет."; exit 0 }
if ((Get-Item -LiteralPath $cache -Force).LinkType) { throw "$cache — ссылка на другой каталог, очистка отменена." }

$options = [IO.EnumerationOptions]::new()
$options.RecurseSubdirectories = $true
$options.IgnoreInaccessible = $true
$options.AttributesToSkip = [IO.FileAttributes]::ReparsePoint
function Get-CacheSizeGB {
    $bytes = 0L
    foreach ($file in [IO.DirectoryInfo]::new($cache).EnumerateFiles('*', $options)) { $bytes += $file.Length }
    [math]::Round($bytes / 1GB, 1)
}

$size = Get-CacheSizeGB
Write-Host "Кэш сборки ${cache}: $size ГБ, предел $LimitGB ГБ."
if ($size -le $LimitGB) { exit 0 }

$busy = @(Get-Process cargo, rustc -ErrorAction Ignore) +
    @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$cache\", [StringComparison]::OrdinalIgnoreCase) })
if ($busy.Count) {
    Write-Warning "Предел превышен, но кэш занят ($(($busy.Name | Sort-Object -Unique) -join ', ')). Повторите после завершения."
    exit 0
}

# Сначала то, что дешевле восстановить; release хранит llama.cpp для установщика и уходит последним.
$stages = @(
    @('debug\incremental', 'release\incremental'),
    @('debug'),
    @('release')
)
foreach ($stage in $stages) {
    foreach ($name in $stage) {
        $path = Join-Path $cache $name
        if (-not (Test-Path -LiteralPath $path)) { continue }
        if ($ReportOnly) { Write-Host "Была бы удалена папка $path"; continue }
        Remove-Item -LiteralPath $path -Recurse -Force -Confirm:$false
        Write-Host "Удалена папка $path"
    }
    if ($ReportOnly) { continue }
    $size = Get-CacheSizeGB
    if ($size -le $LimitGB) { break }
}
if (-not $ReportOnly) { Write-Host "Кэш сборки после очистки: $size ГБ." }
exit 0
