$ErrorActionPreference = "Stop"

$script:passes = 0
$script:failures = 0
$script:skipped = 0
# Windows PowerShell 5.1 has no $IsWindows variable, so ask the runtime which platform this is.
$script:onWindows = ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)

function Check([string]$Name, $Condition, [string]$Detail = "") {
  if ($Condition) {
    $script:passes++
    Write-Host "PASS $Name"
  } else {
    $script:failures++
    Write-Host "FAIL $Name $Detail"
  }
}

function Check-Windows([string]$Name, $Condition, [string]$Detail = "") {
  if (-not $script:onWindows) {
    $script:skipped++
    Write-Host "SKIP $Name (needs Windows)"
    return
  }
  Check $Name $Condition $Detail
}

function Skip([string]$Name, [string]$Reason) {
  $script:skipped++
  Write-Host "SKIP $Name ($Reason)"
}

function Write-TestText([string]$Path, [string]$Content, [bool]$WithBom = $false) {
  [IO.File]::WriteAllText($Path, $Content, (New-Object Text.UTF8Encoding $WithBom))
}

function Get-TestPath([string]$Root, [string]$Relative) {
  $current = $Root
  foreach ($part in ($Relative -split '/')) {
    $current = Join-Path $current $part
  }
  return $current
}

# Extract function definitions from an AST and define them in this scope.
function Load-Functions([string]$Path, [string[]]$Names) {
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
  if ($errors.Count -gt 0) { throw "parse errors in $Path" }
  $defs = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
  foreach ($name in $Names) {
    $found = @($defs | Where-Object { $_.Name -eq $name })
    if ($found.Count -ne 1) { throw "function $name not found exactly once in $Path (found $($found.Count))" }
    Invoke-Expression ("function global:" + $name + " " + $found[0].Body.Extent.Text)
  }
  return $ast
}

$scriptDir = $PSScriptRoot
if (-not $scriptDir) { $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$installPath = Join-Path (Split-Path -Parent $scriptDir) "install.ps1"
if (-not (Test-Path -LiteralPath $installPath -PathType Leaf)) {
  throw "install.ps1 not found next to the test folder: $installPath"
}

$base = Join-Path ([IO.Path]::GetTempPath()) ("kiko-install-ps1-tests-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $base | Out-Null

try {
  $installAst = Load-Functions $installPath @(
    "Test-KikoNodeVersion", "Select-KikoNodeZip", "Get-KikoSha256For", "Invoke-KikoCapture",
    "Get-KikoNodeVersion", "Read-KikoEnvFile", "Read-KikoRelayState", "Test-KikoPortFree",
    "Test-KikoSameFile", "Write-KikoTextFile", "Find-KikoNpmCli", "Move-KikoItem", "Switch-KikoAppIntoPlace",
    "Get-KikoTaskActionText", "Test-KikoTaskOwnedBy", "Test-KikoPidIsOurs"
  )

  # Script-level constraints for install.ps1 (piped into iex).
  Check "install.ps1 has no top-level param block" ($null -eq $installAst.ParamBlock)
  $exitNodes = $installAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.ExitStatementAst] }, $true)
  Check "install.ps1 has no exit statements" (@($exitNodes).Count -eq 0) "count $(@($exitNodes).Count)"
  $rawInstall = Get-Content -Raw -LiteralPath $installPath
  $installBytes = [IO.File]::ReadAllBytes($installPath)
  $nonAsciiCount = @($installBytes | Where-Object { $_ -gt 0x7F }).Count
  Check "install.ps1 is ASCII only" ($nonAsciiCount -eq 0) "$nonAsciiCount bytes above 0x7F"
  Check "install.ps1 has placeholder __KIKO_APP__" ($rawInstall.Contains('__KIKO_APP__'))
  Check "install.ps1 clears KIKO_PAIR" ($rawInstall.Contains('Remove-Item Env:KIKO_PAIR'))
  Check "install.ps1 sets ErrorActionPreference Stop" ($rawInstall.Contains('$ErrorActionPreference = "Stop"'))
  Check "install.ps1 sets ProgressPreference SilentlyContinue" ($rawInstall.Contains('$ProgressPreference = "SilentlyContinue"'))
  Check "install.ps1 sets TLS 1.2 on 5.1" ($rawInstall.Contains('Tls12'))
  Check "install.ps1 validates 32 hex code" ($rawInstall.Contains("'^[0-9a-f]{32}$'"))
  Check "install.ps1 passes pairing code and name through environment" ($rawInstall.Contains('$env:KIKO_PAIR = $pair') -and $rawInstall.Contains('$env:KIKO_NAME = $name') -and $rawInstall.Contains('@("pair", "--app", $App)'))
  Check "install.ps1 does not pass pairing code as an argument" (-not $rawInstall.Contains('"pair", "--code"'))
  Check "install.ps1 removes pairing environment variables after linking" ($rawInstall.Contains('Remove-Item Env:KIKO_PAIR') -and $rawInstall.Contains('Remove-Item Env:KIKO_NAME'))
  Check "install.ps1 checks npm before accepting PATH node" ($rawInstall.Contains('if (Find-KikoNpmCli $pathNodeDir) { $node = $pathNode }'))
  Check "install.ps1 closing line describes end-to-end encryption" ($rawInstall.Contains('Your chats, files, keys and commands travel end-to-end encrypted: only your browsers can read them.') -and -not $rawInstall.Contains('only passes encrypted traffic'))

  # The generated kiko.ps1 is the here-string install.ps1 writes to bin/kiko.ps1; extract it from the AST.
  $wrapperText = $null
  $strNodes = $installAst.FindAll({ param($n) ($n -is [System.Management.Automation.Language.StringConstantExpressionAst]) -and ($n.Value -like "*Read-KikoEnvFile*") -and ($n.Value -like "*ValueFromRemainingArguments*") }, $true)
  if (@($strNodes).Count -eq 1) { $wrapperText = [string]$strNodes[0].Value }
  Check "wrapper text found in install.ps1" ($null -ne $wrapperText)
  if ($null -eq $wrapperText) { throw "could not find the generated kiko.ps1 wrapper in $installPath" }

  $wrapperPath = Get-TestPath $base "generated-kiko.ps1"
  # install.ps1 writes kiko.ps1 with a UTF-8 BOM because Windows PowerShell 5.1 needs it for non-ASCII text.
  Write-TestText $wrapperPath $wrapperText $true

  Check "wrapper mentions exit 75 loop" ($wrapperText.Contains('$code -eq 75'))
  Check "wrapper mentions 60 s rollback" ($wrapperText.Contains('TotalSeconds -lt 60'))
  Check "wrapper rollback requires non-zero exit" ([regex]::IsMatch($wrapperText, '\(\$code -ne 0\)\s+-and\s+\$recent'))
  Check "wrapper mentions RESTART keep 75" ($wrapperText.Contains('if ($code -eq 75) { continue }'))
  Check "wrapper exits 0 on clean stop" ($wrapperText.Contains('if ($code -eq 0) { exit 0 }'))
  Check "wrapper reports crash and restart delay" ($wrapperText.Contains('kiko: the server stopped (code $code); starting it again in $restartDelay seconds'))
  Check "wrapper sleep uses computed restart delay" ($wrapperText.Contains('Start-Sleep -Seconds $restartDelay'))
  Check-Windows "wrapper uses cmd.exe redirection" ($wrapperText.Contains('start >>'))
  Check "wrapper runs kiko-selfhost.mjs with full args" (($wrapperText.Contains('kiko-selfhost.mjs')) -and ($wrapperText.Contains('@allArgs')))
  Check "wrapper reads process handle before exit code" (($wrapperText.Contains('$null = $process.Handle')) -and ($wrapperText.Contains('$process.WaitForExit()')) -and (-not [regex]::IsMatch($wrapperText, 'Start-Process[^\r\n]*-Wait')))
  Check-Windows "install.ps1 has kiko.cmd text" ($rawInstall.Contains('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File `"%~dp0kiko.ps1`" %*'))
  Check-Windows "install.ps1 registers scheduled task Kiko" ($rawInstall.Contains('Register-ScheduledTask -TaskName "Kiko"'))
  Check-Windows "install.ps1 uses S4U when elevated" ($rawInstall.Contains('-LogonType S4U'))
  Check-Windows "install.ps1 uses Interactive otherwise" ($rawInstall.Contains('-LogonType Interactive'))
  Check-Windows "install.ps1 task runs as current user identity" ($rawInstall.Contains('$identity = [Security.Principal.WindowsIdentity]::GetCurrent()') -and $rawInstall.Contains('$userId = $identity.Name') -and $rawInstall.Contains('-UserId $userId') -and $rawInstall.Contains('-AtLogOn -User $userId') -and (-not $rawInstall.Contains('$env:USERNAME')))
  Check-Windows "install.ps1 taskkill pid tree" ($rawInstall.Contains('taskkill.exe /T /F /PID'))
  Check-Windows "install.ps1 checks pid command line before kill" (($rawInstall.Contains('Get-CimInstance Win32_Process')) -and ($rawInstall.Contains('Test-KikoPidIsOurs')))

  $wTokens = $null
  $wErrors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($wrapperPath, [ref]$wTokens, [ref]$wErrors)
  Check "generated kiko.ps1 parses without errors" ($wErrors.Count -eq 0) (($wErrors | ForEach-Object { $_.Message }) -join "; ")
  if ($wErrors.Count -gt 0) { throw "generated kiko.ps1 has parse errors" }

  # Load the wrapper helpers after the installer helpers; they replace the duplicate names with the installed copies.
  $wrapperAst = Load-Functions $wrapperPath @(
    "Read-KikoEnvFile", "Read-KikoRelayState", "Get-KikoTaskActionText", "Test-KikoTaskOwnedBy",
    "Test-KikoTaskIsOurs", "Move-KikoItem", "Get-KikoRestartDelay", "Switch-KikoAppNext", "Restore-KikoPreviousApp"
  )

  # 1. Node version comparison
  Check "version 22.18.0 rejected" (-not (Test-KikoNodeVersion "22.18.0"))
  Check "version 22.19.0 accepted" (Test-KikoNodeVersion "22.19.0")
  Check "version 22.19.1 accepted" (Test-KikoNodeVersion "22.19.1")
  Check "version 23.0.0 accepted" (Test-KikoNodeVersion "23.0.0")
  Check "version 24.1.0 accepted" (Test-KikoNodeVersion "24.1.0")
  Check "version 20.19.0 rejected" (-not (Test-KikoNodeVersion "20.19.0"))
  Check "version garbage rejected" (-not (Test-KikoNodeVersion "not-a-version"))
  Check "version v24.0.0 accepted" (Test-KikoNodeVersion "v24.0.0")

  # 2. Get-KikoNodeVersion on the real node
  $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $nodeCommand) {
    Skip "Get-KikoNodeVersion reads real node" "node is not on PATH"
    Skip "real node passes min version" "node is not on PATH"
  } else {
    $nodePath = ""
    if ($nodeCommand.Source) { $nodePath = [string]$nodeCommand.Source } elseif ($nodeCommand.Path) { $nodePath = [string]$nodeCommand.Path }
    $nodeVer = Get-KikoNodeVersion $nodePath
    Check "Get-KikoNodeVersion reads real node" ($nodeVer -match '^\d+\.\d+\.\d+$') "got '$nodeVer'"
    Check "real node passes min version" (Test-KikoNodeVersion $nodeVer)
  }
  Check "Get-KikoNodeVersion missing path is null" ($null -eq (Get-KikoNodeVersion (Join-Path $base "no-such-node")))

  # 3. SHASUMS256 pick and checksum lookup
  $hashA = ("a" * 64)
  $hashB = ("b" * 64)
  $hashC = ("c" * 64)
  $shasums = @"
$hashA  node-v24.11.1-aix-ppc64.tar.gz
$hashB  node-v24.11.1-win-arm64.zip
$hashC  node-v24.11.1-win-x64.zip
$hashA  node-v24.11.1-darwin-arm64.tar.gz
"@
  $picked = Select-KikoNodeZip $shasums
  Check "Select-KikoNodeZip picks win-x64 zip" ($picked -eq "node-v24.11.1-win-x64.zip") "got '$picked'"
  Check "Get-KikoSha256For finds matching line" ((Get-KikoSha256For $shasums $picked) -eq $hashC)
  Check "Get-KikoSha256For missing returns null" ($null -eq (Get-KikoSha256For $shasums "node-v24.11.1-linux-x64.tar.xz"))
  Check "Select-KikoNodeZip no match returns null" ($null -eq (Select-KikoNodeZip "nothing here"))

  # 4. kiko.env parsing and UTF-8 writing
  $scratch = Join-Path $base "scratch-test"
  New-Item -ItemType Directory -Force -Path $scratch | Out-Null
  $envFile = Join-Path $scratch "kiko.env"
  $envContent = "KIKO_PORT=8787`r`nKIKO_APP_URL=https://app.kiko.works`r`nKIKO_NODE=C:\Users\Some One\.kiko\node\node.exe`r`n"
  Write-KikoTextFile $envFile $envContent
  $bytes = [IO.File]::ReadAllBytes($envFile)
  Check "Write-KikoTextFile writes no BOM" (-not ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF))
  $parsed = Read-KikoEnvFile $envFile
  Check "env parse port" ($parsed["KIKO_PORT"] -eq "8787")
  Check "env parse app" ($parsed["KIKO_APP_URL"] -eq "https://app.kiko.works")
  Check "env parse node path with spaces" ($parsed["KIKO_NODE"] -eq 'C:\Users\Some One\.kiko\node\node.exe')
  $quotedEnv = Join-Path $scratch "quoted.env"
  Write-KikoTextFile $quotedEnv "# comment`r`n`r`nKIKO_PORT='8788'`r`nKIKO_APP_URL=`"https://a.test/?x=1`"`r`nBADLINE`r`n"
  $parsedQuoted = Read-KikoEnvFile $quotedEnv
  Check "env parse single quotes" ($parsedQuoted["KIKO_PORT"] -eq "8788")
  Check "env parse double quotes with equals" ($parsedQuoted["KIKO_APP_URL"] -eq "https://a.test/?x=1")
  Check "env parse ignores malformed line" ($parsedQuoted.Count -eq 2)
  $bomFile = Join-Path $scratch "bom.ps1"
  Write-KikoTextFile $bomFile "Write-Host 'ok'" $true
  $bomBytes = [IO.File]::ReadAllBytes($bomFile)
  Check "Write-KikoTextFile WithBom writes BOM" ($bomBytes.Length -ge 3 -and $bomBytes[0] -eq 0xEF -and $bomBytes[1] -eq 0xBB -and $bomBytes[2] -eq 0xBF)
  Check "Read-KikoEnvFile missing returns empty" ((Read-KikoEnvFile (Join-Path $scratch "nope.env")).Count -eq 0)

  # 5. Port test
  $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $busyPort = $listener.LocalEndpoint.Port
  Check "Test-KikoPortFree false while bound" (-not (Test-KikoPortFree $busyPort))
  $listener.Stop()
  Check "Test-KikoPortFree true after stop" (Test-KikoPortFree $busyPort)

  # 6. Same-file byte comparison
  $f1 = Join-Path $scratch "f1.txt"
  $f2 = Join-Path $scratch "f2.txt"
  $f3 = Join-Path $scratch "f3.txt"
  Write-KikoTextFile $f1 "same"
  Write-KikoTextFile $f2 "same"
  Write-KikoTextFile $f3 "diff!"
  Check "Test-KikoSameFile identical" (Test-KikoSameFile $f1 $f2)
  Check "Test-KikoSameFile different" (-not (Test-KikoSameFile $f1 $f3))
  Check "Test-KikoSameFile missing" (-not (Test-KikoSameFile $f1 (Join-Path $scratch "missing")))

  # 7. Installer swap (AppIntoPlace) with module reuse
  $home1 = Join-Path $scratch "home1"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $home1 "app/node_modules") | Out-Null
  Write-KikoTextFile (Get-TestPath $home1 "app/old.txt") "old"
  Write-KikoTextFile (Get-TestPath $home1 "app/node_modules/dep.js") "module"
  Write-KikoTextFile (Get-TestPath $home1 "app/old-only.txt") "oldonly"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $home1 "app.new") | Out-Null
  Write-KikoTextFile (Get-TestPath $home1 "app.new/new.txt") "new"
  Switch-KikoAppIntoPlace $home1 $true
  Check "install swap: new app in place" ((Test-Path (Get-TestPath $home1 "app/new.txt")) -and -not (Test-Path (Get-TestPath $home1 "app/old.txt")))
  Check "install swap: node_modules moved with reuse" (Test-Path (Get-TestPath $home1 "app/node_modules/dep.js"))
  Check "install swap: app.new gone" (-not (Test-Path (Get-TestPath $home1 "app.new")))
  Check "install swap: app.old removed" (-not (Test-Path (Get-TestPath $home1 "app.old")))
  $home2 = Join-Path $scratch "home2"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $home2 "app/node_modules") | Out-Null
  Write-KikoTextFile (Get-TestPath $home2 "app/node_modules/olddep.js") "olddep"
  Write-KikoTextFile (Get-TestPath $home2 "app/old.txt") "old"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $home2 "app.new/node_modules") | Out-Null
  Write-KikoTextFile (Get-TestPath $home2 "app.new/new.txt") "new"
  Write-KikoTextFile (Get-TestPath $home2 "app.new/node_modules/newdep.js") "newdep"
  Switch-KikoAppIntoPlace $home2 $false
  Check "install swap: fresh modules kept without reuse" (Test-Path (Get-TestPath $home2 "app/node_modules/newdep.js"))
  Check "install swap: old modules discarded" (-not (Test-Path (Get-TestPath $home2 "app/node_modules/olddep.js")))

  # A failed swap must put the reused node_modules back into the existing app.
  function Test-SwapFailure([string]$TestHome, [string]$BlockedSource) {
    New-Item -ItemType Directory -Force -Path (Get-TestPath $TestHome "app/node_modules") | Out-Null
    Write-KikoTextFile (Get-TestPath $TestHome "app/old.txt") "old"
    Write-KikoTextFile (Get-TestPath $TestHome "app/node_modules/dep.js") "module"
    New-Item -ItemType Directory -Force -Path (Get-TestPath $TestHome "app.new") | Out-Null
    Write-KikoTextFile (Get-TestPath $TestHome "app.new/new.txt") "new"
    $blocked = Get-TestPath $TestHome $BlockedSource
    $script:blockedMoveSource = $blocked
    function global:Move-Item {
      param([string]$LiteralPath, [string]$Destination, [Parameter(ValueFromRemainingArguments)]$Rest)
      if ($LiteralPath -eq $script:blockedMoveSource) { throw "simulated locked target" }
      Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination @Rest
    }
    $threw = $false
    try {
      Switch-KikoAppIntoPlace $TestHome $true -DelayMilliseconds 0
    } catch {
      $threw = $true
    } finally {
      Remove-Item -Path Function:\Move-Item -Force -ErrorAction SilentlyContinue
      $script:blockedMoveSource = $null
    }
    return $threw
  }
  $home3 = Join-Path $scratch "home3"
  $threw3 = Test-SwapFailure $home3 "app.new"
  Check "install swap failure throws" ($threw3 -eq $true)
  Check "install swap failure restores existing app" (Test-Path (Get-TestPath $home3 "app/old.txt"))
  Check "install swap failure returns reused node_modules to app" (Test-Path (Get-TestPath $home3 "app/node_modules/dep.js"))
  Check "install swap failure removes app.old" (-not (Test-Path (Get-TestPath $home3 "app.old")))
  $home4 = Join-Path $scratch "home4"
  $threw4 = Test-SwapFailure $home4 "app"
  Check "install swap failure moving old app throws" ($threw4 -eq $true)
  Check "install swap failure moving old app keeps existing app" (Test-Path (Get-TestPath $home4 "app/old.txt"))
  Check "install swap failure moving old app returns reused node_modules" (Test-Path (Get-TestPath $home4 "app/node_modules/dep.js"))

  $npmNodeDir = Join-Path $scratch "nodedir"
  $npmBinDir = Get-TestPath $npmNodeDir "node_modules/npm/bin"
  New-Item -ItemType Directory -Force -Path $npmBinDir | Out-Null
  $npmCliPath = Join-Path $npmBinDir "npm-cli.js"
  Write-KikoTextFile $npmCliPath "//npm"
  $foundNpm = Find-KikoNpmCli $npmNodeDir
  Check "Find-KikoNpmCli finds nested npm-cli" ($null -ne $foundNpm)
  Check "Find-KikoNpmCli returns candidate" (([string]$foundNpm -ne "") -and ([IO.Path]::GetFullPath([string]$foundNpm) -eq [IO.Path]::GetFullPath($npmCliPath))) "got '$foundNpm'"
  Check "Find-KikoNpmCli returns null when absent" ($null -eq (Find-KikoNpmCli (Join-Path $scratch "nonodedir")))

  # 8. Wrapper swap and rollback helpers
  $wh = Join-Path $scratch "wraphome1"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $wh "app/node_modules") | Out-Null
  New-Item -ItemType Directory -Force -Path (Get-TestPath $wh "app.next") | Out-Null
  Write-KikoTextFile (Get-TestPath $wh "app/old.txt") "old"
  Write-KikoTextFile (Get-TestPath $wh "app/node_modules/dep.js") "module"
  Write-KikoTextFile (Get-TestPath $wh "app.next/new.txt") "new"
  Write-KikoTextFile (Get-TestPath $wh "app.next/.ready") "2.0.0"
  Write-KikoTextFile (Get-TestPath $wh "app.next/.reuse-modules") ""
  $swapped = Switch-KikoAppNext $wh
  Check "wrapper swap returns true" ($swapped -eq $true)
  Check "wrapper swap: new app in place" ((Test-Path (Get-TestPath $wh "app/new.txt")) -and -not (Test-Path (Get-TestPath $wh "app/old.txt")))
  Check "wrapper swap: node_modules moved into new app" (Test-Path (Get-TestPath $wh "app/node_modules/dep.js"))
  Check "wrapper swap: markers removed" ((-not (Test-Path (Get-TestPath $wh "app/.ready"))) -and (-not (Test-Path (Get-TestPath $wh "app/.reuse-modules"))))
  Check "wrapper swap: app.old keeps old version without modules" ((Test-Path (Get-TestPath $wh "app.old/old.txt")) -and -not (Test-Path (Get-TestPath $wh "app.old/node_modules")))
  Check "wrapper swap: app.next gone" (-not (Test-Path (Get-TestPath $wh "app.next")))
  $restored = Restore-KikoPreviousApp $wh
  Check "wrapper rollback returns true" ($restored -eq $true)
  Check "wrapper rollback: old app restored" ((Test-Path (Get-TestPath $wh "app/old.txt")) -and -not (Test-Path (Get-TestPath $wh "app/new.txt")))
  Check "wrapper rollback: modules returned to restored app" (Test-Path (Get-TestPath $wh "app/node_modules/dep.js"))
  Check "wrapper rollback: app.failed has new version and no modules" ((Test-Path (Get-TestPath $wh "app.failed/new.txt")) -and -not (Test-Path (Get-TestPath $wh "app.failed/node_modules")))
  Check "wrapper rollback: app.old gone" (-not (Test-Path (Get-TestPath $wh "app.old")))
  Check "wrapper rollback without app.old returns false" (-not (Restore-KikoPreviousApp $wh))

  $wh2 = Join-Path $scratch "wraphome2"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $wh2 "app") | Out-Null
  New-Item -ItemType Directory -Force -Path (Get-TestPath $wh2 "app.next") | Out-Null
  Write-KikoTextFile (Get-TestPath $wh2 "app/old.txt") "old"
  Write-KikoTextFile (Get-TestPath $wh2 "app.next/new.txt") "new"
  Write-KikoTextFile (Get-TestPath $wh2 "app.next/.ready") "2.0.0"
  $swapped2 = Switch-KikoAppNext $wh2
  Check "wrapper swap without reuse-modules moves app" (($swapped2 -eq $true) -and (Test-Path (Get-TestPath $wh2 "app/new.txt")))
  Check "wrapper swap without reuse-modules keeps old node_modules in app.old" ((Test-Path (Get-TestPath $wh2 "app.old")) -and (-not (Test-Path (Get-TestPath $wh2 "app/node_modules"))))

  $wh3 = Join-Path $scratch "wraphome3"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $wh3 "app") | Out-Null
  New-Item -ItemType Directory -Force -Path (Get-TestPath $wh3 "app.next") | Out-Null
  Write-KikoTextFile (Get-TestPath $wh3 "app/old.txt") "old"
  Write-KikoTextFile (Get-TestPath $wh3 "app.next/new.txt") "new"
  Check "wrapper swap without .ready returns false and changes nothing" (((Switch-KikoAppNext $wh3) -eq $false) -and (Test-Path (Get-TestPath $wh3 "app/old.txt")) -and (Test-Path (Get-TestPath $wh3 "app.next/new.txt")))

  # A failed wrapper swap must leave the old app runnable, with its node_modules, whichever move failed.
  function Test-WrapperSwapFailure([string]$TestHome, [string]$BlockedSource) {
    New-Item -ItemType Directory -Force -Path (Get-TestPath $TestHome "app/node_modules") | Out-Null
    New-Item -ItemType Directory -Force -Path (Get-TestPath $TestHome "app.next") | Out-Null
    Write-KikoTextFile (Get-TestPath $TestHome "app/old.txt") "old"
    Write-KikoTextFile (Get-TestPath $TestHome "app/node_modules/dep.js") "module"
    Write-KikoTextFile (Get-TestPath $TestHome "app.next/new.txt") "new"
    Write-KikoTextFile (Get-TestPath $TestHome "app.next/.ready") "2.0.0"
    Write-KikoTextFile (Get-TestPath $TestHome "app.next/.reuse-modules") ""
    $script:blockedMoveSource = Get-TestPath $TestHome $BlockedSource
    # A plain function: -ErrorAction and other extra arguments land in $args and are ignored.
    function global:Move-Item {
      param([string]$LiteralPath, [string]$Destination)
      if ($LiteralPath -eq $script:blockedMoveSource) { throw "simulated locked target" }
      Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
    }
    try {
      return (Switch-KikoAppNext $TestHome -DelayMilliseconds 0)
    } finally {
      Remove-Item -Path Function:\Move-Item -Force -ErrorAction SilentlyContinue
      $script:blockedMoveSource = $null
    }
  }
  foreach ($blockedSource in @("app", "app.next")) {
    $wfh = Join-Path $scratch "wrapfail-$blockedSource"
    $result = Test-WrapperSwapFailure $wfh $blockedSource
    Check "wrapper swap failure moving $blockedSource returns false" ($result -eq $false)
    Check "wrapper swap failure moving $blockedSource keeps the old app" (Test-Path (Get-TestPath $wfh "app/old.txt"))
    Check "wrapper swap failure moving $blockedSource returns node_modules to the old app" (Test-Path (Get-TestPath $wfh "app/node_modules/dep.js"))
  }

  # Move-KikoItem retries a locked move and gives up after ten tries.
  $moveDir = Join-Path $scratch "move-retry"
  New-Item -ItemType Directory -Force -Path $moveDir | Out-Null
  $moveSrc = Join-Path $moveDir "src.txt"
  $moveDst = Join-Path $moveDir "dst.txt"
  Write-KikoTextFile $moveSrc "content"
  $script:moveAttempts = 0
  function global:Move-Item {
    param([string]$LiteralPath, [string]$Destination)
    $script:moveAttempts++
    if ($script:moveAttempts -lt 3) { throw "simulated lock" }
    Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
  }
  $moveError = $null
  try {
    Move-KikoItem -LiteralPath $moveSrc -Destination $moveDst -DelayMilliseconds 0
  } catch {
    $moveError = $_
  } finally {
    Remove-Item -Path Function:\Move-Item -Force -ErrorAction SilentlyContinue
  }
  Check "Move-KikoItem retries until the move succeeds" (($null -eq $moveError) -and (Test-Path -LiteralPath $moveDst)) "error: $moveError"
  Check "Move-KikoItem made three attempts" ($script:moveAttempts -eq 3) "attempts $script:moveAttempts"

  $moveSrc2 = Join-Path $moveDir "src2.txt"
  Write-KikoTextFile $moveSrc2 "content"
  $script:moveAttempts = 0
  function global:Move-Item {
    param([string]$LiteralPath, [string]$Destination)
    $script:moveAttempts++
    throw "simulated lock"
  }
  $moveThrew = $false
  try {
    Move-KikoItem -LiteralPath $moveSrc2 -Destination (Join-Path $moveDir "dst2.txt") -DelayMilliseconds 0
  } catch {
    $moveThrew = $true
  } finally {
    Remove-Item -Path Function:\Move-Item -Force -ErrorAction SilentlyContinue
  }
  Check "Move-KikoItem rethrows after ten attempts" ($moveThrew -and ($script:moveAttempts -eq 10)) "threw $moveThrew, attempts $script:moveAttempts"

  # Get-KikoRestartDelay backs off to 60 s and resets after a run of 60 s or more.
  $delays = @()
  $previousDelay = 0
  foreach ($step in 1..6) {
    $previousDelay = Get-KikoRestartDelay -Previous $previousDelay -RanSeconds 5
    $delays += $previousDelay
  }
  Check "restart delay sequence is 5,10,20,40,60,60" (($delays -join ",") -eq "5,10,20,40,60,60") "got '$($delays -join ",")'"
  Check "restart delay resets after a 60 s run" ((Get-KikoRestartDelay -Previous 60 -RanSeconds 60) -eq 5)
  Check "restart delay keeps backing off after a 59.9 s run" ((Get-KikoRestartDelay -Previous 40 -RanSeconds 59.9) -eq 60)

  # 9. The wrapper's start loop: exit 0 after an update keeps the new app; a non-zero exit rolls back.
  # Swap the runner call for a stub that returns exit codes from a file, so the wrapper's own update logic runs
  # without cmd.exe or a real Node process and works on every platform.
  function New-WrapperStub([string]$OutPath) {
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($wrapperText, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) { throw "wrapper parse errors" }
    $defs = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
    $runner = @($defs | Where-Object { $_.Name -eq "Invoke-KikoRunnerOnce" })
    if ($runner.Count -ne 1) { throw "Invoke-KikoRunnerOnce not found exactly once" }
$stub = @'
function Invoke-KikoRunnerOnce {
  param([string]$KikoNode, [string]$AppDir, [string]$LogFile)
  $runsDir = Split-Path -Parent $AppDir
  Add-Content -LiteralPath (Join-Path $runsDir "test-runs.txt") -Value ([string]$AppDir)
  $sequencePath = Join-Path $runsDir "test-exit-codes.txt"
  $lines = @([IO.File]::ReadAllLines($sequencePath))
  if ($lines.Count -eq 0) { return 0 }
  $next = [int]$lines[0]
  $remaining = @()
  for ($i = 1; $i -lt $lines.Count; $i++) { $remaining += [string]$lines[$i] }
  [IO.File]::WriteAllLines($sequencePath, [string[]]$remaining)
  return $next
}
'@
    $start = $runner[0].Extent.StartOffset
    $end = $runner[0].Extent.EndOffset
    $updated = $wrapperText.Substring(0, $start) + $stub + $wrapperText.Substring($end)
    Write-TestText $OutPath $updated $true
  }

  function New-UpdateHome([string]$TestHome, [bool]$ReuseModules) {
    New-Item -ItemType Directory -Force -Path (Get-TestPath $TestHome "app/node_modules") | Out-Null
    New-Item -ItemType Directory -Force -Path (Get-TestPath $TestHome "app.next") | Out-Null
    Write-KikoTextFile (Get-TestPath $TestHome "app/old.txt") "old"
    Write-KikoTextFile (Get-TestPath $TestHome "app/node_modules/dep.js") "module"
    Write-KikoTextFile (Get-TestPath $TestHome "app.next/new.txt") "new"
    Write-KikoTextFile (Get-TestPath $TestHome "app.next/.ready") "2.0.0"
    if ($ReuseModules) { Write-KikoTextFile (Get-TestPath $TestHome "app.next/.reuse-modules") "" }
  }

  function Invoke-WrapperStart([string]$TestHome, [int[]]$ExitCodes) {
    $binDir = Join-Path $TestHome "bin"
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $scriptPath = Join-Path $binDir "kiko.ps1"
    New-WrapperStub $scriptPath
    $codes = @()
    foreach ($code in $ExitCodes) { $codes += [string]$code }
    [IO.File]::WriteAllLines((Join-Path $TestHome "test-exit-codes.txt"), [string[]]$codes)
    $outFile = Join-Path $TestHome "test-stdout.txt"
    $errFile = Join-Path $TestHome "test-stderr.txt"
    $hostExe = (Get-Process -Id $PID).Path
    if (-not $hostExe) { $hostExe = "pwsh" }
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $exitCode = -1
    try {
      & $hostExe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $scriptPath start > $outFile 2> $errFile
      $exitCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $previous
    }
    $stderrText = ""
    if (Test-Path -LiteralPath $errFile -PathType Leaf) { $stderrText = [IO.File]::ReadAllText($errFile) }
    $runs = 0
    $runsPath = Join-Path $TestHome "test-runs.txt"
    if (Test-Path -LiteralPath $runsPath -PathType Leaf) {
      $runs = @([IO.File]::ReadAllLines($runsPath) | Where-Object { $_ -ne "" }).Count
    }
    return [pscustomobject]@{ ExitCode = $exitCode; Stderr = $stderrText; Runs = $runs }
  }

  $updateHome0 = Join-Path $scratch "update-exit0"
  New-UpdateHome $updateHome0 $true
  $result0 = Invoke-WrapperStart $updateHome0 @(0)
  Check "wrapper exits 0 after update exit 0" ($result0.ExitCode -eq 0) "got $($result0.ExitCode)"
  Check "wrapper exit 0 after swap keeps the new app" ((Test-Path (Get-TestPath $updateHome0 "app/new.txt")) -and -not (Test-Path (Get-TestPath $updateHome0 "app/old.txt")))
  Check "wrapper exit 0 after swap keeps reused modules in new app" (Test-Path (Get-TestPath $updateHome0 "app/node_modules/dep.js"))
  Check "wrapper exit 0 after swap does not roll back to app.failed" (-not (Test-Path (Get-TestPath $updateHome0 "app.failed")))
  Check "wrapper exit 0 after swap leaves old app in app.old without modules" ((Test-Path (Get-TestPath $updateHome0 "app.old/old.txt")) -and -not (Test-Path (Get-TestPath $updateHome0 "app.old/node_modules")))
  Check "wrapper exit 0 after swap runs the new app once" ($result0.Runs -eq 1) "runs $($result0.Runs)"

  $updateHome1 = Join-Path $scratch "update-exit1"
  New-UpdateHome $updateHome1 $true
  $result1 = Invoke-WrapperStart $updateHome1 @(1, 0)
  Check "wrapper non-zero exit after swap rolls back to previous app" ((Test-Path (Get-TestPath $updateHome1 "app/old.txt")) -and -not (Test-Path (Get-TestPath $updateHome1 "app/new.txt")))
  Check "wrapper rollback puts new version in app.failed without modules" ((Test-Path (Get-TestPath $updateHome1 "app.failed/new.txt")) -and -not (Test-Path (Get-TestPath $updateHome1 "app.failed/node_modules")))
  Check "wrapper rollback returns reused node_modules to previous app" ((Test-Path (Get-TestPath $updateHome1 "app/node_modules/dep.js")) -and -not (Test-Path (Get-TestPath $updateHome1 "app.old")))
  Check "wrapper rollback reports it went back" ($result1.Stderr.Contains("went back to the previous version")) "stderr: $($result1.Stderr)"
  Check "wrapper rollback restarts previous app and exits 0" (($result1.ExitCode -eq 0) -and ($result1.Runs -eq 2)) "exit $($result1.ExitCode), runs $($result1.Runs)"

  # A crash without an update restarts the server after the delay instead of exiting.
  $crashHome = Join-Path $scratch "crash-restart"
  New-Item -ItemType Directory -Force -Path (Get-TestPath $crashHome "app") | Out-Null
  Write-KikoTextFile (Get-TestPath $crashHome "app/old.txt") "app"
  $crashResult = Invoke-WrapperStart $crashHome @(1, 0)
  Check "wrapper restarts after a crash and exits 0 on the next clean stop" (($crashResult.ExitCode -eq 0) -and ($crashResult.Runs -eq 2)) "exit $($crashResult.ExitCode), runs $($crashResult.Runs)"
  Check "wrapper reports the crash and the restart delay" ($crashResult.Stderr.Contains("kiko: the server stopped (code 1); starting it again in 5 seconds")) "stderr: $($crashResult.Stderr)"

  # 9c. The wrapper's update command downloads the installer, runs it in-process, and reports failures.
  $updateHarnessTemplate = @'
$ErrorActionPreference = "Stop"
$env:KIKO_HOME = "__HOME__"
$env:KIKO_APP_URL = "https://example.test"
$env:KIKO_NO_SERVICE = $null
$taskMode = "__TASK__"
$downloadMode = "__DOWNLOAD__"
$markerPath = "__MARKER__"
$global:TestKikoTask = $null
if ($taskMode -eq "ours") {
  $taskHome = "__HOME__"
  $global:TestKikoTask = [pscustomobject]@{ Actions = @([pscustomobject]@{ Execute = "powershell.exe"; Arguments = ('-File "' + $taskHome + '\bin\kiko.ps1" start') }) }
}
function global:Invoke-RestMethod {
  param([string]$Uri)
  if ($downloadMode -eq "throw") { throw "simulated download failure" }
  if ($downloadMode -eq "throwscript") { return "throw 'simulated script failure'" }
  $lines = @(
    'if ($env:KIKO_NO_SERVICE -eq "1") { [IO.File]::WriteAllText("__MARKER__", "set") } else { [IO.File]::WriteAllText("__MARKER__", "unset") }'
  )
  return ($lines -join "`n")
}
& "__WRAPPER__" update
$code = $LASTEXITCODE
if ($null -eq $code) { $code = 0 }
exit $code
'@

  function Invoke-WrapperUpdate([string]$TestHome, [string]$TaskMode, [string]$DownloadMode) {
    $binDir = Join-Path $TestHome "bin"
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $wrapperFile = Join-Path $binDir "kiko.ps1"
    $updateWrapperText = $wrapperText.Replace('try { return Get-ScheduledTask -TaskName "Kiko" -ErrorAction SilentlyContinue } catch { return $null }', 'try { return $global:TestKikoTask } catch { return $null }')
    Write-TestText $wrapperFile $updateWrapperText $true
    $markerPath = Join-Path $TestHome "update-marker.txt"
    $safeMarker = $markerPath.Replace("'", "''")
    $harness = $updateHarnessTemplate.Replace("__HOME__", $TestHome).Replace("__TASK__", $TaskMode).Replace("__DOWNLOAD__", $DownloadMode).Replace("__MARKER__", $safeMarker).Replace("__WRAPPER__", $wrapperFile)
    $harnessPath = Join-Path $TestHome "update-harness.ps1"
    Write-TestText $harnessPath $harness $false
    $errFile = Join-Path $TestHome "update-stderr.txt"
    $hostExe = (Get-Process -Id $PID).Path
    if (-not $hostExe) { $hostExe = "pwsh" }
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $exitCode = -1
    try {
      & $hostExe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $harnessPath 2> $errFile
      $exitCode = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $previous
    }
    $stderrText = ""
    if (Test-Path -LiteralPath $errFile -PathType Leaf) { $stderrText = [IO.File]::ReadAllText($errFile) }
    $marker = ""
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) { $marker = [IO.File]::ReadAllText($markerPath) }
    return [pscustomobject]@{ ExitCode = $exitCode; Stderr = $stderrText; Marker = $marker }
  }

  $updateMissing = Join-Path $scratch "update-task-missing"
  $missingResult = Invoke-WrapperUpdate $updateMissing "missing" "ok"
  Check "update without a task sets KIKO_NO_SERVICE" (($missingResult.ExitCode -eq 0) -and ($missingResult.Marker -eq "set")) "exit $($missingResult.ExitCode), marker '$($missingResult.Marker)', stderr: $($missingResult.Stderr)"

  $updateOurs = Join-Path $scratch "update-task-ours"
  $oursResult = Invoke-WrapperUpdate $updateOurs "ours" "ok"
  Check "update with our task leaves KIKO_NO_SERVICE unset" (($oursResult.ExitCode -eq 0) -and ($oursResult.Marker -eq "unset")) "exit $($oursResult.ExitCode), marker '$($oursResult.Marker)', stderr: $($oursResult.Stderr)"

  $updateDownloadFail = Join-Path $scratch "update-download-fail"
  $downloadResult = Invoke-WrapperUpdate $updateDownloadFail "ours" "throw"
  Check "update download failure exits 1" ($downloadResult.ExitCode -eq 1) "exit $($downloadResult.ExitCode)"
  Check "update download failure reports the installer URL" ($downloadResult.Stderr.Contains("kiko: could not download the installer from https://example.test/install.ps1")) "stderr: $($downloadResult.Stderr)"

  $updateScriptFail = Join-Path $scratch "update-script-fail"
  $scriptResult = Invoke-WrapperUpdate $updateScriptFail "ours" "throwscript"
  Check "update exits non-zero when the installer script throws" ($scriptResult.ExitCode -ne 0) "exit $($scriptResult.ExitCode)"

  # 10. Relay state parsing
  $statusFile = Join-Path $scratch "relay-status.json"
  Write-KikoTextFile $statusFile '{"state":"connected","detail":null,"updatedAt":1}'
  Check "Read-KikoRelayState reads connected" ((Read-KikoRelayState $statusFile) -eq "connected")
  Write-KikoTextFile $statusFile '{ "state" : "replaced" }'
  Check "Read-KikoRelayState tolerates spaces" ((Read-KikoRelayState $statusFile) -eq "replaced")
  Check "Read-KikoRelayState missing returns empty" ((Read-KikoRelayState (Join-Path $scratch "none.json")) -eq "")

  # 11. Task ownership helpers (pure helpers; no task is registered or read)
  $taskText = 'powershell.exe -NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\Users\Some One\.kiko\bin\kiko.ps1" start'
  Check "task owned by same path (different case)" (Test-KikoTaskOwnedBy $taskText 'c:\users\some one\.kiko')
  Check "task not owned by other path" (-not (Test-KikoTaskOwnedBy $taskText 'C:\Users\Other\.kiko'))
  Check "task ownership empty text false" (-not (Test-KikoTaskOwnedBy "" 'C:\Users\Some One\.kiko'))
  $ourHome = 'C:\Users\Some One\.kiko'
  Check "task in sibling folder with same prefix not ours" (-not (Test-KikoTaskOwnedBy 'powershell.exe -File "C:\Users\Some One\.kiko2\bin\kiko.ps1" start' $ourHome))
  Check "task in sibling app folder with same prefix not ours" (-not (Test-KikoTaskOwnedBy 'node "C:\Users\Some One\.kiko2\app\kiko-selfhost.mjs" start' $ourHome))
  Check "task with bin kiko.ps1 is ours" (Test-KikoTaskOwnedBy 'powershell.exe -File "C:\Users\Some One\.kiko\bin\kiko.ps1" start' $ourHome)
  Check "task with bin kiko.cmd is ours" (Test-KikoTaskOwnedBy 'C:\Users\Some One\.kiko\bin\kiko.cmd start' $ourHome)
  Check "task with app kiko-selfhost.mjs is ours" (Test-KikoTaskOwnedBy 'node "C:\Users\Some One\.kiko\app\kiko-selfhost.mjs" start' $ourHome)
  $fakeTask = [pscustomobject]@{ Actions = @([pscustomobject]@{ Execute = "powershell.exe"; Arguments = '-File "C:\Users\Some One\.kiko\bin\kiko.ps1" start' }) }
  $actionText = Get-KikoTaskActionText $fakeTask
  Check "Get-KikoTaskActionText joins execute and arguments" ($actionText.Contains("powershell.exe") -and $actionText.Contains("kiko.ps1"))
  Check "Test-KikoTaskIsOurs true for own task" (Test-KikoTaskIsOurs $fakeTask 'C:\Users\Some One\.kiko')
  Check "Test-KikoTaskIsOurs false for null" (-not (Test-KikoTaskIsOurs $null 'C:\Users\Some One\.kiko'))

  # 11b. PID ownership decisions (the pid file is only trusted when it belongs to this install)
  $pidCommandLine = 'powershell.exe -NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "C:\Users\Some One\.kiko\bin\kiko.ps1" start'
  Check "Test-KikoPidIsOurs matches wrapper path" (Test-KikoPidIsOurs $pidCommandLine 'C:\Users\Some One\.kiko')
  Check "Test-KikoPidIsOurs matches another case" (Test-KikoPidIsOurs $pidCommandLine 'c:\users\some one\.kiko')
  Check "Test-KikoPidIsOurs rejects other home" (-not (Test-KikoPidIsOurs $pidCommandLine 'C:\Users\Other\.kiko'))
  Check "Test-KikoPidIsOurs rejects null command line" (-not (Test-KikoPidIsOurs $null 'C:\Users\Some One\.kiko'))
  Check "Test-KikoPidIsOurs rejects empty home" (-not (Test-KikoPidIsOurs $pidCommandLine ''))
  Check "Test-KikoPidIsOurs rejects sibling folder with same prefix" (-not (Test-KikoPidIsOurs 'powershell.exe -File "C:\Users\Some One\.kiko2\bin\kiko.ps1" start' $ourHome))
  Check "Test-KikoPidIsOurs rejects sibling app folder with same prefix" (-not (Test-KikoPidIsOurs 'node "C:\Users\Some One\.kiko2\app\kiko-selfhost.mjs" start' $ourHome))
  Check "Test-KikoPidIsOurs matches bin kiko.ps1" (Test-KikoPidIsOurs 'powershell.exe -File "C:\Users\Some One\.kiko\bin\kiko.ps1" start' $ourHome)
  Check "Test-KikoPidIsOurs matches bin kiko.cmd" (Test-KikoPidIsOurs 'C:\Users\Some One\.kiko\bin\kiko.cmd start' $ourHome)
  Check "Test-KikoPidIsOurs matches app kiko-selfhost.mjs" (Test-KikoPidIsOurs 'node "C:\Users\Some One\.kiko\app\kiko-selfhost.mjs" start' $ourHome)

  # 12. param([Parameter(ValueFromRemainingArguments)]$Rest) forwarding
  $argTest = Join-Path $base "argtest.ps1"
$argScript = @'
param([Parameter(ValueFromRemainingArguments)]$Rest)
$all = @($Rest)
Write-Output ($all.Count.ToString() + "|" + ($all -join ","))
'@
  Write-KikoTextFile $argTest $argScript
  $selfExe = (Get-Process -Id $PID).Path
  if (-not $selfExe) { $selfExe = "pwsh" }
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $argOut = & $selfExe -NoLogo -NoProfile -ExecutionPolicy Bypass -File $argTest pair --code abc --app https://x.test --name "My PC"
  } finally {
    $ErrorActionPreference = $previous
  }
  Check "ValueFromRemainingArguments captures all args" ($argOut.Trim() -eq "7|pair,--code,abc,--app,https://x.test,--name,My PC") "got '$argOut'"
} catch {
  $script:failures++
  Write-Host "FAIL unexpected error: $($_.Exception.Message)"
  Write-Host $_.ScriptStackTrace
} finally {
  if (Test-Path -LiteralPath $base) {
    Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Write-Host ""
Write-Host "passed $script:passes, failed $script:failures, skipped $script:skipped"
if ($script:failures -gt 0) { exit 1 }
exit 0
