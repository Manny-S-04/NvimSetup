<#
F5 smoke test: opens Neovim, presses your real F5 N times, checks the app answers HTTP each time
(only after the debugger has attached), stops it with Shift+F5, and prints how far every run got.
Exit code 0 = every run reached the app, 1 = at least one didn't.

  .\scripts\f5-smoke.ps1                         20 runs against a throwaway web app in %TEMP%
  .\scripts\f5-smoke.ps1 -Fast                   F5 straight after Shift+F5 (restart race)
  .\scripts\f5-smoke.ps1 -Path C:\src\Woodward -File C:\src\Woodward\Clearview.Web\Program.cs
                                                 your real project; uses your remembered F5 project/profile
Options: -Runs 20  -TimeoutSec 180  -Url http://localhost:5000 (default: first http:// applicationUrl
in launchSettings.json under -Path).  Full report: nvim-data\f5smoke\report.json, dap log alongside.
#>
param(
    [int]$Runs = 20,
    [string]$Path,
    [string]$File,
    [string]$Url,
    [int]$TimeoutSec = 180,
    [switch]$Fast
)
$ErrorActionPreference = 'Stop'

if (-not $Path) {
    # Throwaway web app: one http profile on a fixed port, so nothing prompts and the probe knows where to look.
    $Path = Join-Path $env:TEMP 'f5smoke\SmokeApp'
    if (-not (Test-Path (Join-Path $Path 'SmokeApp.csproj'))) {
        dotnet new web -n SmokeApp -o $Path --force | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'dotnet new web failed' }
    }
    $props = Join-Path $Path 'Properties'
    New-Item -ItemType Directory -Force $props | Out-Null
    $launch = '{ "profiles": { "http": { "commandName": "Project", "launchBrowser": false, ' +
              '"applicationUrl": "http://localhost:5287", ' +
              '"environmentVariables": { "ASPNETCORE_ENVIRONMENT": "Development" } } } }'
    [IO.File]::WriteAllText((Join-Path $props 'launchSettings.json'), $launch)  # no BOM
}
$Path = (Resolve-Path $Path).Path

if (-not $File) {
    $File = Get-ChildItem $Path -Recurse -Filter Program.cs |
        Where-Object { $_.FullName -notmatch '\\(bin|obj)\\' } |
        Select-Object -First 1 -ExpandProperty FullName
    if (-not $File) { throw "No Program.cs under $Path; pass -File" }
}

$logDir = (& nvim --headless --clean -c "lua io.write(vim.fn.stdpath('log'))" -c 'qa!' 2>$null | Out-String).Trim()
$report = Join-Path $logDir 'f5smoke\report.json'
Remove-Item $report -ErrorAction SilentlyContinue

$smoke = "F5Smoke $Runs $TimeoutSec $Url".Trim()
Push-Location $Path
try {
    & nvim $File -c 'let g:f5smoke_quit=1' -c "let g:f5smoke_fast=$([int]$Fast.IsPresent)" -c $smoke
    $code = $LASTEXITCODE
} finally { Pop-Location }

if (-not (Test-Path $report)) {
    Write-Host "No report at $report (nvim exited $code before finishing)" -ForegroundColor Red
    exit 1
}
$r = Get-Content $report -Raw | ConvertFrom-Json
$r.runs | ForEach-Object {
    [pscustomobject]@{
        Run      = $_.run
        OK       = $_.ok
        Stage    = $_.stage
        'App (s)' = if ($_.ms.http) { [math]::Round($_.ms.http / 1000, 1) } else { '' }
        Error    = $_.error
    }
} | Format-Table -AutoSize

foreach ($run in $r.runs | Where-Object { -not $_.ok }) {
    Write-Host "Run $($run.run): $($run.error)" -ForegroundColor Red
    $run.notes | ForEach-Object { Write-Host "    $_" }
}
$colour = if ($r.passed -eq $r.total) { 'Green' } else { 'Red' }
Write-Host ("{0}/{1} runs reached the app ({2})" -f $r.passed, $r.total, $r.url) -ForegroundColor $colour
Write-Host "Report: $report   dap log: $($r.dap_log)"
exit $(if ($r.passed -eq $r.total) { 0 } else { 1 })
