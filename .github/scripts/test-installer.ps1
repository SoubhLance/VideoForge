# Tests the built installer: install, app, uninstall (in this order).
# Made for a throwaway GitHub runner. It installs VideoForge for the current user.
param([Parameter(Mandatory)][ValidateSet('install', 'app', 'uninstall')][string]$Step)
$ErrorActionPreference = 'Stop'

$root = Resolve-Path "$PSScriptRoot/../.."
$results = Join-Path $root 'test-results'
$package = Get-Content "$root/package.json" -Raw | ConvertFrom-Json
$appId = $package.build.appId
$shortcuts = @{
    'Start menu shortcut' = Join-Path ([Environment]::GetFolderPath('Programs')) 'VideoForge.lnk'
    'Desktop shortcut'    = Join-Path ([Environment]::GetFolderPath('Desktop')) 'VideoForge.lnk'
}

function Assert-That([bool]$Ok, [string]$What) {
    if (-not $Ok) { throw "FAILED: $What" }
    Write-Host "ok: $What"
}

function Get-InstalledApp {
    Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
        Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'VideoForge*' }
}

function Get-InstalledExe {
    # "C:\...\Uninstall VideoForge.exe" /currentuser
    Join-Path (Split-Path ((Get-InstalledApp).UninstallString -split '"')[1]) 'VideoForge.exe'
}

function Get-ElectronShortcut {
    Get-ChildItem ([Environment]::GetFolderPath('Programs')), ([Environment]::GetFolderPath('Desktop')) -Recurse -Filter '*Electron*.lnk'
}

function Test-Shortcut([string]$What, [string]$File, [string]$Exe) {
    Assert-That (Test-Path $File) "$What exists"
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($File)
    Assert-That ($link.TargetPath -eq $Exe) "$What opens $Exe"
    $item = (New-Object -ComObject Shell.Application).Namespace((Split-Path $File)).ParseName((Split-Path $File -Leaf))
    Assert-That ($item.ExtendedProperty('System.AppUserModel.ID') -eq $appId) "$What has the app ID $appId"
}

function Test-ExeDetails([string]$Exe) {
    $details = (Get-Item $Exe).VersionInfo
    foreach ($name in 'ProductName', 'FileDescription', 'InternalName', 'CompanyName') {
        Assert-That ($details.$name -eq 'VideoForge') "exe $name is VideoForge"
    }
    Assert-That ($details.OriginalFilename -eq 'VideoForge.exe') 'exe OriginalFilename is VideoForge.exe'
    Assert-That ($details.ProductVersion -like "$($package.version)*") "exe version is $($package.version)"

    Add-Type -AssemblyName System.Drawing
    $pictures = foreach ($file in $Exe, "$root\build\icon.ico") {
        $picture = [Drawing.Icon]::ExtractAssociatedIcon($file).ToBitmap()
        (0..($picture.Width * $picture.Height - 1) | ForEach-Object { $picture.GetPixel($_ % $picture.Width, [Math]::Floor($_ / $picture.Width)).ToArgb() }) -join ','
    }
    Assert-That ($pictures[0] -eq $pictures[1]) 'exe has the VideoForge icon'
}

function Install-App {
    Assert-That (-not (Get-InstalledApp)) 'VideoForge is not installed yet'
    $setup = Get-Item "$root\dist\VideoForge Setup $($package.version).exe"
    $run = Start-Process $setup.FullName -ArgumentList '/S', '/currentuser' -Wait -PassThru
    Assert-That ($run.ExitCode -eq 0) 'the installer ended without an error'

    $app = @(Get-InstalledApp)
    Assert-That ($app.Count -eq 1) 'Installed apps has one entry'
    Assert-That ($app[0].DisplayName -eq 'VideoForge') 'Installed apps says VideoForge'
    Assert-That ($app[0].DisplayVersion -eq $package.version) "Installed apps says version $($package.version)"
    $exe = Get-InstalledExe
    $icon = ($app[0].DisplayIcon -replace ',\d+$', '').Trim('"')
    Assert-That (($icon -eq $exe) -or ($icon -like "$(Split-Path $exe)\*.ico" -and (Test-Path $icon))) 'Installed apps uses the icon of VideoForge'

    Test-ExeDetails $exe
    foreach ($entry in $shortcuts.GetEnumerator()) { Test-Shortcut $entry.Key $entry.Value $exe }
    Assert-That (-not (Get-ElectronShortcut)) 'there is no Electron shortcut'
}

function Test-App {
    New-Item $results -ItemType Directory -Force | Out-Null
    $exe = Get-InstalledExe
    $tools = Join-Path (Split-Path $exe) 'resources\tools'
    $clip = Join-Path $results 'family tape.mpg'
    & "$tools\ffmpeg.exe" -v error -y -f lavfi -i 'testsrc2=s=352x288:r=25:d=6' -f lavfi -i 'sine=d=6:r=44100' -c:v mpeg2video -q:v 4 -c:a mp2 $clip
    Assert-That ($LASTEXITCODE -eq 0) 'the installed FFmpeg made a clip'
    Write-Host "Graphics cards: $((Get-CimInstance Win32_VideoController).Name -join ', ')"

    $node = (Get-Command node).Source
    $oldPath = $env:PATH
    try {
        $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
        Assert-That (-not (Get-Command ffmpeg, ffprobe -ErrorAction SilentlyContinue)) 'FFmpeg is not on PATH'
        & $node "$PSScriptRoot\test-app.js" $exe $clip $results
        Assert-That ($LASTEXITCODE -eq 0) 'the app passed its test'
    } finally { $env:PATH = $oldPath }

    $export = (Get-Content "$results\export.json" -Raw | ConvertFrom-Json).file
    $probe = & "$tools\ffprobe.exe" -v error -show_streams -show_format -of json $export | ConvertFrom-Json
    $video = $probe.streams | Where-Object codec_type -eq 'video'
    Assert-That ($video.codec_name -eq 'h264' -and $video.height -eq 288) "the export is H.264, $($video.width) x $($video.height)"
    Assert-That (@($probe.streams | Where-Object codec_type -eq 'audio').Count -eq 1) 'the export has sound'
    Assert-That ([Math]::Abs([double]::Parse($probe.format.duration, [Globalization.CultureInfo]::InvariantCulture) - 6) -lt 0.3) "the export lasts $($probe.format.duration) seconds"
    & "$tools\ffmpeg.exe" -v error -xerror -i $export -f null -
    Assert-That ($LASTEXITCODE -eq 0) 'every frame of the export can be read'

    # The first run must not change them
    foreach ($entry in $shortcuts.GetEnumerator()) { Test-Shortcut $entry.Key $entry.Value $exe }
    Assert-That (-not (Get-ElectronShortcut)) 'there is still no Electron shortcut'
}

function Uninstall-App {
    $exe = Get-InstalledExe
    $export = (Get-Content "$results\export.json" -Raw | ConvertFrom-Json).file
    $before = (Get-FileHash $export).Hash
    $parts = (Get-InstalledApp).QuietUninstallString -split '"'
    Start-Process $parts[1] -ArgumentList $parts[2].Trim() -Wait
    # The uninstaller goes on in a copy of itself
    for ($i = 0; $i -lt 60 -and ((Test-Path (Split-Path $exe)) -or (Get-InstalledApp)); $i++) { Start-Sleep 1 }

    Assert-That (-not (Test-Path (Split-Path $exe))) 'the app folder is gone'
    Assert-That (-not (Get-InstalledApp)) 'the Installed apps entry is gone'
    foreach ($entry in $shortcuts.GetEnumerator()) { Assert-That (-not (Test-Path $entry.Value)) "$($entry.Key) is gone" }
    Assert-That ((Test-Path $export) -and (Get-FileHash $export).Hash -eq $before) "the export is still there: $export"
}

switch ($Step) {
    'install' { Install-App }
    'app' { Test-App }
    'uninstall' { Uninstall-App }
}
