$ErrorActionPreference = 'Stop'
$encoding = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $encoding
[Console]::OutputEncoding = $encoding
. (Join-Path $PSScriptRoot 'read-ocr.ps1')
function Read-Crops([byte[]]$bytes, $crops) {
    $regions = [Collections.Generic.List[int]]::new()
    foreach ($crop in $crops) {
        $mask = [Array]::IndexOf(@('gold', 'dark', 'orange', 'white', 'score', 'price', 'gray'), [string]$crop.mask)
        if ($crop.id -notmatch '^[a-zA-Z0-9-]{1,24}$' -or $mask -lt 0) { throw 'Invalid OCR region' }
        $regions.AddRange([int[]]@($crop.x, $crop.y, $crop.width, $crop.height, $mask))
    }
    $panel = [ArknightsNumbers]::Render($bytes, $regions.ToArray())
    $numbers = Read-ArknightsText $panel -Layout
    $matched = @{}
    foreach ($group in ($numbers.lines.words | Where-Object { $_.x -ge 150 } |
        Group-Object { [Math]::Floor(($_.y + $_.height / 2) / 60) })) {
        $row = [int]$group.Name
        if ($row -lt 0 -or $row -ge $crops.Count) { continue }
        if ($crops[$row].mask -eq 'orange') {
            $matched[[string]$crops[$row].id] = -join ($group.Group | Sort-Object { $_.x } | ForEach-Object { $_.text })
        } elseif ($group.Count -eq 1 -and $group.Group[0].text -match '^\d{1,3}$') {
            $matched[[string]$crops[$row].id] = $group.Group[0].text
        } elseif ($group.Count -eq 1 -and $crops[$row].mask -eq 'price' -and $group.Group[0].text -match '^[Oo〇]$') {
            $matched[[string]$crops[$row].id] = '0'
        }
    }
    if (-not $matched.ContainsKey('money')) {
        $money = $crops | Where-Object { $_.id -eq 'money' -and $_.mask -eq 'gold' } | Select-Object -First 1
        if ($money -and [ArknightsNumbers]::ReadsZero($bytes, $money.x, $money.y, $money.width, $money.height, $false)) {
            $matched['money'] = '0'
        }
    }
    foreach ($crop in $crops) {
        if ($crop.mask -ne 'price' -or $crop.id -notmatch '^upgrade(?:Left[12])?$' -or $matched.ContainsKey([string]$crop.id)) { continue }
        if ([ArknightsNumbers]::ReadsZero($bytes, $crop.x, $crop.y, $crop.width, $crop.height, $true)) {
            $matched[[string]$crop.id] = '0'
        }
    }
    return $matched
}

function Read-Probes([byte[]]$bytes, $probes) {
    $boxes = [Collections.Generic.List[int]]::new()
    foreach ($probe in $probes) {
        if ($probe.id -notmatch '^[a-zA-Z0-9_-]{1,24}$') { throw 'Invalid probe region' }
        $mask = [int]($probe.mask -eq 'pink')
        $boxes.AddRange([int[]]@($probe.x, $probe.y, $probe.width, $probe.height, $mask))
    }
    $scores = [ArknightsNumbers]::MeasureProbes($bytes, $boxes.ToArray())
    $out = @{}
    for ($i = 0; $i -lt $probes.Count; $i++) {
        $out[[string]$probes[$i].id] = [int]$scores[$i]
    }
    return $out
}

function Annotate-LeftCovenants([byte[]]$bytes, $body) {
    $targets = [Collections.Generic.List[object]]::new()
    $boxes = [Collections.Generic.List[int]]::new()
    foreach ($line in $body.lines) {
        if (-not $line.words -or $line.words.Count -eq 0) { continue }
        $minX = [int]$line.words[0]['x']
        $minY = [int]$line.words[0]['y']
        $maxX = $minX + [int]$line.words[0]['width']
        foreach ($w in $line.words) {
            if ([int]$w['x'] -lt $minX) { $minX = [int]$w['x'] }
            if ([int]$w['y'] -lt $minY) { $minY = [int]$w['y'] }
            $rx = [int]$w['x'] + [int]$w['width']
            if ($rx -gt $maxX) { $maxX = $rx }
        }
        $isLeft = ($minX -le 260 -and $minY -ge 165 -and $minY -le 760)
        $isTop = ($minX -ge 200 -and $minX -le 1680 -and $minY -ge 70 -and $minY -le 195)
        if ($isLeft -or $isTop) {
            # Top covenant badges place the icon ABOVE the Chinese name; left badges place it to the LEFT.
            if ($isTop) {
                $cx = [int](($minX + $maxX) / 2)
                $bx = [Math]::Max(0, $cx - 24)
                $by = [Math]::Max(0, $minY - 62)
                $boxes.AddRange([int[]]@($bx, $by, 48, 48))
            } else {
                $bx = [Math]::Max(0, $minX - 58)
                $by = [Math]::Max(0, $minY - 8)
                $boxes.AddRange([int[]]@($bx, $by, 52, 40))
            }
            $targets.Add($line)
            if ($targets.Count -ge 16) { break }
        }
    }
    if ($targets.Count -eq 0) { return }
    $scores = [ArknightsNumbers]::MeasureSaturation($bytes, $boxes.ToArray())
    for ($i = 0; $i -lt $targets.Count; $i++) {
        $targets[$i]['colorPct'] = [int]$scores[$i]
    }
}

Add-Type -Path (Join-Path $PSScriptRoot 'OcrNumbers.cs') -ReferencedAssemblies 'System.Drawing'
while ($null -ne ($line = [Console]::ReadLine())) {
    if ($line.Length -gt 8000000) { exit 2 }
    try {
        $split = $line.IndexOf("`t")
        if ($split -lt 0 -or $split -gt 6000) { throw 'Invalid OCR request' }
        $header = ConvertFrom-Json -InputObject $line.Substring(0, $split)
        $crops = $header.crops
        $probes = $header.probes
        $wantGrid = [bool]$header.grid
        $bytes = [Convert]::FromBase64String($line.Substring($split + 1))
        $body = Read-ArknightsText $bytes -Layout
        Annotate-LeftCovenants $bytes $body
        if ($crops.Count -gt 30) { throw 'Too many OCR regions' }
        if ($probes.Count -gt 36) { throw 'Too many probe regions' }
        if ($crops) { $body.crops = Read-Crops $bytes $crops }
        if ($probes) { $body.probes = Read-Probes $bytes $probes }
        if ($wantGrid) { $body.gridJpeg = [Convert]::ToBase64String([ArknightsNumbers]::RenderGrid($bytes)) }
        [Console]::WriteLine((ConvertTo-Json -InputObject $body -Depth 6 -Compress))
    } catch {
        [Console]::WriteLine('{"error":"ocr-unavailable"}')
    }
}
