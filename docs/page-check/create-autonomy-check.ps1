$ErrorActionPreference = "Stop"

$source = "docs\AUTONOMY.md"
$output = "docs\page-check\AUTONOMY_finalcheck.docx"

$word = $null
$doc = $null

try {
    if (-not (Test-Path $source)) {
        throw "Source file not found: $source"
    }

    if (Test-Path $output) {
        throw "Output already exists. Nothing was overwritten."
    }

    $markdown = Get-Content $source -Raw
    $plainLines = foreach ($line in ($markdown -split "\r?\n")) {
        $line = $line.Trim()
        if (-not $line) { continue }

        $line = $line -replace '^#{1,2}\s+', ''
        $line = $line -replace '^- ', '• '
        $line = $line -replace '\*\*(.*?)\*\*', '$1'
        $line = $line -replace '\*(.*?)\*', '$1'
        $line = $line.Replace('`', '')
        $line
    }

    $word = New-Object -ComObject Word.Application
    $word.Visible = $false
    $doc = $word.Documents.Add()

    $doc.Content.Text = $plainLines -join "`r"

    $doc.PageSetup.TopMargin = 36
    $doc.PageSetup.BottomMargin = 36
    $doc.PageSetup.LeftMargin = 40
    $doc.PageSetup.RightMargin = 40

    $range = $doc.Content
    $range.Font.Name = "Arial"
    $range.Font.Size = 10.5
    $range.ParagraphFormat.SpaceBefore = 0
    $range.ParagraphFormat.SpaceAfter = 0
    $range.ParagraphFormat.LineSpacingRule = 0

    $doc.SaveAs2((Join-Path (Get-Location) $output), 16)

    $pages = $doc.ComputeStatistics(2)

    Write-Host "SUCCESS: Temporary Word copy created."
    Write-Host "Pages reported by Word: $pages"
    Write-Host "File: $output"
}
catch {
    Write-Host "ERROR: $($_.Exception.Message)"
}
finally {
    if ($doc -ne $null) {
        $doc.Close(0)
    }
    if ($word -ne $null) {
        $word.Quit()
    }
}