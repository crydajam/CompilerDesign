# Runs Strata without installing it, on Windows (PowerShell 5.1 or newer).
#
#   .\run.ps1                              the terminal app
#   .\run.ps1 run examples\tour.strata     any other command of bin/strata.js
#
# It uses the Node.js you have if it is new enough. If not, it downloads the
# official one, checks it, and unpacks a single file. Everything goes into one
# private temporary folder that is deleted on exit. It uses no package manager
# and no administrator rights, and changes no settings.
#
# $env:STRATA_REF = 'branch'         run the source of a branch instead of a release
# $env:STRATA_RUNTIME = 'portable'   ignore the installed Node.js

# Everything is in a script block, so that `irm ... | iex` leaves nothing behind in your session.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads many times slower
  $repo = 'crydajam/CompilerDesign'
  $ref = if ($env:STRATA_REF) { $env:STRATA_REF } else { 'main' }
  $need = 22
  # tools/release.js fills these in. A released launcher runs exactly one version.
  $release = ''
  $releaseUrl = ''
  $releaseSum = ''
  $temp = [IO.Path]::GetTempPath()
  $folder = $null; $app = $null; $node = $null; $code = 0
  $oldNote = $env:STRATA_NOTE
  $oldTls = [Net.ServicePointManager]::SecurityProtocol

  function Get-File($url, $file) { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file }
  # The only place that deletes a folder. It accepts nothing but a folder of ours:
  # named strata.<12 hex digits> and marked with the file we put in it.
  function Remove-Ours($path) {
    if (-not $path -or (Split-Path $path -Leaf) -notmatch '^strata\.[0-9a-f]{12}$') { return }
    if (-not (Test-Path -LiteralPath (Join-Path $path 'strata.pid'))) { return }
    [IO.Directory]::Delete($path, $true)
  }
  # Unpacks the entries that match, without the first folder of their path.
  function Expand-Entries($zip, $to, $pattern) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
      foreach ($entry in $archive.Entries) {
        $path = $entry.FullName -replace '^[^/]+/', ''
        if ($path -notmatch $pattern -or $path.EndsWith('/') -or $path -match '(^|/)\.\.(/|$)') { continue }
        $target = Join-Path $to $path
        [void][IO.Directory]::CreateDirectory((Split-Path $target))
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
      }
    } finally { $archive.Dispose() }
  }

  try {
    [Net.ServicePointManager]::SecurityProtocol = $oldTls -bor [Net.SecurityProtocolType]::Tls12
    # Folders left by a run whose window was closed before it could clean up.
    foreach ($old in Get-ChildItem $temp -Directory -Filter 'strata.*' -ErrorAction SilentlyContinue) {
      # Leave it if anything is odd: a leftover folder must never stop a new run.
      try {
        $owner = 0
        if (-not [int]::TryParse("$(Get-Content (Join-Path $old.FullName 'strata.pid') -ErrorAction Stop)", [ref]$owner)) { continue }
        if (-not (Get-Process -Id $owner -ErrorAction SilentlyContinue)) { Remove-Ours $old.FullName }
      } catch { }
    }

    if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'bin/strata.js'))) { $app = Join-Path $PSScriptRoot 'bin/strata.js' }
    $installed = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($installed -and $env:STRATA_RUNTIME -ne 'portable') {
      if ("$(& $installed.Source --version)" -match '^v(\d+)' -and [int]$Matches[1] -ge $need) { $node = $installed.Source }
    }
    if (-not $app -or -not $node) {
      $folder = Join-Path $temp ('strata.' + [guid]::NewGuid().ToString('N').Substring(0, 12))
      [void](New-Item -ItemType Directory $folder)
      Set-Content (Join-Path $folder 'strata.pid') $PID
    }

    if ($node) { $note = 'Running on the Node.js you have installed.' } else {
      if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'this script is for Windows; use run.sh here' }
      $arch = if ("$env:PROCESSOR_ARCHITECTURE $env:PROCESSOR_ARCHITEW6432" -match 'ARM64') { 'arm64' } else { 'x64' }
      $dist = 'https://nodejs.org/dist/latest-v24.x'
      $sums = Join-Path $folder 'sums'
      Get-File "$dist/SHASUMS256.txt" $sums
      $entry = Select-String -Path $sums -Pattern "^(\w+)\s+(node-v[\d.]+-win-$arch\.zip)$" | Select-Object -First 1
      if (-not $entry) { throw "there is no portable Node.js for Windows $arch; install Node.js $need or newer" }
      $want = $entry.Matches[0].Groups[1].Value; $file = $entry.Matches[0].Groups[2].Value
      Write-Host "strata: no Node.js $need or newer here, so fetching $($file -replace '\.zip$', '') for this run (about 36 MB)"
      $zip = Join-Path $folder 'node.zip'
      Get-File "$dist/$file" $zip
      if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $want) { throw 'the Node.js download does not match its checksum' }
      # Only the program itself: no npm or manuals.
      Expand-Entries $zip $folder '^node\.exe$'
      [IO.File]::Delete($zip)
      $node = Join-Path $folder 'node.exe'
      $note = 'Running on a portable Node.js.'
    }

    if (-not $app -and $release -and -not $env:STRATA_REF) {
      $app = Join-Path $folder 'strata.mjs'
      try { Get-File $releaseUrl $app } catch {
        [IO.File]::Delete($app) # part of a download that was cut off
        # A private repository answers "not found". The GitHub CLI knows who you are.
        if (Get-Command gh -ErrorAction SilentlyContinue) { gh release download $release -R $repo -p strata.mjs -O $app --clobber }
        if (-not (Test-Path $app)) { throw "cannot download Strata $release. If $repo is private, install the GitHub CLI and run 'gh auth login'" }
      }
      if ((Get-FileHash $app -Algorithm SHA256).Hash -ne $releaseSum) { throw 'the Strata download does not match its checksum' }
      $note = "Strata $release. $note"
    }
    if (-not $app) {
      $zip = Join-Path $folder 'src.zip'
      try { Get-File "https://codeload.github.com/$repo/zip/$ref" $zip } catch {
        # A private repository answers "not found". The GitHub CLI knows who you are.
        $token = if (Get-Command gh -ErrorAction SilentlyContinue) { gh auth token }
        if (-not $token) { throw "cannot download $repo ($ref). If it is private, install the GitHub CLI and run 'gh auth login'" }
        Invoke-WebRequest -UseBasicParsing -Uri "https://api.github.com/repos/$repo/zipball/$ref" -Headers @{ Authorization = "Bearer $token" } -OutFile $zip
      }
      $app = Join-Path $folder 'app/bin/strata.js'
      Expand-Entries $zip (Join-Path $folder 'app') '^(bin|src|tui|examples)/|^package\.json$'
    }
    $env:STRATA_NOTE = if ($folder) { "$note Everything downloaded is in $folder, which is deleted when you quit." } else { "$note Nothing was downloaded." }

    $rest = @(if ($args.Count) { $args } else { 'tui' }) # @() keeps a single word from being split into letters
    & $node $app @rest
    $code = $LASTEXITCODE
  } catch {
    Write-Host "strata: $($_.Exception.Message)" -ForegroundColor Red
    $code = 1
  } finally {
    # Windows can hold on to node.exe for a moment after it ends.
    foreach ($try in 1..10) { try { Remove-Ours $folder; break } catch { Start-Sleep -Milliseconds 200 } }
    if ($folder -and (Test-Path $folder)) { Write-Host "strata: could not delete $folder; the next run will" }
    $env:STRATA_NOTE = $oldNote
    [Net.ServicePointManager]::SecurityProtocol = $oldTls
  }
  # Only a script file may end the process; with `iex` that would close your window.
  $global:LASTEXITCODE = $code
  if ($PSCommandPath) { exit $code }
} @args
