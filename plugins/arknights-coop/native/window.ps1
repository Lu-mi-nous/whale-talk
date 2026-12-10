param([ValidateSet('probe', 'capture', 'recognize')][string]$Action = 'probe')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$targets = @(Get-Process -Name Arknights -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })

if ($targets.Count -ne 1) {
    $status = if ($targets.Count -eq 0) { 'window-missing' } else { 'multiple-windows' }
    @{ status = $status } | ConvertTo-Json -Compress
    exit 0
}

$game = $targets[0]
Add-Type -Path (Join-Path $PSScriptRoot 'WindowCapture.cs') -ReferencedAssemblies 'System.Drawing'
$identity = [ArknightsWindow]::ReadProcessPath($game.Id)
$expectedTitle = -join @(0x660e, 0x65e5, 0x65b9, 0x821f | ForEach-Object { [char]$_ })
$knownPath = $identity -and [IO.Path]::GetFileName($identity) -eq 'Arknights.exe' -and
    (Test-Path -LiteralPath (Join-Path ([IO.Path]::GetDirectoryName($identity)) 'Arknights_Data') -PathType Container)
# Reading foreground pixels does not require opening a privileged game process.
if (($identity -and -not $knownPath) -or $game.MainWindowTitle -ne $expectedTitle) {
    @{ status = 'unrecognized-window' } | ConvertTo-Json -Compress
    exit 0
}

if (-not [ArknightsWindow]::CanCapture($game.MainWindowHandle, $game.Id)) {
    @{ status = 'not-visible' } | ConvertTo-Json -Compress
    exit 0
}

$foreground = [ArknightsWindow]::IsForeground($game.MainWindowHandle, $game.Id)
$reply = @{
    status = $(if ($foreground) { 'foreground' } else { 'background' })
    identity = $(if ($knownPath) { 'image-path' } else { 'name-title' })
}
if ($Action -eq 'probe') {
    $gameIntegrity = [ArknightsWindow]::ReadIntegrityLevel($game.Id)
    $workerIntegrity = [ArknightsWindow]::ReadIntegrityLevel($PID)
    $reply.input = if ($gameIntegrity -lt 0 -or $workerIntegrity -lt 0) { 'unknown' }
        elseif ($gameIntegrity -gt $workerIntegrity) { 'higher-integrity' }
        else { 'same-or-lower-integrity' }
}
if ($Action -ne 'probe') {
    try {
        $jpeg = [ArknightsWindow]::ReadJpeg($game.MainWindowHandle, $game.Id)
        if ($Action -eq 'capture') {
            $reply.jpeg = $jpeg
        } else {
            . (Join-Path $PSScriptRoot 'read-ocr.ps1')
            $reply.text = Read-ArknightsText ([Convert]::FromBase64String($jpeg))
        }
    } catch {
        $errorMessage = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
        $reply.status = if ($errorMessage -eq 'foreground-needed') { $errorMessage } elseif ($jpeg) { 'ocr-unavailable' } else { 'capture-unavailable' }
    }
}
$reply | ConvertTo-Json -Compress
