# dcd installer for Windows.
#
# Usage:
#   irm https://get.devicecloud.dev/install.ps1 | iex
#
# Env vars:
#   DCD_VERSION       Pin a specific version, e.g. for rollback (default: latest stable)
#   DCD_BETA          Set to any value to install the latest beta/prerelease (opt-in)
#   DCD_INSTALL_DIR   Override install location (default: $env:USERPROFILE\.dcd\bin)
#   DCD_DOWNLOAD_BASE Override the download host (default: https://get.devicecloud.dev)
#   DCD_REQUIRE_SIGNATURE
#                     Set to any value to refuse to install when the release
#                     signature can't be checked (a release from before releases
#                     were signed, pinned with DCD_VERSION, or a .NET without
#                     ECDSA support)
#
# Every release since $FirstSigned (below) carries SHA256SUMS.sig, a signature
# over its SHA256SUMS. The installer checks it with the P-256 keys below before
# trusting any checksum in SHA256SUMS. A signature that doesn't verify always
# stops the install.

$ErrorActionPreference = 'Stop'

# The first release published with SHA256SUMS.sig. A release at or above it with
# no signature is refused. An older one installs with a warning, but only when
# DCD_VERSION pins it: the latest release on a channel always needs a signature.
# A prerelease of this version counts as older.
$FirstSigned = '5.17.0'

# >>> release keys >>>
# P-256 public keys that sign releases, as the curve point's X and Y: the same
# keys as release-keys/*.pem in the dcd-cli repo (test/unit/release-signature.test.ts
# checks they match). A beta key may only sign a prerelease.
$ReleaseKeys = @{
    'stable-p256-a' = @{ Scope = 'stable'; X = '7Iv4hlBLgONlWN0yT2EdgndGG/+ULTc9+6vTMugGeIE='; Y = 'cQjM3eA2tOfVbtOiOOzZa7hXimlgIY/Uf+us1Y7PdQY=' }
    'stable-p256-b' = @{ Scope = 'stable'; X = 'V89JSdgJbq1LWLOpOA3p1whizFjdRPaTiHKLd1im7oU='; Y = 'vAly0mEZXuOjIuiKUo1Xl635UHlyabMFlBVetPtu+ZU=' }
    'beta-p256-a' = @{ Scope = 'beta'; X = '8O2oBUy5wLgDZCJvdH74Han/HE4N5tWijNfL4kIoM3I='; Y = 'hH6cxm3FaPotP7XRRfTn+zXUswSkTnX9awYAM/LAfFE=' }
}
# <<< release keys <<<

# Whether $Version is at or above $Minimum (X.Y.Z). A prerelease of $Minimum
# counts as below it. A part too long for [version] counts as at or above, so
# that version needs a signature.
function Test-VersionAtLeast([string]$Version, [string]$Minimum) {
    $core = ($Version -split '-', 2)[0]
    if ($core -eq $Minimum -and $core -ne $Version) { return $false }
    if ($core -match '[0-9]{10}') { return $true }
    return ([version]$core) -ge ([version]$Minimum)
}

# The signature could not be checked: refuse if DCD_REQUIRE_SIGNATURE is set,
# otherwise warn and carry on with the SHA-256 check alone.
function Skip-SignatureCheck([string]$Reason) {
    if ($env:DCD_REQUIRE_SIGNATURE) {
        throw "Could not check the release signature: $Reason. Not installing, because DCD_REQUIRE_SIGNATURE is set."
    }
    Write-Warning "Release signature not checked: $Reason. The SHA-256 checksum is still checked."
}

# An ECDSA signature arrives DER-encoded (SEQUENCE of two INTEGERs); .NET wants
# r and s as two 32-byte big-endian halves.
function ConvertFrom-DerSignature([byte[]]$Der) {
    $bad = 'SHA256SUMS.sig has an invalid signature.'
    if ($Der.Length -lt 8 -or $Der.Length -gt 72 -or $Der[0] -ne 0x30 -or $Der[1] -ne ($Der.Length - 2)) { throw $bad }
    $out = New-Object byte[] 64
    $pos = 2
    foreach ($half in 0, 1) {
        if ($pos + 2 -gt $Der.Length -or $Der[$pos] -ne 0x02) { throw $bad }
        $len = [int]$Der[$pos + 1]
        $start = $pos + 2
        if ($len -lt 1 -or $start + $len -gt $Der.Length) { throw $bad }
        $skip = 0
        while ($skip -lt $len - 1 -and $Der[$start + $skip] -eq 0) { $skip++ }
        $size = $len - $skip
        if ($size -gt 32) { throw $bad }
        [Array]::Copy($Der, $start + $skip, $out, $half * 32 + 32 - $size, $size)
        $pos = $start + $len
    }
    if ($pos -ne $Der.Length) { throw $bad }
    return ,$out
}

# Builds a verifier for one key, or returns $null when this .NET can't (CNG
# ECDSA needs .NET Framework 4.6 or later, which Windows 10 has).
function New-ReleaseVerifier([hashtable]$Key) {
    try {
        $blob = New-Object byte[] 72
        [BitConverter]::GetBytes([uint32]0x31534345).CopyTo($blob, 0)  # BCRYPT_ECDSA_PUBLIC_P256_MAGIC
        [BitConverter]::GetBytes([uint32]32).CopyTo($blob, 4)
        [Convert]::FromBase64String($Key.X).CopyTo($blob, 8)
        [Convert]::FromBase64String($Key.Y).CopyTo($blob, 40)
        $cngKey = [System.Security.Cryptography.CngKey]::Import(
            $blob, [System.Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)
        return New-Object System.Security.Cryptography.ECDsaCng($cngKey)
    } catch {
        return $null
    }
}

# Checks SHA256SUMS.sig against SHA256SUMS for $Version. Throws when the
# signature is present but wrong. Lines for other algorithms (the CLI also
# checks an ML-DSA-65 signature) and for keys this script doesn't know are
# skipped. $Channel is 'pinned' when DCD_VERSION chose the version.
function Assert-ReleaseSignature([string]$Version, [string]$SumsPath, [string]$SigPath, [int]$SigStatus, [string]$Channel) {
    if ($SigStatus -eq 404) {
        # Only a version the user pinned may come from before signing. The
        # manifest that names the latest version comes from the same host as the
        # release files, so it must not be able to choose an unsigned one.
        if ($Channel -ne 'pinned' -or (Test-VersionAtLeast $Version $FirstSigned)) {
            throw "Release $Version has no SHA256SUMS.sig. It may still be publishing, so try again in a few minutes. If this persists, don't install it: report it to DeviceCloud support."
        }
        Skip-SignatureCheck "release $Version is older than signed releases ($FirstSigned)"
        return
    }

    $sigBytes = [IO.File]::ReadAllBytes($SigPath)
    if ($sigBytes.Length -gt 65536) { throw "SHA256SUMS.sig for $Version is too large." }
    $rows = [Text.Encoding]::UTF8.GetString($sigBytes) -split "`n"
    if ($rows.Length -gt 1 -and $rows[-1] -eq '') { $rows = $rows[0..($rows.Length - 2)] }
    if ($rows[0] -cne 'dcd-cli-release-signature/v1') { throw "SHA256SUMS.sig for $Version is not a release signature file." }
    if ($rows.Length -gt 17) { throw "SHA256SUMS.sig for $Version has too many lines." }

    $sumsSha = (Get-FileHash -Path $SumsPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $message = [Text.Encoding]::ASCII.GetBytes("dcd-cli-release/v1`nversion=$Version`nsha256sums=$sumsSha`n")
    $verified = @()
    foreach ($row in ($rows | Select-Object -Skip 1)) {
        if ($row -cnotmatch '^[a-z0-9-]{1,32} [a-z0-9-]{1,64} [A-Za-z0-9+/]+={0,2}\z') {
            throw "SHA256SUMS.sig for $Version has a malformed line."
        }
        $alg, $keyId, $b64 = $row -split ' '
        if ($alg -cne 'ecdsa-p256-sha256' -or -not $ReleaseKeys.ContainsKey($keyId)) { continue }
        $key = $ReleaseKeys[$keyId]
        if ($key.Scope -eq 'beta' -and $Version -notmatch '-') {
            throw "SHA256SUMS.sig for $Version is signed with beta key $keyId, which can't sign a stable release."
        }
        try { $der = [Convert]::FromBase64String($b64) } catch { throw "SHA256SUMS.sig for $Version has an invalid signature." }
        $signature = ConvertFrom-DerSignature $der
        $verifier = New-ReleaseVerifier $key
        if (-not $verifier) {
            Skip-SignatureCheck 'this PowerShell cannot check ECDSA signatures'
            return
        }
        if (-not $verifier.VerifyData($message, $signature, [System.Security.Cryptography.HashAlgorithmName]::SHA256)) {
            throw "The signature from $keyId does not match release $Version. Don't install it: the release files may have been altered. Report it to DeviceCloud support."
        }
        $verified += $keyId
    }
    if ($verified.Count -eq 0) {
        throw "SHA256SUMS.sig for $Version has no signature from a key this installer trusts. Download the latest installer and try again."
    }
    Write-Host "  Release signature verified ($($verified -join ', '))"
}

# Windows PowerShell 5.x defaults to TLS 1.0/1.1, which modern hosts reject.
# PowerShell 6+ negotiates TLS correctly on its own, so only patch 5.x.
if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

$DownloadBase = if ($env:DCD_DOWNLOAD_BASE) { $env:DCD_DOWNLOAD_BASE } else { 'https://get.devicecloud.dev' }
$InstallDir   = if ($env:DCD_INSTALL_DIR)   { $env:DCD_INSTALL_DIR }   else { Join-Path $env:USERPROFILE '.dcd\bin' }

if ([Environment]::Is64BitOperatingSystem -ne $true) {
    throw 'Only 64-bit Windows is supported.'
}
$asset = 'dcd-windows-x64.exe'

# --- resolve version ---
# Precedence: explicit DCD_VERSION pin > DCD_BETA opt-in > latest stable.
$channel = 'pinned'
if ($env:DCD_VERSION) {
    $version = $env:DCD_VERSION
} else {
    if ($env:DCD_BETA) {
        Write-Host 'Resolving latest beta version...'
        $manifestUrl = "$DownloadBase/latest.json?channel=beta"
        $channel = 'beta'
    } else {
        Write-Host 'Resolving latest version...'
        $manifestUrl = "$DownloadBase/latest.json"
        $channel = 'stable'
    }
    try {
        $manifest = Invoke-RestMethod -Uri $manifestUrl
    } catch {
        throw "Could not reach $manifestUrl"
    }
    # A null version means the channel has no release yet (HTTP 200), as opposed
    # to a transient failure (which throws above). Stable is the default and beta
    # is strictly opt-in, so refuse to silently fall back to a prerelease.
    $version = $manifest.version
    if (-not $version) {
        if ($channel -eq 'stable') {
            throw @"
No stable dcd release is available yet.
  Install the latest beta:  `$env:DCD_BETA=1; irm '$DownloadBase/install.ps1' | iex
  Or pin a version:         `$env:DCD_VERSION='5.0.0-beta.1'; irm '$DownloadBase/install.ps1' | iex
"@
        } else {
            throw "No beta release is available yet from $manifestUrl"
        }
    }
}

# Only a release version goes into the download URLs below. The signed message
# names it without the v, so drop one here.
if ($version -cnotmatch '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?\z') {
    throw "Invalid version '$version'. Use a release version such as 5.0.0 or 5.0.0-beta.1."
}
$version = $version -replace '^v', ''

# Stable is never a prerelease. latest.json goes by GitHub's prerelease flag, so
# don't let a mislabelled beta through as stable.
if ($channel -eq 'stable' -and $version -match '-') {
    throw "The stable channel returned prerelease $version. Not installing it."
}

$url     = "$DownloadBase/download/$version/$asset"
$sumsUrl = "$DownloadBase/download/$version/SHA256SUMS"
$sigUrl  = "$DownloadBase/download/$version/SHA256SUMS.sig"

Write-Host "Installing dcd $version (windows-x64)"
Write-Host "  from: $url"
Write-Host "  to:   $InstallDir\dcd.exe"

# Everything is downloaded into one private directory, removed afterwards.
if (-not (Test-Path $InstallDir)) { New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null }
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('dcd-' + [System.IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $work | Out-Null
try {
    # --- release signature ---
    # Checked before any checksum in SHA256SUMS is trusted. Both files are saved
    # with -OutFile and read as bytes: the signature covers the exact bytes, and
    # the response's .Content is a string or a byte[] depending on the
    # PowerShell version and content type.
    $sumsPath = Join-Path $work 'SHA256SUMS'
    $sigPath  = Join-Path $work 'SHA256SUMS.sig'
    try {
        Invoke-WebRequest -Uri $sumsUrl -OutFile $sumsPath -UseBasicParsing
    } catch {
        throw "Could not fetch checksums: $sumsUrl (if the release was just published, try again in a few minutes)"
    }
    $sigStatus = 200
    try {
        Invoke-WebRequest -Uri $sigUrl -OutFile $sigPath -UseBasicParsing
    } catch {
        $response = $_.Exception.Response
        $sigStatus = if ($response) { [int]$response.StatusCode } else { 0 }
        if ($sigStatus -ne 404) { throw "Could not fetch the release signature: $sigUrl ($($_.Exception.Message))" }
    }
    Assert-ReleaseSignature $version $sumsPath $sigPath $sigStatus $channel

    # --- download ---
    $tmp = Join-Path $work 'dcd.exe'
    Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing

    # --- verify checksum ---
    $sums = [System.Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($sumsPath))
    $expected = ($sums -split "`n" |
        Where-Object { $_ -cmatch "^([a-f0-9]{64})  $([regex]::Escape($asset))\r?\z" } |
        ForEach-Object { $matches[1] } |
        Select-Object -First 1)
    if (-not $expected) { throw "SHA256SUMS has no entry for $asset" }
    $actual = (Get-FileHash -Path $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expected -ne $actual) {
        throw "Checksum mismatch for ${asset}: expected $expected, got $actual"
    }
    Write-Host '  Checksum verified (SHA-256)'

    # --- install ---
    $target = Join-Path $InstallDir 'dcd.exe'
    Move-Item -Path $tmp -Destination $target -Force
} finally {
    Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
}

# --- PATH update (user scope) ---
# Read the raw, unexpanded registry value (REG_EXPAND_SZ entries such as
# %USERPROFILE% must survive the round-trip; [Environment]::GetEnvironmentVariable
# would expand and freeze them). Append the install dir rather than rewriting
# the whole value, and skip entirely if it is already present.
$regKey = Get-Item -Path 'HKCU:\Environment'
$rawPath = [string]$regKey.GetValue(
    'Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
)
$normalizedDir = $InstallDir.TrimEnd('\')
$alreadyOnPath = @(
    ($rawPath -split ';') | Where-Object { $_ -and ($_.TrimEnd('\') -ieq $normalizedDir) }
).Count -gt 0
if (-not $alreadyOnPath) {
    $newPath = if ($rawPath -eq '') { $InstallDir } else { $rawPath.TrimEnd(';') + ';' + $InstallDir }
    Set-ItemProperty -Path 'HKCU:\Environment' -Name 'Path' -Value $newPath -Type ExpandString
    Write-Host ''
    Write-Host "Installed dcd $version to $InstallDir\dcd.exe"
    Write-Host "Added $InstallDir to your user PATH. Open a new terminal to pick it up."
} else {
    Write-Host ''
    Write-Host "Installed: $(& "$InstallDir\dcd.exe" --version)"
    Write-Host '  Try: dcd --help'
}
Write-Host ''
Write-Host '  Connect an AI agent (Claude, Cursor, VS Code): dcd mcp install'
Write-Host "  In an MCP config file, start dcd by its full path: $InstallDir\dcd.exe"

# --- warn about a conflicting (shadowing) install ---
# A leftover `npm install -g @devicecloud.dev/dcd` resolves earlier on PATH than
# the appended install dir, so it would keep shadowing this binary. Get-Command
# reads the current session PATH (which doesn't include the registry change we
# just made), so any hit here is a different, pre-existing dcd.
$target = Join-Path $InstallDir 'dcd.exe'
$existing = Get-Command dcd -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -and ($_.Source -ine $target) } |
    Select-Object -First 1
if ($existing) {
    Write-Host ''
    Write-Host '! Another dcd is already on your PATH:'
    Write-Host "    $($existing.Source)"
    Write-Host "  This is usually a previous 'npm install -g @devicecloud.dev/dcd', which"
    Write-Host '  can shadow this binary depending on PATH order. Remove it with:'
    Write-Host '    npm uninstall -g @devicecloud.dev/dcd'
}
