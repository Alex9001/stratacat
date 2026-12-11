[CmdletBinding()]
param(
    [string]$ObjDir = $env:STRATACAT_OBJ_DIR,
    [string]$HelpersDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
if (-not $ObjDir) {
    $pointer = Join-Path $repo 'build/latest-obj-dir'
    if (Test-Path -LiteralPath $pointer -PathType Leaf) {
        $ObjDir = (Get-Content -LiteralPath $pointer -Raw).Trim()
    }
}
if (-not $ObjDir) {
    throw 'Pass -ObjDir or set STRATACAT_OBJ_DIR to a built Windows Stratacat objdir.'
}
$browser = Join-Path $ObjDir 'dist/stratacat'
if (-not (Test-Path -LiteralPath (Join-Path $browser 'stratacat.exe') -PathType Leaf)) {
    $browser = Join-Path $ObjDir 'dist/bin'
}
if (-not (Test-Path -LiteralPath (Join-Path $browser 'stratacat.exe') -PathType Leaf)) {
    throw "Missing stratacat.exe in $ObjDir/dist/stratacat and $ObjDir/dist/bin. Build Stratacat first."
}

$lockValues = @{}
foreach ($line in Get-Content -LiteralPath (Join-Path $repo 'upstream.lock')) {
    $match = [regex]::Match($line, '^([A-Z][A-Z0-9_]*)=(?:"([^"]*)"|([^#\s]+))\s*$')
    if ($match.Success) {
        $value = if ($match.Groups[2].Success) { $match.Groups[2].Value } else { $match.Groups[3].Value }
        $lockValues[$match.Groups[1].Value] = $value
    }
}

function Install-Xpi([string]$Prefix, [string]$Extensions) {
    $name = $lockValues["${Prefix}_XPI"]
    $url = $lockValues["${Prefix}_URL"]
    $hash = $lockValues["${Prefix}_SHA256"]
    if ($name -notmatch '^[\w@.{}-]+\.xpi$' -or $url -notmatch '^https://' -or $hash -notmatch '^[0-9a-f]{64}$') {
        throw "Invalid $Prefix XPI metadata in upstream.lock."
    }
    $cached = Join-Path $repo "build/downloads/$name"
    $output = Join-Path $Extensions $name
    if (Test-Path -LiteralPath $cached -PathType Leaf) {
        Copy-Item -LiteralPath $cached -Destination $output -Force
    } else {
        if ($PSVersionTable.PSEdition -eq 'Desktop') {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        }
        Invoke-WebRequest -Uri $url -UseBasicParsing -OutFile $output
    }
    if ((Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash -ne $hash) {
        throw "SHA-256 mismatch for $name. Check build/downloads and upstream.lock."
    }
}

function Install-Helper([string]$Name, [string]$Module, [string]$CommandName, [string]$AppDir) {
    $output = Join-Path $AppDir $Name
    if ($HelpersDir) {
        Copy-Item -LiteralPath (Join-Path $HelpersDir $Name) -Destination $output -Force
        return
    }
    $source = Join-Path $repo "tools/$Module"
    if (-not (Test-Path -LiteralPath (Join-Path $source 'go.mod') -PathType Leaf)) {
        throw "Missing tools/$Module/go.mod. Restore the helper source or pass -HelpersDir."
    }
    $go = Get-Command go -CommandType Application -ErrorAction SilentlyContinue
    if (-not $go) {
        throw 'Install Go or pass -HelpersDir with prebuilt Windows x86_64 helpers.'
    }
    $previousGOOS = $env:GOOS
    $previousGOARCH = $env:GOARCH
    $previousGOAMD64 = $env:GOAMD64
    $previousCGO = $env:CGO_ENABLED
    try {
        $env:GOOS = 'windows'
        $env:GOARCH = 'amd64'
        $env:GOAMD64 = 'v1'
        $env:CGO_ENABLED = '0'
        & $go.Source build -C $source -trimpath -buildvcs=false '-ldflags=-s -w' -o $output "./cmd/$CommandName"
        if ($LASTEXITCODE -ne 0) {
            throw "Go build failed for $Name (exit $LASTEXITCODE)."
        }
    } finally {
        $env:GOOS = $previousGOOS
        $env:GOARCH = $previousGOARCH
        $env:GOAMD64 = $previousGOAMD64
        $env:CGO_ENABLED = $previousCGO
    }
}

function Publish-File([string]$Source, [string]$Destination) {
    if ([IO.File]::Exists($Destination)) {
        [IO.File]::Replace($Source, $Destination, [System.Management.Automation.Language.NullString]::Value)
    } else {
        [IO.File]::Move($Source, $Destination)
    }
}

$dist = Join-Path $repo 'dist'
$null = New-Item -ItemType Directory -Force -Path $dist
$stage = Join-Path $dist ('.package-windows.' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $stage
$lock = Join-Path $dist '.package.lock'
$locked = $false
try {
    $app = Join-Path $stage 'stratacat'
    $null = New-Item -ItemType Directory -Path $app
    Get-ChildItem -LiteralPath $browser -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $app -Recurse -Force
    }
    Install-Helper 'stratacat-vpn-bridge.exe' 'vpn-bridge' 'brandbrowser-vpn-bridge' $app
    Install-Helper 'stratacat-agent.exe' 'agent-mcp' 'brandbrowser-agent' $app

    $distribution = Join-Path $app 'distribution'
    $extensions = Join-Path $distribution 'extensions'
    $null = New-Item -ItemType Directory -Force -Path $extensions
    Copy-Item -LiteralPath (Join-Path $repo 'config/policies.json') -Destination $distribution -Force
    foreach ($notice in @('LICENSE', 'THIRD_PARTY_NOTICES.md')) {
        Copy-Item -LiteralPath (Join-Path $repo $notice) -Destination $app -Force
    }
    Install-Xpi 'UBLOCK_ORIGIN' $extensions
    Install-Xpi 'LOCALCDN' $extensions

    $versionMatch = [regex]::Match((Get-Content -Raw -LiteralPath (Join-Path $repo 'scripts/common.sh')), '(?m)^stratacat_version=([0-9.]+)\r?$')
    if (-not $versionMatch.Success) { throw 'Missing Stratacat release version in scripts/common.sh.' }
    $artifact = "stratacat-$($versionMatch.Groups[1].Value)-windows-x86_64.zip"
    $archive = Join-Path $stage $artifact
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($app, $archive, [IO.Compression.CompressionLevel]::Optimal, $true)
    $digest = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()

    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        try {
            $null = New-Item -ItemType Directory -Path $lock
            $locked = $true
            break
        } catch [System.IO.IOException] {
            Start-Sleep -Seconds 1
        }
    }
    if (-not $locked) {
        throw "Could not lock $dist. Check for an active packager before removing $lock."
    }
    $sums = Join-Path $dist 'SHA256SUMS'
    $stagedSums = Join-Path $stage 'SHA256SUMS'
    $entries = @(
        if (Test-Path -LiteralPath $sums -PathType Leaf) {
            Get-Content -LiteralPath $sums | Where-Object { $_ -notmatch "\s+\*?$([regex]::Escape($artifact))$" }
        }
        "$digest  $artifact"
    )
    [IO.File]::WriteAllText($stagedSums, (($entries -join "`n") + "`n"), [Text.Encoding]::ASCII)
    $destination = Join-Path $dist $artifact
    Publish-File $stagedSums $sums
    Publish-File $archive $destination
    Write-Output $destination
} finally {
    if ($locked) {
        Remove-Item -LiteralPath $lock
    }
    Remove-Item -LiteralPath $stage -Recurse -Force
}
