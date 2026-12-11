[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Command failed with exit code ${LASTEXITCODE}: $FilePath $($Arguments -join ' ')"
    }
}

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$JobTools = Join-Path $RepoDir '.t'
$ArtifactsDir = if ($env:BUILDLAB_ARTIFACTS) { $env:BUILDLAB_ARTIFACTS } else { Join-Path $RepoDir 'dist' }

function Remove-LongPathTree {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $empty = Join-Path ([IO.Path]::GetTempPath()) ('sc-empty-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $empty | Out-Null
    try {
        # robocopy handles >260-char paths cleanly where PowerShell 5.1 Remove-Item fails.
        & robocopy.exe $empty $Path /MIR /MT:16 /NFL /NDL /NJH /NJS /NC /NS /NP /R:1 /W:1 | Out-Null
        $global:LASTEXITCODE = 0
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
    } finally {
        Remove-Item -LiteralPath $empty -Recurse -Force -ErrorAction SilentlyContinue
    }
}

New-Item -ItemType Directory -Force -Path $JobTools, $ArtifactsDir | Out-Null

# Keep source and object directories under Mozilla's 62-char Windows path limit.
$SrcDir = Join-Path $RepoDir 's'
$ObjDir = Join-Path $RepoDir 'o'
$env:STRATACAT_SRC_DIR = ($SrcDir -replace '\\', '/')
$env:STRATACAT_OBJ_DIR = ($ObjDir -replace '\\', '/')

try {

$env:MOZBUILD_STATE_PATH = Join-Path $JobTools 'mb'
$env:GOROOT = Join-Path $JobTools 'go'
$env:GOPATH = Join-Path $JobTools 'gopath'
$env:GOCACHE = Join-Path $JobTools 'gocache'
$env:GOMODCACHE = Join-Path $JobTools 'gomodcache'
$env:XDG_CACHE_HOME = Join-Path $JobTools 'xdg-cache'
$env:UV_CACHE_DIR = Join-Path $JobTools 'uv-cache'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $JobTools 'uv-python'
$env:STRATACAT_DISABLE_TESTS = '1'
if (-not $env:RUSTUP_HOME) {
    $env:RUSTUP_HOME = Join-Path $env:USERPROFILE '.rustup'
}
$env:CARGO_HOME = Join-Path $JobTools 'cargo'

Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

Write-Host "=== [1/6] Staging job-scoped Windows x64 toolchain in $JobTools ==="

# 1a. Job-scoped Go 1.27.5
$GoZip = Join-Path $JobTools 'go1.27.5.windows-amd64.zip'
Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $GoZip, 'https://dl.google.com/go/go1.27.5.windows-amd64.zip')
[IO.Compression.ZipFile]::ExtractToDirectory($GoZip, $JobTools)
$GoExe = Join-Path $JobTools 'go\bin\go.exe'
if (-not (Test-Path -LiteralPath $GoExe -PathType Leaf)) {
    throw "Missing extracted Go executable at $GoExe"
}

# 1b. Portable MozillaBuild (extracted without running installer or touching registry)
$SevenZr = Join-Path $JobTools '7zr.exe'
$SevenZInstaller = Join-Path $JobTools '7z2301-x64.exe'
$SevenZDir = Join-Path $JobTools '7zip'
$MozillaBuildInstaller = Join-Path $JobTools 'MozillaBuildSetup-4.1.exe'
$MozillaBuildDir = Join-Path $JobTools 'mbld'

Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $SevenZr, 'https://www.7-zip.org/a/7zr.exe')
Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $SevenZInstaller, 'https://www.7-zip.org/a/7z2301-x64.exe')
Invoke-Checked $SevenZr @('x', '-y', "-o$SevenZDir", $SevenZInstaller)
$SevenZ = Join-Path $SevenZDir '7z.exe'
if (-not (Test-Path -LiteralPath $SevenZ -PathType Leaf)) {
    throw "Missing extracted 7z.exe at $SevenZ"
}

Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $MozillaBuildInstaller, 'https://ftp.mozilla.org/pub/mozilla/libraries/win32/MozillaBuildSetup-4.1.exe')
Invoke-Checked $SevenZ @('x', '-y', "-o$MozillaBuildDir", $MozillaBuildInstaller)

$VersionFile = Join-Path $MozillaBuildDir 'VERSION'
if (-not (Test-Path -LiteralPath $VersionFile -PathType Leaf)) {
    Set-Content -LiteralPath $VersionFile -Value '4.1' -Encoding ASCII
}
New-Item -ItemType Directory -Force -Path (Join-Path $MozillaBuildDir 'msys2\tmp') | Out-Null
$BashExe = Join-Path $MozillaBuildDir 'msys2\usr\bin\bash.exe'
$ShExe = Join-Path $MozillaBuildDir 'msys2\usr\bin\sh.exe'
if (-not (Test-Path -LiteralPath $BashExe -PathType Leaf)) {
    throw "Missing MozillaBuild bash.exe at $BashExe"
}

$env:MOZILLABUILD = $MozillaBuildDir
$env:CONFIG_SHELL = ($ShExe -replace '\\', '/')
$env:MSYSTEM = 'MINGW64'
$env:CHERE_INVOKING = '1'
$env:MSYS2_PATH_TYPE = 'inherit'

# 1c. Select Python 3.12 (MozillaBuild's bundled python3 if 3.12, else job-scoped uv Python 3.12)
$Py312 = $null
$MbPython = Join-Path $MozillaBuildDir 'python3\python.exe'
if (Test-Path -LiteralPath $MbPython -PathType Leaf) {
    $ver = ((& $MbPython -c 'import sys; print(sys.version_info[0], sys.version_info[1], sep=chr(46))') | Out-String).Trim()
    if ($LASTEXITCODE -eq 0 -and $ver -eq '3.12') {
        $Py312 = $MbPython
    }
}
if (-not $Py312) {
    $UvZip = Join-Path $JobTools 'uv-x86_64-pc-windows-msvc.zip'
    $UvDir = Join-Path $JobTools 'uv'
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $UvZip, 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip')
    [IO.Compression.ZipFile]::ExtractToDirectory($UvZip, $UvDir)
    $UvExe = (Get-ChildItem -LiteralPath $UvDir -Recurse -Filter 'uv.exe' | Select-Object -First 1).FullName
    if (-not $UvExe) {
        throw "Missing uv.exe after extracting $UvZip"
    }
    Invoke-Checked $UvExe @('python', 'install', '3.12')
    $Py312 = ((& $UvExe python find --managed-python 3.12) | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $Py312) {
        throw 'Failed to resolve uv managed Python 3.12'
    }
}
$env:STRATACAT_PYTHON = ($Py312 -replace '\\', '/')

# 1d. Stage job-scoped Node.js 22.21.1 and NASM 2.16.03
$NodeZip = Join-Path $JobTools 'node-v22.21.1-win-x64.zip'
Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $NodeZip, 'https://nodejs.org/dist/v22.21.1/node-v22.21.1-win-x64.zip')
[IO.Compression.ZipFile]::ExtractToDirectory($NodeZip, $JobTools)
$NodeDir = Join-Path $JobTools 'node-v22.21.1-win-x64'
$NodeExe = Join-Path $NodeDir 'node.exe'
if (-not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    throw "Missing extracted node.exe at $NodeExe"
}
$env:NODEJS = ($NodeExe -replace '\\', '/')

$NasmZip = Join-Path $JobTools 'nasm-2.16.03-win64.zip'
Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $NasmZip, 'https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/win64/nasm-2.16.03-win64.zip')
[IO.Compression.ZipFile]::ExtractToDirectory($NasmZip, $JobTools)
$NasmDir = Join-Path $JobTools 'nasm-2.16.03'
$NasmExe = Join-Path $NasmDir 'nasm.exe'
if (-not (Test-Path -LiteralPath $NasmExe -PathType Leaf)) {
    throw "Missing extracted nasm.exe at $NasmExe"
}
$env:NASM = ($NasmExe -replace '\\', '/')

# 1d-2. Stage job-scoped Windows App SDK DLLs (pinned in ESR 153 toolchains.yml) and windows-rs 0.62.2 crate
$WinAppZip = Join-Path $JobTools 'Microsoft.WindowsAppRuntime.Redist.2.2.zip'
Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $WinAppZip, 'https://aka.ms/windowsappsdk/2.2/2.2.0/Microsoft.WindowsAppRuntime.Redist.2.2.zip')
$winAppHash = (Get-FileHash -LiteralPath $WinAppZip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($winAppHash -ne 'ab078d5b1d730f093ed4e1a33d0e709d1dbca85fa4a10f546cc6824e3b48057f') {
    throw "SHA-256 mismatch for Microsoft.WindowsAppRuntime.Redist.2.2.zip: $winAppHash"
}
$WinAppMsixDir = Join-Path $JobTools 'winappsdk-msix'
$WinAppSdkDir = Join-Path $JobTools 'winappsdk'
New-Item -ItemType Directory -Force -Path $WinAppMsixDir, $WinAppSdkDir | Out-Null
Invoke-Checked $SevenZ @('e', '-y', "-o$WinAppMsixDir", $WinAppZip, 'MSIX/win10-x64/Microsoft.WindowsAppRuntime.2.msix')
$WinAppMsix = Join-Path $WinAppMsixDir 'Microsoft.WindowsAppRuntime.2.msix'
if (-not (Test-Path -LiteralPath $WinAppMsix -PathType Leaf)) {
    throw "Missing extracted Microsoft.WindowsAppRuntime.2.msix at $WinAppMsix"
}
$winAppDlls = @(
    'CoreMessagingXP.dll',
    'marshal.dll',
    'Microsoft.InputStateManager.dll',
    'Microsoft.Internal.FrameworkUdk.dll',
    'Microsoft.UI.Composition.OSSupport.dll',
    'Microsoft.UI.Input.dll',
    'Microsoft.UI.Windowing.Core.dll',
    'Microsoft.UI.Windowing.dll',
    'Microsoft.WindowsAppRuntime.dll',
    'Microsoft.WindowsAppRuntime.Insights.Resource.dll'
)
Invoke-Checked $SevenZ (@('e', '-y', "-o$WinAppSdkDir", $WinAppMsix) + $winAppDlls)
foreach ($dll in $winAppDlls) {
    if (-not (Test-Path -LiteralPath (Join-Path $WinAppSdkDir $dll) -PathType Leaf)) {
        throw "Missing Windows App SDK DLL: $dll"
    }
}
Remove-Item -LiteralPath $WinAppZip, $WinAppMsixDir -Recurse -Force
$env:MOZ_WINDOWS_APP_SDK_DIR = ($WinAppSdkDir -replace '\\', '/')

$WinRsCrate = Join-Path $JobTools 'windows-0.62.2.crate'
$WinRsBase = Join-Path $JobTools 'windows-rs'
New-Item -ItemType Directory -Force -Path $WinRsBase | Out-Null
Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $WinRsCrate, 'https://static.crates.io/crates/windows/windows-0.62.2.crate')
Invoke-Checked 'C:\Windows\System32\tar.exe' @('-xzf', $WinRsCrate, '-C', $WinRsBase)
$WinRsDir = Join-Path $WinRsBase 'windows-0.62.2'
if (-not (Test-Path -LiteralPath (Join-Path $WinRsDir 'Cargo.toml') -PathType Leaf)) {
    throw "Missing extracted windows-0.62.2 crate at $WinRsDir"
}
$env:MOZ_WINDOWS_RS_DIR = ($WinRsDir -replace '\\', '/')

# 1e. Detect host Visual Studio / LLVM / Windows SDK
$LlvmBin = $null
$vsRoots = @()
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
    $found = & $vswhere -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($LASTEXITCODE -eq 0 -and $found) { $vsRoots += $found }
}
if (Test-Path -LiteralPath 'C:\SHADOWFRAG-BuildTools2022' -PathType Container) {
    $vsRoots += 'C:\SHADOWFRAG-BuildTools2022'
}
foreach ($root in $vsRoots) {
    if (-not $env:VC_PATH) {
        $msvcRoot = Join-Path $root 'VC\Tools\MSVC'
        if (Test-Path -LiteralPath $msvcRoot -PathType Container) {
            $latestVc = Get-ChildItem -LiteralPath $msvcRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
            if ($latestVc) {
                $env:VC_PATH = $latestVc.FullName
            }
        }
    }
    if (-not $LlvmBin) {
        foreach ($sub in @('VC\Tools\Llvm\x64\bin', 'VC\Tools\Llvm\bin')) {
            $candidateLlvm = Join-Path $root $sub
            if ((Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang-cl.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $candidateLlvm 'lld-link.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $candidateLlvm 'libclang.dll') -PathType Leaf)) {
                $LlvmBin = $candidateLlvm
                break
            }
        }
    }
}
if (-not $LlvmBin) {
    $hostLlvmCandidates = @('C:\Program Files\LLVM\bin')
    $existingClangCl = Get-Command clang-cl -CommandType Application -ErrorAction SilentlyContinue
    if ($existingClangCl) {
        $hostLlvmCandidates = @((Split-Path -Parent $existingClangCl.Source)) + $hostLlvmCandidates
    }
    foreach ($candidateLlvm in $hostLlvmCandidates) {
        if ($candidateLlvm -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang-cl.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'clang.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'lld-link.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $candidateLlvm 'libclang.dll') -PathType Leaf)) {
            $LlvmBin = $candidateLlvm
            break
        }
    }
}
if (-not $LlvmBin) {
    Write-Host 'Staging job-scoped LLVM 19.1.7 (clang-cl, clang, lld-link, libclang.dll)...'
    $LlvmInstaller = Join-Path $JobTools 'LLVM-19.1.7-win64.exe'
    $LlvmDir = Join-Path $JobTools 'llvm'
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $LlvmInstaller, 'https://github.com/llvm/llvm-project/releases/download/llvmorg-19.1.7/LLVM-19.1.7-win64.exe')
    Invoke-Checked $SevenZ @('x', '-y', "-o$LlvmDir", $LlvmInstaller)
    $LlvmBin = Join-Path $LlvmDir 'bin'
    if (-not (Test-Path -LiteralPath (Join-Path $LlvmBin 'clang-cl.exe') -PathType Leaf)) {
        throw "Missing extracted clang-cl.exe at $LlvmBin"
    }
}
if (-not $env:WINDOWSSDKDIR) {
    $sdk10 = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10'
    if (Test-Path -LiteralPath (Join-Path $sdk10 'Include') -PathType Container) {
        $env:WINDOWSSDKDIR = $sdk10
    }
}

# Detect MSVCRT redistributable DLLs if present so the portable ZIP is self-contained.
if (-not $env:WIN32_REDIST_DIR) {
    foreach ($root in $vsRoots) {
        $redistRoot = Join-Path $root 'VC\Redist\MSVC'
        if (Test-Path -LiteralPath $redistRoot -PathType Container) {
            $crtDir = Get-ChildItem -LiteralPath $redistRoot -Directory | Sort-Object Name -Descending | ForEach-Object {
                $x64 = Join-Path $_.FullName 'x64'
                if (Test-Path -LiteralPath $x64 -PathType Container) {
                    Get-ChildItem -LiteralPath $x64 -Directory -Filter 'Microsoft.VC*.CRT' | Select-Object -First 1
                }
            } | Select-Object -First 1
            if ($crtDir) {
                $env:WIN32_REDIST_DIR = $crtDir.FullName
                break
            }
        }
    }
}

# If host MSVC omits ATL headers/libs, build a job-scoped VC_PATH overlay inside .t\vc
# combining the host MSVC toolchain with the official Microsoft ATL VSIX packages (1.5 MB).
$StagedVcBin = $null
if ($env:VC_PATH -and -not (Test-Path -LiteralPath (Join-Path $env:VC_PATH 'atlmfc\include\atlbase.h') -PathType Leaf)) {
    Write-Host 'Staging job-scoped MSVC + ATL/MFC overlay in .t\vc (zero host mutation)...'
    $vcVerName = Split-Path -Leaf $env:VC_PATH
    $JobVc = Join-Path (Join-Path $JobTools 'vc') $vcVerName
    foreach ($sub in @('bin\Hostx64\x64', 'include', 'lib\x64')) {
        $srcSub = Join-Path $env:VC_PATH $sub
        $dstSub = Join-Path $JobVc $sub
        New-Item -ItemType Directory -Force -Path $dstSub | Out-Null
        & robocopy.exe $srcSub $dstSub /E /MT:16 /NFL /NDL /NJH /NJS /NC /NS /NP /R:1 /W:1 | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "robocopy failed copying $srcSub (exit $LASTEXITCODE)"
        }
        $global:LASTEXITCODE = 0
    }
    $AtlStage = Join-Path $JobTools 'atl-stage'
    New-Item -ItemType Directory -Force -Path $AtlStage | Out-Null
    $atlUrls = @(
        'https://download.visualstudio.microsoft.com/download/pr/eef0996f-4334-4b1a-a344-4d13e27ac052/64e638a9e62e056a14b16cf66c2d7710291a6d408953065e2a8caf45ab995e42/Microsoft.VC.14.50.18.0.ATL.Headers.base.vsix',
        'https://download.visualstudio.microsoft.com/download/pr/eef0996f-4334-4b1a-a344-4d13e27ac052/6625a6d9749797d140f64460dc9a846dc702d133e790b2eb636485f0fa8021db/Microsoft.VC.14.50.18.0.ATL.X64.base.vsix'
    )
    for ($i = 0; $i -lt $atlUrls.Count; $i++) {
        $vsix = Join-Path $AtlStage "atl-$i.zip"
        $out = Join-Path $AtlStage "u-$i"
        Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $vsix, $atlUrls[$i])
        [IO.Compression.ZipFile]::ExtractToDirectory($vsix, $out)
        $atlmfc = Get-ChildItem -LiteralPath $out -Recurse -Directory -Filter 'atlmfc' | Select-Object -First 1
        if (-not $atlmfc) {
            throw "Missing atlmfc directory in ATL package $i"
        }
        $dstAtl = Join-Path $JobVc 'atlmfc'
        New-Item -ItemType Directory -Force -Path $dstAtl | Out-Null
        & robocopy.exe $atlmfc.FullName $dstAtl /E /MT:16 /NFL /NDL /NJH /NJS /NC /NS /NP /R:1 /W:1 | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "robocopy failed copying atlmfc from package $i (exit $LASTEXITCODE)"
        }
        $global:LASTEXITCODE = 0
    }
    if (-not (Test-Path -LiteralPath (Join-Path $JobVc 'atlmfc\include\atlbase.h') -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path $JobVc 'atlmfc\lib\x64\atls.lib') -PathType Leaf)) {
        throw "Incomplete staged ATL overlay in $JobVc"
    }
    $env:VC_PATH = $JobVc
    $StagedVcBin = Join-Path $JobVc 'bin\Hostx64\x64'
}

$extraPaths = @(
    (Join-Path $JobTools 'go\bin'),
    (Join-Path $JobTools 'cargo\bin'),
    $NodeDir,
    $NasmDir
)
if ($LlvmBin) {
    $extraPaths += $LlvmBin
}
$userCargo = Join-Path $env:USERPROFILE '.cargo\bin'
if (Test-Path -LiteralPath $userCargo -PathType Container) {
    $extraPaths += $userCargo
}
# Keep msys2/usr/bin off PATH during cargo install so GNU link.exe never shadows MSVC link.exe.
$env:PATH = (($extraPaths -join ';') + ';' + $env:PATH)

# 1f. Install job-scoped cbindgen into $CARGO_HOME (zero writes to host user profile)
$CargoTmp = Join-Path $JobTools 'tmp'
New-Item -ItemType Directory -Force -Path $CargoTmp | Out-Null
$prevTemp = $env:TEMP
$prevTmp = $env:TMP
$env:TEMP = $CargoTmp
$env:TMP = $CargoTmp
try {
    Invoke-Checked 'cargo' @('install', '--locked', 'cbindgen')
} finally {
    $env:TEMP = $prevTemp
    $env:TMP = $prevTmp
}

# Prepend staged VC bin ahead of host VC on PATH (so configure finds staged cl.exe + ATL),
# and append MozillaBuild bins at the end of PATH so Windows/MSVC tools retain precedence.
if ($StagedVcBin) {
    $env:PATH = ($StagedVcBin + ';' + $env:PATH)
}
$env:PATH = ($env:PATH + ';' + (Join-Path $MozillaBuildDir 'bin') + ';' + (Join-Path $MozillaBuildDir 'mozmake') + ';' + (Join-Path $MozillaBuildDir 'msys2\mingw64\bin') + ';' + (Join-Path $MozillaBuildDir 'msys2\usr\bin'))
$MakeExe = $null
foreach ($makeName in @('mozmake.exe', 'mingw32-make.exe', 'gmake.exe', 'make.exe')) {
    $hit = Get-ChildItem -LiteralPath $MozillaBuildDir -Recurse -Filter $makeName -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) {
        $MakeExe = $hit.FullName
        break
    }
}
if (-not $MakeExe) {
    # MozillaBuild 4.1+ moved mozmake to Mozilla's win64-mozmake toolchain artifact.
    $MozmakeTar = Join-Path $JobTools 'mozmake.tar.zst'
    $MozmakeUrl = 'https://firefox-ci-tc.services.mozilla.com/api/queue/v1/task/AcVUT9lDSlefbRMf3XjOtA/artifacts/public/build/mozmake.tar.zst'
    $MozmakeExpectedSha = '08f48833c1cc481391f438433d477a38c72f53e9c654982aed4f343c639a85a0'
    Invoke-Checked 'curl.exe' @('-fsSL', '--retry', '3', '-o', $MozmakeTar, $MozmakeUrl)
    $actualSha = (Get-FileHash -LiteralPath $MozmakeTar -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha -ne $MozmakeExpectedSha) {
        throw "mozmake.tar.zst SHA-256 mismatch: got $actualSha, expected $MozmakeExpectedSha"
    }
    $tarOk = $false
    try {
        & "$env:SystemRoot\System32\tar.exe" -xf $MozmakeTar -C $JobTools
        if ($LASTEXITCODE -eq 0) { $tarOk = $true }
    } catch { }
    if (-not $tarOk) {
        $tarPosix = ($MozmakeTar -replace '\\', '/')
        $destPosix = ($JobTools -replace '\\', '/')
        Invoke-Checked $BashExe @('-c', "tar --zstd -xf '$tarPosix' -C '$destPosix'")
    }
    $cand = Join-Path $JobTools 'mozmake\mozmake.exe'
    if (Test-Path -LiteralPath $cand -PathType Leaf) {
        $MakeExe = $cand
    }
}
if (-not $MakeExe) {
    $cmd = Get-Command mozmake, mingw32-make, gmake, make -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) {
        $MakeExe = $cmd.Source
    }
}
if (-not $MakeExe) {
    throw "Could not locate mozmake.exe / gmake.exe under $MozillaBuildDir, Taskcluster win64-mozmake, or host PATH"
}
$env:PATH = ((Split-Path -Parent $MakeExe) + ';' + $env:PATH)
$env:GMAKE = ($MakeExe -replace '\\', '/')
$env:MAKE = $env:GMAKE
$CbindgenExe = Join-Path $JobTools 'cargo\bin\cbindgen.exe'
if (-not (Test-Path -LiteralPath $CbindgenExe -PathType Leaf)) {
    throw "Missing cbindgen.exe at $CbindgenExe"
}
$env:CBINDGEN = ($CbindgenExe -replace '\\', '/')

Write-Host "Host:     $([System.Environment]::OSVersion.VersionString)"
Write-Host "Python:   $(& $Py312 --version)"
Write-Host "Go:       $(& $GoExe version)"
Write-Host "Rust:     $(rustc --version)"
Write-Host "Cargo:    $(cargo --version)"
Write-Host "Node:     $(& $NodeExe --version)"
Write-Host "NASM:     $(& $NasmExe -v)"
Write-Host "GMAKE:    $env:GMAKE"
Write-Host "cbindgen: $(& $CbindgenExe --version)"
Write-Host "clang-cl: $((& clang-cl --version | Select-Object -First 1))"
Write-Host "VC_PATH=$env:VC_PATH"
Write-Host "WINDOWSSDKDIR=$env:WINDOWSSDKDIR"

Write-Host "=== [2/6] Running native Windows x64 Go test suites ==="
Invoke-Checked $GoExe @('test', '-C', (Join-Path $RepoDir 'tools\vpn-bridge'), '-count=1', './...')
Invoke-Checked $GoExe @('test', '-C', (Join-Path $RepoDir 'tools\agent-mcp'), '-count=1', './...')

Write-Host "=== [3/6] Fetching Firefox ESR 153 + XPIs, applying patches, building & stage-package ==="
$RepoPosix = ($RepoDir -replace '\\', '/')
$RunBuildSh = Join-Path $JobTools 'run-build.sh'
$BuildLines = @(
    '#!/usr/bin/env bash'
    'set -euo pipefail'
    "cd '$RepoPosix'"
    './scripts/fetch-upstream.sh'
    './scripts/apply-patches.sh'
    'STRATACAT_DISABLE_TESTS=1 ./scripts/build.sh'
    '('
    '  source ./scripts/common.sh'
    '  enter_source'
    '  STRATACAT_DISABLE_TESTS=1 run_mach build -C browser/installer stage-package'
    ')'
)
[IO.File]::WriteAllText($RunBuildSh, (($BuildLines -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
Invoke-Checked $BashExe @(($RunBuildSh -replace '\\', '/'))

Write-Host "=== [4/6] Packaging Windows x64 ZIP via scripts/package-windows.ps1 ==="
$ZipPath = & (Join-Path $RepoDir 'scripts\package-windows.ps1') | Select-Object -Last 1
if (-not (Test-Path -LiteralPath $ZipPath -PathType Leaf)) {
    throw "Expected packaged ZIP at $ZipPath"
}

Write-Host "=== [5/6] Extracting ZIP and running native Windows x64 runtime verification ==="
$VerifyRoot = Join-Path $JobTools 'verify-app'
if (Test-Path -LiteralPath $VerifyRoot) {
    Remove-Item -LiteralPath $VerifyRoot -Recurse -Force
}
[IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $VerifyRoot)
$VerifyAppDir = Join-Path $VerifyRoot 'stratacat'
$ReportPath = Join-Path $ArtifactsDir 'windows-x64-runtime-report.json'
Invoke-Checked $Py312 @((Join-Path $RepoDir 'scripts\verify-native-runtime.py'), $VerifyAppDir, $ReportPath)

# Confirm zero lingering browser or VPN bridge helper processes remain from the test bundle
$escapedPrefix = [regex]::Escape($VerifyAppDir)
$stray = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and ($_.ExecutablePath -match "^$escapedPrefix")
}
if ($stray) {
    $names = ($stray | ForEach-Object { "$($_.Name)($($_.ProcessId))" }) -join ', '
    throw "Orphan Stratacat processes remained after clean shutdown: $names"
}

Write-Host "=== [6/6] Exporting verified Windows x64 artifacts to $ArtifactsDir ==="
# samefile also recognizes junctions, symlinks and case differences on Windows.
$sameDir = & $Py312 -c 'import os, sys; print(int(os.path.samefile(*sys.argv[1:])))' (Split-Path $ZipPath) $ArtifactsDir
if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the artifact directories.' }
if ($sameDir -ne '1') {
    Copy-Item -LiteralPath $ZipPath -Destination $ArtifactsDir -Force
    Copy-Item -LiteralPath (Join-Path $RepoDir 'dist\SHA256SUMS') -Destination $ArtifactsDir -Force
}
Get-ChildItem -LiteralPath $ArtifactsDir | Format-Table Name, Length
} finally {
    # Clean deep build trees (including >260-char paths) so BuildLab host cleanup always succeeds.
    foreach ($dir in @($ObjDir, $SrcDir, (Join-Path $RepoDir 'build'), $JobTools)) {
        Remove-LongPathTree $dir
    }
}
