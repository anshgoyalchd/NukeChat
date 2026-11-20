Add-Type -AssemblyName System.Drawing

$width = 1200
$height = 630
$bmp = New-Object System.Drawing.Bitmap $width, $height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

# 1. Background Fill
$bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#0B0B0C'))
$g.FillRectangle($bgBrush, 0, 0, $width, $height)

# 2. Subtle corner ambient glow
$linBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    [System.Drawing.Point]::new(0, 0),
    [System.Drawing.Point]::new($width, $height),
    [System.Drawing.Color]::FromArgb(40, 99, 102, 241),
    [System.Drawing.Color]::FromArgb(30, 244, 63, 94)
)
$g.FillRectangle($linBrush, 0, 0, $width, $height)
$innerDark = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(235, 11, 11, 12))
$g.FillRectangle($innerDark, 20, 20, $width - 40, $height - 40)

# 3. Outer Card Frame with subtle rounded look
$framePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(45, 255, 255, 255), 2)
$g.DrawRectangle($framePen, 40, 40, $width - 80, $height - 80)

# 4. Top Brand Badge (Icon + Text)
$badgeBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(35, 244, 63, 94))
$g.FillRectangle($badgeBg, 80, 75, 290, 48)
$badgeBorder = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(100, 244, 63, 94), 1)
$g.DrawRectangle($badgeBorder, 80, 75, 290, 48)

$fontBadge = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Bold)
$badgeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#FB7185'))
$g.DrawString("💥  NUKE CHAT  •  EPHEMERAL", $fontBadge, $badgeBrush, 96, 88)

# 5. Big Headline
$fontH1 = New-Object System.Drawing.Font("Segoe UI", 52, [System.Drawing.FontStyle]::Bold)
$whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
$g.DrawString("Talk. Share. ", $fontH1, $whiteBrush, 80, 155)

$coralBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#F43F5E'))
$sizeTalk = $g.MeasureString("Talk. Share. ", $fontH1)
$g.DrawString("Nuke It.", $fontH1, $coralBrush, 80 + $sizeTalk.Width - 10, 155)

# 6. Subhead
$fontSub = New-Object System.Drawing.Font("Segoe UI", 20, [System.Drawing.FontStyle]::Regular)
$grayBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#94A3B8'))
$subRect = New-Object System.Drawing.RectangleF(80, 265, 1040, 95)
$g.DrawString("Free, anonymous, and disposable web chat rooms. Create end-to-end encrypted rooms or direct P2P mesh chats. Zero sign-up, zero server logs.", $fontSub, $grayBrush, $subRect)

# 7. Feature Pills
$pills = @(
    "🔒 Client-Side AES-256-GCM",
    "⚡ WebRTC Direct P2P Transfer",
    "💥 Democratic Nuke Vote",
    "🚫 No Registration Required"
)

$fontPill = New-Object System.Drawing.Font("Segoe UI", 13, [System.Drawing.FontStyle]::Bold)
$pillBg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(35, 255, 255, 255))
$pillBorder = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(60, 255, 255, 255), 1)
$pillTextBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#E2E8F0'))

$startX = 80
foreach ($pill in $pills) {
    $pillSize = $g.MeasureString($pill, $fontPill)
    $pw = [int]$pillSize.Width + 24
    $ph = 42
    $g.FillRectangle($pillBg, $startX, 390, $pw, $ph)
    $g.DrawRectangle($pillBorder, $startX, 390, $pw, $ph)
    $g.DrawString($pill, $fontPill, $pillTextBrush, $startX + 12, 400)
    $startX += $pw + 14
}

# 8. Bottom Bar
$linePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(35, 255, 255, 255), 1)
$g.DrawLine($linePen, 80, 485, 1120, 485)

$fontUrl = New-Object System.Drawing.Font("Segoe UI", 16, [System.Drawing.FontStyle]::Bold)
$urlBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#818CF8'))
$g.DrawString("https://nuke-chat.pages.dev", $fontUrl, $urlBrush, 80, 515)

$fontFooter = New-Object System.Drawing.Font("Segoe UI", 14, [System.Drawing.FontStyle]::Regular)
$darkGrayBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#64748B'))
$g.DrawString("100% Free · Open Source · Cloudflare Edge", $fontFooter, $darkGrayBrush, 760, 518)

# Save
$outPath = Join-Path $PSScriptRoot "..\public\og-image.png"
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose()
$bmp.Dispose()
Write-Host "[generate-og-image] Saved 1200x630 OG image to: $outPath"
