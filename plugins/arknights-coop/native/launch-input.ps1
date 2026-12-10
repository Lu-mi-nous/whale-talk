param(
    [Parameter(Mandatory)][string]$Worker,
    [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$Sha256,
    [Parameter(Mandatory)][ValidatePattern('^qqb-arknights-[a-f0-9]{32}$')][string]$PipeName,
    [Parameter(Mandatory)][int]$ServerPid,
    [switch]$KeepOpen
)

$ErrorActionPreference = 'Stop'
$digest = [Security.Cryptography.SHA256]::Create()
$inputFile = [IO.File]::OpenRead($Worker)
try { $actualHash = [BitConverter]::ToString($digest.ComputeHash($inputFile)).Replace('-', '') }
finally {
    $inputFile.Dispose()
    $digest.Dispose()
}
if ($actualHash -ne $Sha256) { throw 'Native worker checksum mismatch' }
$options = [Diagnostics.ProcessStartInfo]::new()
$options.FileName = $Worker
$options.Arguments = "$PipeName $ServerPid"
if ($KeepOpen) { $options.Arguments += ' --keep-open' }
$options.UseShellExecute = $true
$options.Verb = 'runas'
$options.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
$workerProcess = [Diagnostics.Process]::Start($options)
if (-not $workerProcess) { throw 'Windows did not start the worker' }
$workerProcess.Id
