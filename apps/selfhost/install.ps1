# Kiko's setup script for Windows (PowerShell 5.1 and PowerShell 7): installs Kiko's backend on this computer, keeps
# it running in the background, and links it to your account at __KIKO_APP__. Nothing to open, forward or configure:
# the server connects out to the app, and the app reaches it over that connection.
#
#   $env:KIKO_PAIR="<code>"; irm __KIKO_APP__/install.ps1 | iex
#
# Environment:
#   KIKO_PAIR        link this computer to your account (get the command with its code from the app; a code works
#                    once and expires after 15 minutes). Without it, an existing install is updated and stays linked.
#   KIKO_NAME        what to call this computer in the app (default: its host name)
#   KIKO_PORT        the local port Kiko listens on, on 127.0.0.1 only (default: 8787, or the next free one)
#   KIKO_NO_SERVICE  "1": install and link, but do not start Kiko or set it to start with this computer
#   KIKO_HOME        where everything lives (default: %USERPROFILE%\.kiko)
#
# Everything lives in %USERPROFILE%\.kiko (or %KIKO_HOME%): the app, a private Node.js when this computer has none
# recent enough, and your data in .kiko\data. Running this again updates Kiko and keeps the data.
# `%USERPROFILE%\.kiko\bin\kiko.cmd uninstall` removes everything but the data.
#
# This file is served from apps/selfhost/install.ps1 in Kiko's repository; __KIKO_APP__ is the app it was downloaded
# from. It is meant to be piped into iex, so it never uses param() or exit and reports errors in red.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
if ($PSVersionTable.PSVersion.Major -lt 6) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

function Install-Kiko {
  $App = "__KIKO_APP__"
  if ($App.StartsWith("__")) { $App = "https://app.kiko.works" }
  $NodeLine = "latest-v24.x"

  function Write-KikoLine {
    param([string]$Text)
    Write-Host $Text
  }
  function Write-KikoStep {
    param([string]$Text)
    Write-Host ""
    Write-Host $Text -ForegroundColor Cyan
  }
  function Write-KikoDim {
    param([string]$Text)
    Write-Host $Text -ForegroundColor DarkGray
  }

  function Test-KikoNodeVersion {
    param([string]$Version, [int]$MinMajor = 22, [int]$MinMinor = 19)
    $match = [regex]::Match((([string]$Version).Trim()), '^v?(\d+)\.(\d+)')
    if (-not $match.Success) { return $false }
    $major = [int]$match.Groups[1].Value
    $minor = [int]$match.Groups[2].Value
    return (($major -gt $MinMajor) -or ($major -eq $MinMajor -and $minor -ge $MinMinor))
  }

  function Select-KikoNodeZip {
    param([string]$Shasums)
    foreach ($line in ($Shasums -split "`r?`n")) {
      $match = [regex]::Match($line, '^[0-9a-fA-F]{64}\s+(node-v[0-9.]+-win-x64\.zip)\s*$')
      if ($match.Success) { return $match.Groups[1].Value }
    }
    return $null
  }

  function Get-KikoSha256For {
    param([string]$Shasums, [string]$FileName)
    foreach ($line in ($Shasums -split "`r?`n")) {
      $parts = $line.Trim() -split '\s+'
      if ($parts.Length -ge 2 -and $parts[1] -eq $FileName) { return $parts[0].ToLowerInvariant() }
    }
    return $null
  }

  function Invoke-KikoCapture {
    param([string]$FilePath, [string[]]$Arguments)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $lines = @()
    $code = 1
    try {
      $output = & $FilePath @Arguments 2>&1
      $code = $LASTEXITCODE
      foreach ($item in @($output)) {
        if ($null -ne $item) { $lines += $item.ToString() }
      }
    } catch {
      $lines += $_.Exception.Message
      $code = 1
    } finally {
      $ErrorActionPreference = $previous
    }
    return [pscustomobject]@{ ExitCode = $code; Output = $lines }
  }

  function Get-KikoNodeVersion {
    param([string]$NodePath)
    if (-not (Test-Path -LiteralPath $NodePath -PathType Leaf)) { return $null }
    $result = Invoke-KikoCapture $NodePath @("-p", "process.versions.node")
    if ($result.ExitCode -ne 0) { return $null }
    foreach ($line in @($result.Output)) {
      $text = ([string]$line).Trim()
      if ($text -match '^v?\d+\.\d+\.\d+') { return $Matches[0] }
    }
    return $null
  }

  function Read-KikoEnvFile {
    param([string]$Path)
    $values = @{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $values }
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
      $trimmed = $line.Trim()
      if ($trimmed -eq "" -or $trimmed.StartsWith("#")) { continue }
      $at = $trimmed.IndexOf("=")
      if ($at -lt 1) { continue }
      $key = $trimmed.Substring(0, $at).Trim()
      $value = $trimmed.Substring($at + 1).Trim()
      if ($value.Length -ge 2) {
        $first = $value.Substring(0, 1)
        $last = $value.Substring($value.Length - 1, 1)
        if (($first -eq "'" -and $last -eq "'") -or ($first -eq '"' -and $last -eq '"')) {
          $value = $value.Substring(1, $value.Length - 2)
        }
      }
      $values[$key] = $value
    }
    return $values
  }

  function Read-KikoRelayState {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
    try {
      $raw = [IO.File]::ReadAllText($Path)
      $match = [regex]::Match($raw, '"state"\s*:\s*"([a-z]+)"')
      if ($match.Success) { return $match.Groups[1].Value }
    } catch {
    }
    return ""
  }

  function Test-KikoPortFree {
    param([int]$Port)
    $listener = $null
    try {
      $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, $Port)
      $listener.Start()
      return $true
    } catch {
      return $false
    } finally {
      if ($null -ne $listener) {
        try { $listener.Stop() } catch {
        }
      }
    }
  }

  function Test-KikoSameFile {
    param([string]$Left, [string]$Right)
    if (-not (Test-Path -LiteralPath $Left -PathType Leaf) -or -not (Test-Path -LiteralPath $Right -PathType Leaf)) {
      return $false
    }
    $a = [IO.File]::ReadAllBytes($Left)
    $b = [IO.File]::ReadAllBytes($Right)
    if ($a.Length -ne $b.Length) { return $false }
    for ($i = 0; $i -lt $a.Length; $i++) {
      if ($a[$i] -ne $b[$i]) { return $false }
    }
    return $true
  }

  function Write-KikoTextFile {
    param([string]$Path, [string]$Content, [bool]$WithBom = $false)
    [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding $WithBom))
  }

  function Find-KikoNpmCli {
    param([string]$NodeDir)
    $parent = [IO.Path]::GetFullPath((Join-Path $NodeDir ".."))
    $candidates = @(
      (Join-Path (Join-Path $parent "lib") "node_modules\npm\bin\npm-cli.js"),
      (Join-Path $NodeDir "node_modules\npm\bin\npm-cli.js")
    )
    foreach ($candidate in $candidates) {
      if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    return $null
  }

  function Move-KikoItem {
    param([string]$LiteralPath, [string]$Destination, [int]$DelayMilliseconds = 500)
    $attempt = 1
    while ($true) {
      try {
        Move-Item -LiteralPath $LiteralPath -Destination $Destination
        return
      } catch {
        if ($attempt -ge 10) { throw }
        Start-Sleep -Milliseconds $DelayMilliseconds
        $attempt = $attempt + 1
      }
    }
  }

  function Switch-KikoAppIntoPlace {
    param([string]$KikoHome, [bool]$ReuseModules, [int]$DelayMilliseconds = 500)
    $app = Join-Path $KikoHome "app"
    $next = Join-Path $KikoHome "app.new"
    $old = Join-Path $KikoHome "app.old"
    $movedModules = $false
    if ($ReuseModules) {
      $modules = Join-Path $app "node_modules"
      $nextModules = Join-Path $next "node_modules"
      if (Test-Path -LiteralPath $modules -PathType Container) {
        if (Test-Path -LiteralPath $nextModules) { Remove-Item -LiteralPath $nextModules -Recurse -Force -ErrorAction SilentlyContinue }
        Move-KikoItem -LiteralPath $modules -Destination $nextModules -DelayMilliseconds $DelayMilliseconds
        $movedModules = $true
      }
    }
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
    $hadApp = Test-Path -LiteralPath $app -PathType Container
    try {
      if ($hadApp) { Move-KikoItem -LiteralPath $app -Destination $old -DelayMilliseconds $DelayMilliseconds }
      Move-KikoItem -LiteralPath $next -Destination $app -DelayMilliseconds $DelayMilliseconds
    } catch {
      if ($hadApp -and -not (Test-Path -LiteralPath $app -PathType Container) -and (Test-Path -LiteralPath $old -PathType Container)) {
        try { Move-KikoItem -LiteralPath $old -Destination $app -DelayMilliseconds $DelayMilliseconds } catch {
        }
      }
      if ($movedModules -and (Test-Path -LiteralPath (Join-Path $next "node_modules") -PathType Container)) {
        $restoreTarget = $null
        if (Test-Path -LiteralPath $app -PathType Container) {
          $restoreTarget = Join-Path $app "node_modules"
        } elseif (Test-Path -LiteralPath $old -PathType Container) {
          $restoreTarget = Join-Path $old "node_modules"
        }
        if ($restoreTarget -and -not (Test-Path -LiteralPath $restoreTarget -PathType Container)) {
          try { Move-KikoItem -LiteralPath (Join-Path $next "node_modules") -Destination $restoreTarget -DelayMilliseconds $DelayMilliseconds } catch {
          }
        }
      }
      throw
    }
    Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
  }

  function Get-KikoTask {
    try { return Get-ScheduledTask -TaskName "Kiko" -ErrorAction SilentlyContinue } catch { return $null }
  }

  function Get-KikoTaskActionText {
    param($Task)
    $parts = @()
    if ($null -ne $Task) {
      foreach ($action in @($Task.Actions)) {
        if ($null -ne $action) {
          if ($action.Execute) { $parts += [string]$action.Execute }
          if ($action.Arguments) { $parts += [string]$action.Arguments }
        }
      }
    }
    return ($parts -join " ")
  }

  function Test-KikoTaskOwnedBy {
    param([string]$TaskText, [string]$KikoHome)
    if (-not $TaskText -or -not $KikoHome) { return $false }
    $normalizedHome = $KikoHome.TrimEnd('\', '/')
    $wrapperPrefix = $normalizedHome + "\bin\kiko."
    $appPrefix = $normalizedHome + "\app\"
    return (($TaskText.IndexOf($wrapperPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($TaskText.IndexOf($appPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0))
  }

  function Stop-KikoTaskForHome {
    param([string]$KikoHome)
    $task = Get-KikoTask
    if ($null -eq $task) { return }
    if (-not (Test-KikoTaskOwnedBy (Get-KikoTaskActionText $task) $KikoHome)) { return }
    try { Stop-ScheduledTask -TaskName "Kiko" -ErrorAction SilentlyContinue } catch {
    }
  }

  function Test-KikoPidIsOurs {
    param([string]$CommandLine, [string]$KikoHome)
    if (-not $CommandLine -or -not $KikoHome) { return $false }
    $normalizedHome = $KikoHome.TrimEnd('\', '/')
    $wrapperPrefix = $normalizedHome + "\bin\kiko."
    $appPrefix = $normalizedHome + "\app\"
    return (($CommandLine.IndexOf($wrapperPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($CommandLine.IndexOf($appPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0))
  }

  function Stop-KikoPidTree {
    param([string]$KikoHome)
    $pidPath = Join-Path $KikoHome "kiko.pid"
    if (-not (Test-Path -LiteralPath $pidPath -PathType Leaf)) { return }
    $text = ""
    try { $text = ([IO.File]::ReadAllText($pidPath)).Trim() } catch {
    }
    if ($text -match '^\d+$') {
      $processId = [int]$text
      $commandLine = $null
      try {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop
        if ($null -ne $process) { $commandLine = [string]$process.CommandLine }
      } catch {
        $commandLine = $null
      }
      if (Test-KikoPidIsOurs $commandLine $KikoHome) {
        $previous = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try { & taskkill.exe /T /F /PID $processId *> $null } catch {
        } finally {
          $ErrorActionPreference = $previous
        }
      }
    }
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
  }

  # -- This computer ------------------------------------------------------------------------------------------------
  $pair = ""
  if ($null -ne $env:KIKO_PAIR) { $pair = ([string]$env:KIKO_PAIR).Trim() }
  Remove-Item Env:KIKO_PAIR -ErrorAction SilentlyContinue
  if ($pair -ne "" -and $pair -notmatch '^[0-9a-f]{32}$') {
    throw "that pairing code does not look right: copy the whole command from the app again"
  }

  $name = ""
  if ($null -ne $env:KIKO_NAME) { $name = ([string]$env:KIKO_NAME).Trim() }

  $requestedPort = ""
  if ($null -ne $env:KIKO_PORT) { $requestedPort = ([string]$env:KIKO_PORT).Trim() }
  if ($requestedPort -ne "" -and ($requestedPort -notmatch '^\d+$' -or [int]$requestedPort -lt 1 -or [int]$requestedPort -gt 65535)) {
    throw "KIKO_PORT must be a number between 1 and 65535"
  }

  $noService = ($env:KIKO_NO_SERVICE -eq "1")

  $kikoHome = ""
  if ($null -ne $env:KIKO_HOME -and ([string]$env:KIKO_HOME).Trim() -ne "") {
    $kikoHome = [IO.Path]::GetFullPath(([string]$env:KIKO_HOME).Trim())
  } else {
    $kikoHome = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE ".kiko"))
  }
  if ($kikoHome.Length -gt 3) { $kikoHome = $kikoHome.TrimEnd('\', '/') }

  $processor = ""
  $emulated = $false
  $architecture = $env:PROCESSOR_ARCHITECTURE
  if ($architecture -eq "AMD64") {
    $processor = "x64"
  } elseif ($architecture -eq "ARM64") {
    $processor = "x64"
    $emulated = $true
  } else {
    throw "Kiko needs 64-bit Windows"
  }

  foreach ($dir in @("bin", "logs", "data")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $kikoHome $dir) | Out-Null
  }

  Write-KikoLine "Installing Kiko's backend on this computer (win32-$processor, into $kikoHome)"
  if ($emulated) { Write-KikoDim "ARM64 Windows: Kiko's runtime runs under x64 emulation." }

  $systemRoot = $env:SystemRoot
  if (-not $systemRoot) { $systemRoot = "C:\Windows" }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("kiko-" + [Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $appNew = Join-Path $kikoHome "app.new"
  $nodeNew = Join-Path $kikoHome "node.new"

  try {
    # -- Node.js --------------------------------------------------------------------------------------------------
    $node = $null
    $pathCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $pathNode = ""
    if ($null -ne $pathCommand) {
      if ($pathCommand.Source) { $pathNode = [string]$pathCommand.Source } elseif ($pathCommand.Path) { $pathNode = [string]$pathCommand.Path }
    }
    if ($pathNode -ne "") {
      $pathVersion = Get-KikoNodeVersion $pathNode
      if ($pathVersion -and (Test-KikoNodeVersion $pathVersion)) {
        $pathNodeDir = Split-Path -Parent $pathNode
        if (Find-KikoNpmCli $pathNodeDir) { $node = $pathNode }
      }
    }
    if (-not $node) {
      $privateNode = Join-Path (Join-Path $kikoHome "node") "node.exe"
      if (Test-Path -LiteralPath $privateNode -PathType Leaf) {
        $privateVersion = Get-KikoNodeVersion $privateNode
        if ($privateVersion -and (Test-KikoNodeVersion $privateVersion)) { $node = $privateNode }
      }
    }
    if (-not $node) {
      Write-KikoStep "Downloading Node.js, which Kiko runs on..."
      $shasumsPath = Join-Path $tmp "SHASUMS256.txt"
      try {
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$NodeLine/SHASUMS256.txt" -OutFile $shasumsPath
      } catch {
        throw "could not reach nodejs.org"
      }
      $shasums = [IO.File]::ReadAllText($shasumsPath)
      $nodeFile = Select-KikoNodeZip $shasums
      if (-not $nodeFile) { throw "nodejs.org has no Node.js for win32-x64" }
      $nodeZip = Join-Path $tmp $nodeFile
      try {
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$NodeLine/$nodeFile" -OutFile $nodeZip
      } catch {
        throw "could not download $nodeFile"
      }
      $expectedNodeHash = Get-KikoSha256For $shasums $nodeFile
      $actualNodeHash = (Get-FileHash -LiteralPath $nodeZip -Algorithm SHA256).Hash.ToLowerInvariant()
      if (-not $expectedNodeHash -or $actualNodeHash -ne $expectedNodeHash) {
        throw "$nodeFile does not match its published checksum; run the command again"
      }
      if (Test-Path -LiteralPath $nodeNew) { Remove-Item -LiteralPath $nodeNew -Recurse -Force -ErrorAction SilentlyContinue }
      New-Item -ItemType Directory -Force -Path $nodeNew | Out-Null
      Expand-Archive -LiteralPath $nodeZip -DestinationPath $nodeNew -Force
      $innerDirs = @(Get-ChildItem -LiteralPath $nodeNew -Directory)
      if ($innerDirs.Count -ne 1) { throw "the downloaded Node.js is not packaged as expected" }
      $nodeDirPath = Join-Path $kikoHome "node"
      if (Test-Path -LiteralPath $nodeDirPath) { Remove-Item -LiteralPath $nodeDirPath -Recurse -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $nodeDirPath) {
        throw "could not replace $nodeDirPath; close any program using it and run the command again"
      }
      Move-Item -LiteralPath $innerDirs[0].FullName -Destination $nodeDirPath
      $node = Join-Path $nodeDirPath "node.exe"
      $downloadedVersion = Get-KikoNodeVersion $node
      if (-not $downloadedVersion -or -not (Test-KikoNodeVersion $downloadedVersion)) {
        throw "the downloaded Node.js does not run on this computer"
      }
    }
    $nodeDir = Split-Path -Parent $node
    $nodeVersion = Get-KikoNodeVersion $node
    if (-not $nodeVersion) { throw "could not run Node.js at $node" }
    Write-KikoDim "Node.js $nodeVersion at $node"

    # -- Kiko -----------------------------------------------------------------------------------------------------
    Write-KikoStep "Downloading Kiko..."
    $archive = Join-Path $tmp "kiko.tar.gz"
    $checksumFile = Join-Path $tmp "kiko.sha256"
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$App/selfhost/kiko-selfhost.tar.gz" -OutFile $archive
    } catch {
      throw "could not download Kiko from $App"
    }
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$App/selfhost/kiko-selfhost.tar.gz.sha256" -OutFile $checksumFile
    } catch {
      throw "could not download Kiko's checksum from $App"
    }
    $expectedKikoHash = (([IO.File]::ReadAllText($checksumFile)).Trim() -split '\s+')[0].ToLowerInvariant()
    $actualKikoHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualKikoHash -ne $expectedKikoHash) { throw "the download was damaged; run the command again" }

    $tarExe = Join-Path (Join-Path $systemRoot "System32") "tar.exe"
    if (-not (Test-Path -LiteralPath $tarExe -PathType Leaf)) {
      throw "Kiko on Windows needs Windows 10 1803 or later (tar.exe was not found)"
    }
    if (Test-Path -LiteralPath $appNew) { Remove-Item -LiteralPath $appNew -Recurse -Force -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $appNew | Out-Null
    $tar = Invoke-KikoCapture $tarExe @("-xzf", $archive, "-C", $appNew, "--strip-components=1")
    if ($tar.ExitCode -ne 0) {
      if ($tar.Output.Count -gt 0) { $tar.Output | ForEach-Object { Write-Host $_ } }
      throw "could not unpack the Kiko download"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $appNew "kiko-selfhost.mjs") -PathType Leaf)) {
      throw "the download is not a Kiko bundle"
    }
    $bundlePath = Join-Path $appNew "bundle.json"
    if (-not (Test-Path -LiteralPath $bundlePath -PathType Leaf)) { throw "the download is not a Kiko bundle" }
    try {
      $bundle = ConvertFrom-Json ([IO.File]::ReadAllText($bundlePath))
    } catch {
      throw "the download is not a Kiko bundle"
    }
    $version = [string]$bundle.version

    $reuseModules = $false
    $previousApp = Join-Path $kikoHome "app"
    if ((Test-Path -LiteralPath (Join-Path $previousApp "node_modules") -PathType Container) -and (Test-KikoSameFile (Join-Path $previousApp "package.json") (Join-Path $appNew "package.json"))) {
      $reuseModules = $true
    } else {
      Write-KikoStep "Installing Kiko's runtime (Cloudflare's open-source workerd)..."
      $npmCli = Find-KikoNpmCli $nodeDir
      if (-not $npmCli) {
        throw "npm was not found next to Node.js; install Node.js from nodejs.org and run the command again"
      }
      $previousPath = $env:PATH
      Push-Location -LiteralPath $appNew
      try {
        $env:PATH = $nodeDir + [IO.Path]::PathSeparator + $previousPath
        $npm = Invoke-KikoCapture $node @($npmCli, "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error")
      } finally {
        Pop-Location
        $env:PATH = $previousPath
      }
      if ($npm.Output.Count -gt 0) { $npm.Output | ForEach-Object { Write-Host $_ } }
      if ($npm.ExitCode -ne 0) { throw "installing Kiko's dependencies failed (see npm's message above)" }
    }

    # -- The service ----------------------------------------------------------------------------------------------
    $envPath = Join-Path $kikoHome "kiko.env"
    $previousPort = ""
    if (Test-Path -LiteralPath $envPath -PathType Leaf) {
      $existingEnv = Read-KikoEnvFile $envPath
      if ($existingEnv.ContainsKey("KIKO_PORT")) {
        $candidatePort = [string]$existingEnv["KIKO_PORT"]
        if ($candidatePort -match '^\d+$') { $previousPort = $candidatePort }
      }
    }

    $updating = $false
    if (Test-Path -LiteralPath $previousApp -PathType Container) {
      Write-KikoStep "Stopping the running Kiko to update it..."
      $updating = $true
      Stop-KikoTaskForHome $kikoHome
      Stop-KikoPidTree $kikoHome
      # Give it a moment to let go of its port and data.
      $waited = 0
      if ($previousPort -ne "") {
        while ((-not (Test-KikoPortFree ([int]$previousPort))) -and $waited -lt 15) {
          Start-Sleep -Seconds 1
          $waited = $waited + 1
        }
      }
    }
    foreach ($leftover in @("app.next", "app.old", "app.failed", "update.tmp")) {
      Remove-Item -LiteralPath (Join-Path $kikoHome $leftover) -Recurse -Force -ErrorAction SilentlyContinue
    }

    $chosenPort = "8787"
    if ($requestedPort -ne "") {
      $chosenPort = $requestedPort
    } elseif ($previousPort -ne "") {
      $chosenPort = $previousPort
    }
    $portFound = Test-KikoPortFree ([int]$chosenPort)
    if (-not $portFound) {
      for ($candidate = 8788; $candidate -le 8799; $candidate++) {
        if (Test-KikoPortFree $candidate) {
          $chosenPort = [string]$candidate
          $portFound = $true
          break
        }
      }
    }
    if (-not $portFound) {
      $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
      try {
        $listener.Start()
        $chosenPort = [string]$listener.LocalEndpoint.Port
      } finally {
        if ($null -ne $listener) {
          try { $listener.Stop() } catch {
          }
        }
      }
    }

    Switch-KikoAppIntoPlace $kikoHome $reuseModules

    # Settings the wrapper reads. Paths may hold spaces, so the parser splits at the first "=".
    $envContent = "KIKO_PORT=$chosenPort`r`nKIKO_APP_URL=$App`r`nKIKO_NODE=$node`r`n"
    Write-KikoTextFile $envPath $envContent

    $wrapperText = @'
# Kiko's backend on this computer, installed by the setup script.
#   kiko start | stop | restart | status | logs | update | uninstall
#   kiko pair --code <code> | add-device <code> | key | rotate-key | help   the runner's own commands
param([Parameter(ValueFromRemainingArguments)]$Rest)

$ErrorActionPreference = "Stop"
$KikoHome = Split-Path -Parent $PSScriptRoot

function Read-KikoEnvFile {
  param([string]$Path)
  $values = @{}
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $values }
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    $trimmed = $line.Trim()
    if ($trimmed -eq "" -or $trimmed.StartsWith("#")) { continue }
    $at = $trimmed.IndexOf("=")
    if ($at -lt 1) { continue }
    $key = $trimmed.Substring(0, $at).Trim()
    $value = $trimmed.Substring($at + 1).Trim()
    if ($value.Length -ge 2) {
      $first = $value.Substring(0, 1)
      $last = $value.Substring($value.Length - 1, 1)
      if (($first -eq "'" -and $last -eq "'") -or ($first -eq '"' -and $last -eq '"')) {
        $value = $value.Substring(1, $value.Length - 2)
      }
    }
    $values[$key] = $value
  }
  return $values
}

function Read-KikoRelayState {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
  try {
    $raw = [IO.File]::ReadAllText($Path)
    $match = [regex]::Match($raw, '"state"\s*:\s*"([a-z]+)"')
    if ($match.Success) { return $match.Groups[1].Value }
  } catch {
  }
  return ""
}

function Get-KikoTask {
  try { return Get-ScheduledTask -TaskName "Kiko" -ErrorAction SilentlyContinue } catch { return $null }
}

function Get-KikoTaskActionText {
  param($Task)
  $parts = @()
  if ($null -ne $Task) {
    foreach ($action in @($Task.Actions)) {
      if ($null -ne $action) {
        if ($action.Execute) { $parts += [string]$action.Execute }
        if ($action.Arguments) { $parts += [string]$action.Arguments }
      }
    }
  }
  return ($parts -join " ")
}

function Test-KikoTaskOwnedBy {
  param([string]$TaskText, [string]$KikoHome)
  if (-not $TaskText -or -not $KikoHome) { return $false }
  $normalizedHome = $KikoHome.TrimEnd('\', '/')
  $wrapperPrefix = $normalizedHome + "\bin\kiko."
  $appPrefix = $normalizedHome + "\app\"
  return (($TaskText.IndexOf($wrapperPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($TaskText.IndexOf($appPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0))
}

function Test-KikoTaskIsOurs {
  param($Task, [string]$KikoHome)
  if ($null -eq $Task) { return $false }
  return (Test-KikoTaskOwnedBy (Get-KikoTaskActionText $Task) $KikoHome)
}

function Stop-KikoTask {
  param([string]$KikoHome)
  $task = Get-KikoTask
  if ($null -eq $task) { return }
  if (-not (Test-KikoTaskIsOurs $task $KikoHome)) { return }
  try { Stop-ScheduledTask -TaskName "Kiko" -ErrorAction SilentlyContinue } catch {
  }
}

function Test-KikoPidIsOurs {
  param([string]$CommandLine, [string]$KikoHome)
  if (-not $CommandLine -or -not $KikoHome) { return $false }
  $normalizedHome = $KikoHome.TrimEnd('\', '/')
  $wrapperPrefix = $normalizedHome + "\bin\kiko."
  $appPrefix = $normalizedHome + "\app\"
  return (($CommandLine.IndexOf($wrapperPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($CommandLine.IndexOf($appPrefix, [StringComparison]::OrdinalIgnoreCase) -ge 0))
}

function Stop-KikoProcess {
  param([string]$KikoHome)
  $pidPath = Join-Path $KikoHome "kiko.pid"
  if (-not (Test-Path -LiteralPath $pidPath -PathType Leaf)) { return }
  $text = ""
  try { $text = ([IO.File]::ReadAllText($pidPath)).Trim() } catch {
  }
  if ($text -match '^\d+$') {
    $processId = [int]$text
    $commandLine = $null
    try {
      $process = Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop
      if ($null -ne $process) { $commandLine = [string]$process.CommandLine }
    } catch {
      $commandLine = $null
    }
    if (Test-KikoPidIsOurs $commandLine $KikoHome) {
      $previous = $ErrorActionPreference
      $ErrorActionPreference = "Continue"
      try { & taskkill.exe /T /F /PID $processId *> $null } catch {
      } finally {
        $ErrorActionPreference = $previous
      }
    }
  }
  Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
}

function Move-KikoItem {
  param([string]$LiteralPath, [string]$Destination, [int]$DelayMilliseconds = 500)
  $attempt = 1
  while ($true) {
    try {
      Move-Item -LiteralPath $LiteralPath -Destination $Destination
      return
    } catch {
      if ($attempt -ge 10) { throw }
      Start-Sleep -Milliseconds $DelayMilliseconds
      $attempt = $attempt + 1
    }
  }
}

function Get-KikoRestartDelay {
  param([int]$Previous, [double]$RanSeconds)
  if ($RanSeconds -ge 60) { return 5 }
  if ($Previous -le 0) { return 5 }
  $next = $Previous * 2
  if ($next -gt 60) { $next = 60 }
  return $next
}

function Switch-KikoAppNext {
  param([string]$KikoHome, [int]$DelayMilliseconds = 500)
  $app = Join-Path $KikoHome "app"
  $next = Join-Path $KikoHome "app.next"
  $old = Join-Path $KikoHome "app.old"
  if (-not (Test-Path -LiteralPath (Join-Path $next ".ready") -PathType Leaf)) { return $false }
  Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
  $modules = Join-Path $app "node_modules"
  $nextModules = Join-Path $next "node_modules"
  $movedModules = $false
  if ((Test-Path -LiteralPath (Join-Path $next ".reuse-modules") -PathType Leaf) -and (Test-Path -LiteralPath $modules -PathType Container)) {
    if (Test-Path -LiteralPath $nextModules) { Remove-Item -LiteralPath $nextModules -Recurse -Force -ErrorAction SilentlyContinue }
    Move-KikoItem -LiteralPath $modules -Destination $nextModules -DelayMilliseconds $DelayMilliseconds
    $movedModules = $true
  }
  $hadApp = Test-Path -LiteralPath $app -PathType Container
  try {
    if ($hadApp) { Move-KikoItem -LiteralPath $app -Destination $old -DelayMilliseconds $DelayMilliseconds }
    Move-KikoItem -LiteralPath $next -Destination $app -DelayMilliseconds $DelayMilliseconds
  } catch {
    # Put the old app back first (when it had already moved aside), then return the reused node_modules into it, so
    # the runner starts the old version with its dependencies whichever move failed.
    if ($hadApp -and (Test-Path -LiteralPath $old -PathType Container) -and -not (Test-Path -LiteralPath $app -PathType Container)) {
      try { Move-KikoItem -LiteralPath $old -Destination $app -DelayMilliseconds $DelayMilliseconds } catch {
      }
    }
    if ($movedModules -and (Test-Path -LiteralPath $nextModules -PathType Container) -and (Test-Path -LiteralPath $app -PathType Container) -and -not (Test-Path -LiteralPath $modules -PathType Container)) {
      try { Move-KikoItem -LiteralPath $nextModules -Destination $modules -DelayMilliseconds $DelayMilliseconds } catch {
      }
    }
    return $false
  }
  Remove-Item -LiteralPath (Join-Path $app ".ready") -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $app ".reuse-modules") -Force -ErrorAction SilentlyContinue
  return $true
}

function Restore-KikoPreviousApp {
  param([string]$KikoHome, [int]$DelayMilliseconds = 500)
  $app = Join-Path $KikoHome "app"
  $old = Join-Path $KikoHome "app.old"
  $failed = Join-Path $KikoHome "app.failed"
  if (-not (Test-Path -LiteralPath $old -PathType Container)) { return $false }
  Remove-Item -LiteralPath $failed -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $app -PathType Container) {
    Move-KikoItem -LiteralPath $app -Destination $failed -DelayMilliseconds $DelayMilliseconds
  }
  try {
    Move-KikoItem -LiteralPath $old -Destination $app -DelayMilliseconds $DelayMilliseconds
  } catch {
    if (-not (Test-Path -LiteralPath $app -PathType Container) -and (Test-Path -LiteralPath $failed -PathType Container)) {
      try { Move-KikoItem -LiteralPath $failed -Destination $app -DelayMilliseconds $DelayMilliseconds } catch {
      }
    }
    return $false
  }
  $failedModules = Join-Path $failed "node_modules"
  $appModules = Join-Path $app "node_modules"
  if ((Test-Path -LiteralPath $failedModules -PathType Container) -and -not (Test-Path -LiteralPath $appModules -PathType Container)) {
    Move-KikoItem -LiteralPath $failedModules -Destination $appModules -DelayMilliseconds $DelayMilliseconds
  }
  return $true
}

function Invoke-KikoRunnerOnce {
  param([string]$KikoNode, [string]$AppDir, [string]$LogFile)
  $runner = Join-Path $AppDir "kiko-selfhost.mjs"
  $inner = '"' + $KikoNode + '" "' + $runner + '" start >> "' + $LogFile + '" 2>&1'
  $argumentLine = '/d /s /c "' + $inner + '"'
  $comspec = $env:ComSpec
  if (-not $comspec) { $comspec = "cmd.exe" }
  $process = Start-Process -FilePath $comspec -ArgumentList $argumentLine -NoNewWindow -PassThru
  $null = $process.Handle
  $process.WaitForExit()
  return $process.ExitCode
}

$envValues = Read-KikoEnvFile (Join-Path $KikoHome "kiko.env")
$KikoNode = ""
if ($envValues.ContainsKey("KIKO_NODE")) { $KikoNode = [string]$envValues["KIKO_NODE"] }
if (-not $KikoNode) { $KikoNode = "node" }
$env:KIKO_HOME = $KikoHome
$env:KIKO_DATA_DIR = Join-Path $KikoHome "data"
$env:KIKO_SERVER_DIR = Join-Path (Join-Path $KikoHome "app") "server"
$env:KIKO_SERVE_WEB = "false"
if ($envValues.ContainsKey("KIKO_PORT")) { $env:KIKO_PORT = [string]$envValues["KIKO_PORT"] }
if ($envValues.ContainsKey("KIKO_APP_URL")) { $env:KIKO_APP_URL = [string]$envValues["KIKO_APP_URL"] }

$allArgs = @()
if ($null -ne $Rest) {
  foreach ($item in @($Rest)) {
    if ($null -ne $item) { $allArgs += $item }
  }
}
$command = ""
if ($allArgs.Count -gt 0) {
  $command = [string]$allArgs[0]
}

switch ($command) {
  "start" {
    $logDir = Join-Path $KikoHome "logs"
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $log = Join-Path $logDir "kiko.log"
    if ((Test-Path -LiteralPath $log -PathType Leaf) -and ((Get-Item -LiteralPath $log).Length -gt 10MB)) {
      $oldLog = "$log.1"
      Remove-Item -LiteralPath $oldLog -Force -ErrorAction SilentlyContinue
      Move-Item -LiteralPath $log -Destination $oldLog
    }
    [IO.File]::WriteAllText((Join-Path $KikoHome "kiko.pid"), [string]$PID, (New-Object Text.UTF8Encoding $false))
    $env:KIKO_SUPERVISED = "1"
    $swappedAt = $null
    $swappedVersion = ""
    $restartDelay = 0
    while ($true) {
      $pendingVersion = ""
      $readyFile = Join-Path (Join-Path $KikoHome "app.next") ".ready"
      if (Test-Path -LiteralPath $readyFile -PathType Leaf) {
        try { $pendingVersion = ([IO.File]::ReadAllText($readyFile)).Trim() } catch {
        }
      }
      if (Switch-KikoAppNext $KikoHome) {
        $swappedAt = Get-Date
        $swappedVersion = $pendingVersion
        if (-not $swappedVersion) {
          $bundleFile = Join-Path (Join-Path $KikoHome "app") "bundle.json"
          if (Test-Path -LiteralPath $bundleFile -PathType Leaf) {
            try { $swappedVersion = [string](ConvertFrom-Json ([IO.File]::ReadAllText($bundleFile))).version } catch {
            }
          }
        }
      }
      $appDir = Join-Path $KikoHome "app"
      $runStartedAt = Get-Date
      $code = Invoke-KikoRunnerOnce -KikoNode $KikoNode -AppDir $appDir -LogFile $log
      $ranSeconds = ((Get-Date) - $runStartedAt).TotalSeconds
      if ($code -eq 75) { continue }
      if ($code -eq 0) { exit 0 }
      $oldApp = Join-Path $KikoHome "app.old"
      $recent = ($null -ne $swappedAt) -and (((Get-Date) - $swappedAt).TotalSeconds -lt 60)
      if (($code -ne 0) -and $recent -and (Test-Path -LiteralPath $oldApp -PathType Container)) {
        if (Restore-KikoPreviousApp -KikoHome $KikoHome) {
          $versionText = $swappedVersion
          if (-not $versionText) { $versionText = "the new version" }
          [Console]::Error.WriteLine("kiko: the update to $versionText did not start; went back to the previous version")
          $swappedAt = $null
          $swappedVersion = ""
          continue
        }
      }
      $restartDelay = Get-KikoRestartDelay -Previous $restartDelay -RanSeconds $ranSeconds
      [Console]::Error.WriteLine("kiko: the server stopped (code $code); starting it again in $restartDelay seconds")
      Start-Sleep -Seconds $restartDelay
      continue
    }
  }
  "stop" {
    Stop-KikoTask $KikoHome
    Stop-KikoProcess $KikoHome
    return
  }
  "restart" {
    $task = Get-KikoTask
    if (-not (Test-KikoTaskIsOurs $task $KikoHome)) {
      $cmd = Join-Path (Join-Path $KikoHome "bin") "kiko.cmd"
      [Console]::Error.WriteLine("Kiko is not installed as a service; stop it and run: & `"$cmd`" start")
      exit 1
    }
    Stop-KikoTask $KikoHome
    Stop-KikoProcess $KikoHome
    for ($i = 0; $i -lt 75; $i++) {
      $current = Get-KikoTask
      if ($null -eq $current -or [string]$current.State -ne "Running") { break }
      Start-Sleep -Milliseconds 200
    }
    Start-ScheduledTask -TaskName "Kiko"
    Write-Host "Kiko is restarting."
    return
  }
  "status" {
    $task = Get-KikoTask
    if (Test-KikoTaskIsOurs $task $KikoHome) {
      Write-Host ("Task:      " + [string]$task.State)
    } else {
      Write-Host "Task:      not installed"
    }
    $statusFile = Join-Path (Join-Path $KikoHome "data") "relay-status.json"
    $state = Read-KikoRelayState $statusFile
    if ($state) {
      Write-Host ("Relay:     " + $state)
    } elseif (Test-Path -LiteralPath $statusFile -PathType Leaf) {
      Write-Host ("Relay:     " + ([IO.File]::ReadAllText($statusFile)).Trim())
    } else {
      Write-Host "Relay:     no status yet"
    }
    return
  }
  "logs" {
    $logDir = Join-Path $KikoHome "logs"
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $log = Join-Path $logDir "kiko.log"
    if (-not (Test-Path -LiteralPath $log -PathType Leaf)) {
      [IO.File]::WriteAllText($log, "", (New-Object Text.UTF8Encoding $false))
    }
    Get-Content -LiteralPath $log -Wait -Tail 100
    return
  }
  "update" {
    $appUrl = $env:KIKO_APP_URL
    if (-not $appUrl) { $appUrl = "https://app.kiko.works" }
    $task = Get-KikoTask
    if (-not (Test-KikoTaskIsOurs $task $KikoHome)) { $env:KIKO_NO_SERVICE = "1" }
    $installerUrl = "$appUrl/install.ps1"
    $scriptText = $null
    try {
      $scriptText = Invoke-RestMethod $installerUrl
    } catch {
      [Console]::Error.WriteLine("kiko: could not download the installer from $installerUrl")
      exit 1
    }
    try {
      $scriptText | Invoke-Expression
    } catch {
      [Console]::Error.WriteLine("kiko: the update failed: " + $_.Exception.Message)
      exit 1
    }
    return
  }
  "uninstall" {
    Stop-KikoTask $KikoHome
    $task = Get-KikoTask
    if (Test-KikoTaskIsOurs $task $KikoHome) {
      try { Unregister-ScheduledTask -TaskName "Kiko" -Confirm:$false -ErrorAction SilentlyContinue } catch {
      }
    }
    Stop-KikoProcess $KikoHome
    foreach ($name in @("app", "app.next", "app.old", "app.failed", "node", "node.new", "bin", "logs", "kiko.env", "kiko.pid", "update.tmp")) {
      Remove-Item -LiteralPath (Join-Path $KikoHome $name) -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Host "Kiko is uninstalled. Your data is still in $(Join-Path $KikoHome 'data'): delete that folder to remove it too."
    Write-Host "To unlink this computer from your account, use Settings -> Account and backend in the app."
    return
  }
  default {
    $runnerScript = Join-Path (Join-Path $KikoHome "app") "kiko-selfhost.mjs"
    & $KikoNode $runnerScript @allArgs
    exit $LASTEXITCODE
  }
}
'@
    Write-KikoTextFile (Join-Path (Join-Path $kikoHome "bin") "kiko.ps1") $wrapperText $true

    $cmdText = "@echo off`r`npowershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File `"%~dp0kiko.ps1`" %*`r`nexit /b %ERRORLEVEL%`r`n"
    Write-KikoTextFile (Join-Path (Join-Path $kikoHome "bin") "kiko.cmd") $cmdText
    $kikoCmd = Join-Path (Join-Path $kikoHome "bin") "kiko.cmd"

    # -- Linking --------------------------------------------------------------------------------------------------
    $pairFailed = $false
    if ($pair -ne "") {
      Write-KikoStep "Linking this computer to your account..."
      $pairArgs = @("pair", "--app", $App)
      $env:KIKO_PAIR = $pair
      if ($name -ne "") { $env:KIKO_NAME = $name }
      try {
        $pairResult = Invoke-KikoCapture $kikoCmd $pairArgs
      } finally {
        Remove-Item Env:KIKO_PAIR -ErrorAction SilentlyContinue
        Remove-Item Env:KIKO_NAME -ErrorAction SilentlyContinue
      }
      if ($pairResult.Output.Count -gt 0) { $pairResult.Output | ForEach-Object { Write-Host $_ } }
      if ($pairResult.ExitCode -ne 0) { $pairFailed = $true }
    }
    $dataDir = Join-Path $kikoHome "data"
    $linked = Test-Path -LiteralPath (Join-Path $dataDir "relay.json") -PathType Leaf
    # A failed link must not leave a Kiko that was running stopped: an install that was already here starts again below,
    # as it was, and the script still ends in failure. A new install has nothing to go back to.
    if ($pairFailed -and -not $updating) {
      throw "linking failed, so Kiko was installed but not started. Get a new command from $App and run it again."
    }

    # -- Starting -------------------------------------------------------------------------------------------------
    $startedWith = ""
    $relayStatusPath = Join-Path $dataDir "relay-status.json"
    Remove-Item -LiteralPath $relayStatusPath -Force -ErrorAction SilentlyContinue
    if (-not $noService) {
      Write-KikoStep "Starting Kiko and setting it to start with this computer..."
      $wrapperPath = Join-Path (Join-Path $kikoHome "bin") "kiko.ps1"
      $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$wrapperPath`" start"
      $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
      $userId = $identity.Name
      $windowsPrincipal = New-Object Security.Principal.WindowsPrincipal $identity
      $elevated = $windowsPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      if ($elevated) {
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $taskPrincipal = New-ScheduledTaskPrincipal -UserId $userId -LogonType S4U
      } else {
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
        $taskPrincipal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive
      }
      $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable
      try {
        Register-ScheduledTask -TaskName "Kiko" -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
        Start-ScheduledTask -TaskName "Kiko"
      } catch {
        throw "could not start the Kiko scheduled task: $($_.Exception.Message)"
      }
      $startedWith = "task"
    } else {
      Write-KikoDim "Not starting Kiko (KIKO_NO_SERVICE is set). Start it with: & `"$kikoCmd`" start"
    }

    # -- Done -----------------------------------------------------------------------------------------------------
    $state = ""
    if ($startedWith -ne "" -and $linked) {
      Write-KikoStep "Waiting for Kiko to connect to $App..."
      $waited = 0
      while ($waited -lt 60) {
        if (Test-Path -LiteralPath $relayStatusPath -PathType Leaf) {
          $state = Read-KikoRelayState $relayStatusPath
          if (@("connected", "unlinked", "outdated", "replaced") -contains $state) { break }
        }
        Start-Sleep -Seconds 1
        $waited = $waited + 1
      }
    }

    Write-KikoLine ""
    if ($pairFailed -and $linked) {
      Write-KikoLine "Linking with the new code failed (see the message above), so Kiko keeps the link it already had."
    } elseif ($pairFailed) {
      Write-KikoLine "Linking failed (see the message above). Get a new command from $App and run it again."
    }
    if ($state -eq "connected") {
      Write-Host "OK: Kiko $version is running on this computer and connected to your account." -ForegroundColor Green
      Write-KikoLine "  Go back to ${App}: it continues by itself."
    } elseif ($startedWith -ne "" -and $linked) {
      if (@("unlinked", "outdated", "replaced") -contains $state) {
        Write-KikoLine "Kiko is running, but app.kiko.works refused its connection:"
      } else {
        Write-KikoLine "Kiko is running but has not connected to $App yet."
      }
      Write-KikoLine "  See what it says with: $kikoCmd logs"
    } elseif ($linked) {
      Write-Host "OK: Kiko $version is installed and linked." -ForegroundColor Green
      Write-KikoLine "  Start it with: $kikoCmd start"
    } else {
      Write-Host "OK: Kiko $version is installed, but not linked to an account yet." -ForegroundColor Green
      Write-KikoLine "  In $App, choose `"Use your computer or server`" and run the command it shows."
    }
    Write-KikoLine ""
    Write-KikoLine "  Data:       $dataDir (back this folder up)"
    Write-KikoLine "  Logs:       $kikoCmd logs"
    Write-KikoLine "  Uninstall:  $kikoCmd uninstall"
    Write-KikoDim "Your chats, files, keys and commands travel end-to-end encrypted: only your browsers can read them."
    Write-KikoDim "Updates can be started from Settings in the app."
    Write-KikoDim "Kiko is reachable while this PC is on."
    if ($pairFailed) {
      throw "linking failed (see the message above). Get a new command from $App and run it again."
    }
  } finally {
    foreach ($path in @($tmp, $appNew, $nodeNew)) {
      if ($path -and (Test-Path -LiteralPath $path)) {
        Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

try {
  Install-Kiko
} catch {
  Write-Host ""
  Write-Host ("kiko: " + $_.Exception.Message) -ForegroundColor Red
}
