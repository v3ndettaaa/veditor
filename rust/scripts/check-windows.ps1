#Requires -Version 5.1
<#
.SYNOPSIS
    Repeatable native Windows (x86_64-pc-windows-msvc) build, test, and smoke-check script
    for the Veditor Rust GPUI Phase 2 viewer.

.DESCRIPTION
    Runs formatting, clippy, unit/integration tests, and a locked release build on a native
    Windows x64 machine without installing global tools or modifying user configuration.
    Logs environment metadata and command outputs under rust/target/qa/windows2.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File rust/scripts/check-windows.ps1
    powershell -ExecutionPolicy Bypass -File rust/scripts/check-windows.ps1 -LaunchSmoke
#>
[CmdletBinding()]
param(
    [switch]$SkipFmt,
    [switch]$SkipClippy,
    [switch]$SkipRelease,
    [switch]$LaunchSmoke,
    [string]$OutDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RustRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
if ([string]::IsNullOrWhiteSpace($OutDir)) {
    $OutDir = Join-Path $RustRoot "target\qa\windows2"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

function Invoke-Step {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$LogName
    )

    $logPath = Join-Path $OutDir $LogName
    Write-Host "`n==> $Name" -ForegroundColor Cyan
    Write-Host "    $FilePath $($Arguments -join ' ')" -ForegroundColor DarkGray

    Push-Location $RustRoot
    try {
        & $FilePath @Arguments 2>&1 | Tee-Object -FilePath $logPath
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    if ($code -ne 0) {
        throw "Step '$Name' failed with exit code $code (log: $logPath)"
    }
    Write-Host "PASS: $Name" -ForegroundColor Green
}

# 1. Host & toolchain diagnostics (read-only)
$envLog = Join-Path $OutDir "windows-env.txt"
$osInfo = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
$gpuInfo = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty Name

$rustcCmd = Get-Command rustc -ErrorAction SilentlyContinue
$cargoCmd = Get-Command cargo -ErrorAction SilentlyContinue
$rustupCmd = Get-Command rustup -ErrorAction SilentlyContinue
$rcCmd = Get-Command rc.exe -ErrorAction SilentlyContinue
$linkCmd = Get-Command link.exe -ErrorAction SilentlyContinue

if (-not $rustcCmd -or -not $cargoCmd) {
    throw "Missing rustc or cargo in PATH. Install Rust (x86_64-pc-windows-msvc) before running."
}

$rustcVer = & rustc -V
$cargoVer = & cargo -V
$activeHost = (& rustc -vV | Select-String "^host:").ToString().Trim()
$rustupTargets = if ($rustupCmd) { (& rustup target list --installed) -join ", " } else { "rustup not in PATH" }

$vswherePath = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vsInstall = if (Test-Path $vswherePath) {
    (& $vswherePath -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath) -join "; "
} else {
    "vswhere.exe not found"
}

@(
    "Timestamp: $(Get-Date -Format o)"
    "OS: $($osInfo.Caption) $($osInfo.Version) (Build $($osInfo.BuildNumber))"
    "PowerShell: $($PSVersionTable.PSVersion)"
    "GPUs: $($gpuInfo -join '; ')"
    "rustc: $rustcVer"
    "cargo: $cargoVer"
    "rustc host: $activeHost"
    "Installed targets: $rustupTargets"
    "VS C++ Tools: $vsInstall"
    "rc.exe in PATH: $(if ($rcCmd) { $rcCmd.Source } else { 'not in PATH (embed-resource will probe Windows SDK)' })"
    "link.exe in PATH: $(if ($linkCmd) { $linkCmd.Source } else { 'not in PATH (cargo will probe MSVC)' })"
) | Set-Content -Path $envLog -Encoding UTF8

Write-Host "Environment summary written to $envLog" -ForegroundColor Yellow
Get-Content $envLog

if ($activeHost -notmatch "windows-msvc") {
    Write-Warning "Active rustc host is '$activeHost'. GPUI 0.3.0 on Windows targets x86_64-pc-windows-msvc."
}

# 2. Locked Rust verification steps
if (-not $SkipFmt) {
    Invoke-Step -Name "Format check" -FilePath "cargo" -Arguments @("fmt", "--all", "--check") -LogName "fmt.log"
}

if (-not $SkipClippy) {
    Invoke-Step -Name "Clippy (--locked --all-targets)" -FilePath "cargo" `
        -Arguments @("clippy", "--locked", "--all-targets", "--", "-D", "warnings") -LogName "clippy.log"
}

Invoke-Step -Name "Tests (--locked --all-targets)" -FilePath "cargo" `
    -Arguments @("test", "--locked", "--all-targets") -LogName "test.log"

$exePath = Join-Path $RustRoot "target\release\veditor.exe"
if (-not $SkipRelease) {
    Invoke-Step -Name "Release build (--locked)" -FilePath "cargo" `
        -Arguments @("build", "--release", "--locked") -LogName "release-build.log"

    if (-not (Test-Path $exePath)) {
        throw "Expected release binary not found: $exePath"
    }
    $exeItem = Get-Item $exePath
    $exeHash = (Get-FileHash -Path $exePath -Algorithm SHA256).Hash
    Write-Host "`nBuilt binary: $($exeItem.FullName) ($($exeItem.Length) bytes, SHA256=$exeHash)" -ForegroundColor Green
}

# 3. Optional interactive smoke launch with reference PDFs
if ($LaunchSmoke) {
    if (-not (Test-Path $exePath)) {
        throw "Cannot launch smoke test; binary missing at $exePath (re-run without -SkipRelease)."
    }
    $samples = @(
        (Join-Path $RustRoot "reference\ink.pdf"),
        (Join-Path $RustRoot "reference\navigation.pdf"),
        (Join-Path $RustRoot "reference\mixed-text.pdf")
    ) | Where-Object { Test-Path $_ }

    Write-Host "`nLaunching Veditor with sample fixtures for manual checklist verification..." -ForegroundColor Cyan
    Write-Host "  (Open reference\locked.pdf via Ctrl+O or drag-and-drop; password: test123)" -ForegroundColor DarkGray
    Start-Process -FilePath $exePath -ArgumentList $samples -WorkingDirectory $RustRoot
}

Write-Host "`nAll requested Windows verification steps completed." -ForegroundColor Green
