#Requires -Version 5.1
#
# sshmcp installer (Windows)
#
#   irm https://raw.githubusercontent.com/unkistudio/sshmcp/main/install.ps1 | iex
#
# Environment overrides:
#   SSHMCP_REPO   owner/repo            (default: unkistudio/sshmcp)
#   SSHMCP_REF    branch, tag or commit (default: main)
#   SSHMCP_HOME   install directory     (default: %LOCALAPPDATA%\sshmcp)
#   SSHMCP_BIN    launcher directory    (default: %USERPROFILE%\.local\bin)
#
# The installer never edits your profile or your agent config. It prints the
# snippet to paste instead.

$ErrorActionPreference = 'Stop'

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo      = if ($env:SSHMCP_REPO) { $env:SSHMCP_REPO } else { 'unkistudio/sshmcp' }
$Ref       = if ($env:SSHMCP_REF)  { $env:SSHMCP_REF }  else { 'main' }
$DataDir   = if ($env:SSHMCP_HOME) { $env:SSHMCP_HOME } else { Join-Path $env:LOCALAPPDATA 'sshmcp' }
$BinDir    = if ($env:SSHMCP_BIN)  { $env:SSHMCP_BIN }  else { Join-Path $HOME '.local\bin' }
$ConfigDir = Join-Path $HOME '.config\sshmcp'
$MinMajor  = 20

function Say($m)  { Write-Host $m }
function Warn($m) { Write-Warning $m }
function Die($m)  { Write-Host "error: $m" -ForegroundColor Red; exit 1 }

# --- prerequisites ---------------------------------------------------------

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Die "Node.js $MinMajor+ is required. Install it from https://nodejs.org"
}
$nodeVersion = (& node -p "process.versions.node" 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) { Die 'could not run node.' }

$major = [int](($nodeVersion -split '\.')[0])
if ($major -lt $MinMajor) {
  Die "Node.js $MinMajor+ required, found v$nodeVersion."
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Die 'npm was not found. It ships with Node.js; reinstall Node.js.'
}

# --- source: local checkout or download ------------------------------------

$localRoot = $null
if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'src\mcp.js'))) {
  $localRoot = $PSScriptRoot
}

if ($localRoot) {
  $src = $localRoot
  Say "Installing from local checkout: $src"
}
else {
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('sshmcp-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp 'src.zip'
    Say "Downloading $Repo@$Ref ..."
    Invoke-WebRequest -UseBasicParsing "https://codeload.github.com/$Repo/zip/$Ref" -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
  }
  catch {
    Die "download failed. Is $Repo public and does '$Ref' exist? $($_.Exception.Message)"
  }

  $src = Get-ChildItem -Path $tmp -Directory |
    Where-Object { Test-Path (Join-Path $_.FullName 'src\mcp.js') } |
    Select-Object -First 1 -ExpandProperty FullName
  if (-not $src) { Die 'the downloaded archive did not contain src\mcp.js.' }
}

# --- install ---------------------------------------------------------------

Say "Installing into $DataDir ..."
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
Get-ChildItem -Path $src -Force |
  Where-Object { $_.Name -ne 'node_modules' -and $_.Name -ne '.git' } |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $DataDir -Recurse -Force }

Say 'Installing dependencies (npm) ...'
Push-Location $DataDir
try {
  & npm install --omit=dev --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) { Die 'npm install failed.' }
}
finally {
  Pop-Location
}

# Launcher: a .cmd shim so `sshmcp` works from a normal shell.
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
$shim = Join-Path $BinDir 'sshmcp.cmd'
@"
@echo off
node "$DataDir\src\mcp.js" %*
"@ | Set-Content -LiteralPath $shim -Encoding ASCII

# --- config templates ------------------------------------------------------

New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null

$hostsDst = Join-Path $ConfigDir 'hosts.yaml'
if (Test-Path $hostsDst) {
  Say "Kept existing $hostsDst"
}
elseif (Test-Path (Join-Path $DataDir 'hosts.example.yaml')) {
  Copy-Item -LiteralPath (Join-Path $DataDir 'hosts.example.yaml') -Destination $hostsDst
  Say "Created $hostsDst"
}

$secretsDst = Join-Path $ConfigDir 'secrets.env'
if (Test-Path $secretsDst) {
  Say "Kept existing $secretsDst"
}
elseif (Test-Path (Join-Path $DataDir 'secrets.example.env')) {
  Copy-Item -LiteralPath (Join-Path $DataDir 'secrets.example.env') -Destination $secretsDst
  Say "Created $secretsDst"
}

# --- done ------------------------------------------------------------------

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$onPath = $userPath -and (($userPath -split ';') -contains $BinDir)
if (-not $onPath) {
  Warn "$BinDir is not on your PATH. Add it under System > Environment Variables if you want the 'sshmcp' command available everywhere."
}

$jsonPath = (Join-Path $DataDir 'src\mcp.js') -replace '\\', '/'

Write-Host @"

sshmcp is installed.

  launcher: $BinDir\sshmcp.cmd
  source  : $DataDir
  config  : $ConfigDir\hosts.yaml
  secrets : $ConfigDir\secrets.env

Next steps
  1. Add your hosts to $ConfigDir\hosts.yaml and their credentials to
     $ConfigDir\secrets.env.
  2. Point your agent at the server:

       OpenCode (opencode.jsonc) / Claude Code (.mcp.json)
         "command": ["node", "$jsonPath"]

     or run the launcher:  $BinDir\sshmcp.cmd

  3. To update later, run this installer again.

"@
