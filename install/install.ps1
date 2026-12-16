<#
    Watch Party installer for Windows.

    Run it with:

        irm https://raw.githubusercontent.com/brentvblake/watchwithfriends/master/install/install.ps1 | iex

    It downloads the latest release, checks it against the SHA-256 published
    alongside it, puts it in your own user folder, and makes a Start Menu
    shortcut. No administrator rights, nothing added to PATH, nothing that
    touches other users.

    To remove it: delete the folder it names at the end, and the shortcut.
#>

$ErrorActionPreference = 'Stop'

$Repo    = 'brentvblake/watchwithfriends'
$Asset   = 'watch-party-windows.exe'
$AppName = 'Watch Party'
$Target  = Join-Path $env:LOCALAPPDATA 'WatchParty'

function Write-Step($Text) { Write-Host "  $Text" -ForegroundColor Cyan }
function Write-Done($Text) { Write-Host "  $Text" -ForegroundColor Green }

Write-Host ''
Write-Host "Installing $AppName" -ForegroundColor White
Write-Host ''

# --- which release? -------------------------------------------------------

Write-Step 'Looking up the latest release...'

$Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" `
                             -Headers @{ 'User-Agent' = 'watch-party-installer' }

$Version = $Release.tag_name
Write-Done "Found $Version"

$Binary   = $Release.assets | Where-Object { $_.name -eq $Asset }
$Checksum = $Release.assets | Where-Object { $_.name -eq "$Asset.sha256" }

if (-not $Binary)   { throw "That release has no $Asset." }
if (-not $Checksum) { throw "That release publishes no checksum for $Asset, so it cannot be verified." }

# --- download -------------------------------------------------------------

New-Item -ItemType Directory -Force -Path $Target | Out-Null

$Temp = Join-Path $Target "$Asset.download"
$Final = Join-Path $Target $Asset

Write-Step "Downloading $([math]::Round($Binary.size / 1MB, 1)) MB..."
Invoke-WebRequest -Uri $Binary.browser_download_url -OutFile $Temp -UseBasicParsing

# --- verify before installing --------------------------------------------
#
# A download that was cut short should fail here rather than leave behind
# something that will not start.

Write-Step 'Checking it against the published checksum...'

$Expected = (Invoke-RestMethod -Uri $Checksum.browser_download_url `
                               -Headers @{ 'User-Agent' = 'watch-party-installer' }).Split(' ')[0].Trim()
$Actual = (Get-FileHash -Path $Temp -Algorithm SHA256).Hash

if ($Actual -ine $Expected) {
    Remove-Item $Temp -Force
    throw "The download does not match its published checksum, so it was not installed. Try again."
}

Write-Done 'Checksum matches'

# The app replaces itself when it updates, so a running copy may hold the
# old file open. Moving it aside is what Windows allows; overwriting is not.
if (Test-Path $Final) {
    $Old = "$Final.old"
    Remove-Item $Old -Force -ErrorAction SilentlyContinue
    Move-Item $Final $Old -Force
}

Move-Item $Temp $Final -Force

# --- shortcut -------------------------------------------------------------

$StartMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$Shortcut  = Join-Path $StartMenu "$AppName.lnk"

$Shell = New-Object -ComObject WScript.Shell
$Link = $Shell.CreateShortcut($Shortcut)
$Link.TargetPath = $Final
$Link.WorkingDirectory = $Target
$Link.Description = 'Watch videos together, in sync'
$Link.Save()

Write-Done "Added to the Start Menu as `"$AppName`""

# --- done -----------------------------------------------------------------

Write-Host ''
Write-Host "Installed $Version to $Target" -ForegroundColor White
Write-Host ''
Write-Host '  Open it from the Start Menu. Your browser appears by itself.' -ForegroundColor Gray
Write-Host '  Type the same room name as your friend and press Open room.' -ForegroundColor Gray
Write-Host ''
Write-Host '  It updates itself from then on - no need to run this again.' -ForegroundColor Gray
Write-Host ''

$Answer = Read-Host '  Start it now? [Y/n]'
if ($Answer -eq '' -or $Answer -match '^[Yy]') {
    Start-Process -FilePath $Final -WorkingDirectory $Target
}
