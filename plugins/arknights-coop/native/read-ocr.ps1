function Read-ArknightsText([byte[]]$Bytes, [switch]$Layout) {
    if (-not $script:arknightsOcr) { Add-Type -AssemblyName System.Runtime.WindowsRuntime }
    $streamType = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $writerType = [Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
    $resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
    $languageType = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]
    if (-not $script:arknightsOcr) {
        $script:arknightsAsTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
            $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Count -eq 1 -and
            $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
        } | Select-Object -First 1
        $script:arknightsOcr = $engineType::TryCreateFromLanguage($languageType::new('zh-Hans-CN'))
    }
    function Wait-OcrOperation($Operation, [type]$ResultType) {
        $task = $script:arknightsAsTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
        $task.GetAwaiter().GetResult()
    }

    if (-not $script:arknightsOcr) { throw 'Chinese OCR is not installed' }
    $stream = $streamType::new()
    try {
        $writer = $writerType::new($stream)
        try {
            $writer.WriteBytes($Bytes)
            $null = Wait-OcrOperation ($writer.StoreAsync()) ([uint32])
            $null = $writer.DetachStream()
        } finally { $writer.Dispose() }
        $stream.Seek(0)
        $decoder = Wait-OcrOperation ($decoderType::CreateAsync($stream)) $decoderType
        $bitmap = Wait-OcrOperation ($decoder.GetSoftwareBitmapAsync()) $bitmapType
        try {
            $result = Wait-OcrOperation ($script:arknightsOcr.RecognizeAsync($bitmap)) $resultType
            if ($Layout) {
                return @{
                    text = [string]$result.Text
                    angle = [double]$result.TextAngle
                    width = $bitmap.PixelWidth
                    height = $bitmap.PixelHeight
                    lines = @($result.Lines | ForEach-Object {
                        @{
                            text = [string]$_.Text
                            words = @($_.Words | ForEach-Object {
                                $rect = $_.BoundingRect
                                @{ text = [string]$_.Text; x = [int]$rect.X; y = [int]$rect.Y;
                                    width = [int]$rect.Width; height = [int]$rect.Height }
                            })
                        }
                    })
                }
            }
            return [string]$result.Text
        } finally { $bitmap.Dispose() }
    } finally { $stream.Dispose() }
}
