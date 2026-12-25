# v1.0 saved exports in outputs\ inside its install folder, and its uninstaller deletes
# that whole folder. The installer runs this first. It moves the exports out and never
# overwrites a file. Any exit code except 0 stops the installation.
param(
    [Parameter(Mandatory)][string]$OldFolder,
    [Parameter(Mandatory)][string]$ExportFolder,
    [Parameter(Mandatory)][string]$InstallFolder
)
$ErrorActionPreference = 'Stop'

# Lists each folder by itself: -Recurse skips linked folders, but the uninstaller does not
function Get-Exports([string]$Folder, [string]$SubFolder = '') {
    foreach ($item in Get-ChildItem -LiteralPath $Folder -Force) {
        if ($item.PSIsContainer) { Get-Exports (Join-Path $Folder $item.Name) "$SubFolder\$($item.Name)" }
        else { @{ Path = Join-Path $Folder $item.Name; Name = $item.Name; SubFolder = $SubFolder } }
    }
}

function Test-Inside([string]$Path, [string]$Folder) {
    "$Path\".StartsWith($Folder.Trim('"\') + '\', 'OrdinalIgnoreCase')
}

try {
    $outputs = Join-Path $OldFolder 'outputs'
    $exports = @(Get-Exports $outputs)
    if (-not $exports.Count) { exit 0 }

    # An uninstaller would delete them there too
    if ((Test-Inside $ExportFolder $OldFolder) -or (Test-Inside $ExportFolder $InstallFolder)) {
        throw "$ExportFolder is inside the install folder"
    }
    # It could still be writing an export
    $running = Get-CimInstance Win32_Process -Filter "Name = 'VideoForge.exe' OR Name = 'ffmpeg.exe'" |
        Where-Object { $_.ExecutablePath -and (Test-Inside $_.ExecutablePath $OldFolder) }
    if ($running) { throw 'VideoForge is still running' }

    foreach ($export in $exports) {
        $folder = $ExportFolder + $export.SubFolder
        if (-not (Test-Path -LiteralPath $folder)) { New-Item $folder -ItemType Directory -Force | Out-Null }
        $dot = $export.Name.LastIndexOf('.')
        if ($dot -lt 1) { $dot = $export.Name.Length }
        $target = Join-Path $folder $export.Name
        for ($n = 1; Test-Path -LiteralPath $target; $n++) {
            $target = Join-Path $folder ($export.Name.Substring(0, $dot) + "_$n" + $export.Name.Substring($dot))
        }
        Move-Item -LiteralPath $export.Path -Destination $target # fails if the target exists
        Write-Output "Moved $($export.Path) to $target"
    }
    if (@(Get-Exports $outputs).Count) { throw 'some files are still there' }
    exit 0
} catch {
    Write-Output "Could not move the exports: $_"
    exit 1
}
