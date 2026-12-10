using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;

// Add a printed context column so Windows OCR retains isolated HUD digits.
public static class ArknightsNumbers
{
    public static byte[] Render(byte[] jpeg, int[] regions)
    {
        using (var stream = new MemoryStream(jpeg, false))
        using (var source = new Bitmap(stream))
        using (var output = new Bitmap(420, regions.Length / 5 * 60, PixelFormat.Format24bppRgb))
        using (var font = new Font("Arial", 36, FontStyle.Regular, GraphicsUnit.Pixel))
        {
            using (var graphic = Graphics.FromImage(output))
            {
                graphic.Clear(Color.White);
                for (int i = 0; i < regions.Length / 5; i++)
                {
                    string label = i < 26 ? ((char)(65 + i)).ToString() : "A" + (char)(65 + i - 26);
                    graphic.DrawString("Item " + label, font, Brushes.Black, 12, i * 60 + 4);
                }
            }
            for (int i = 0; i < regions.Length; i += 5)
            {
                int x0 = regions[i], y0 = regions[i + 1], w = regions[i + 2], h = regions[i + 3];
                int mask = regions[i + 4];
                bool score = mask == 4;
                if (x0 < 0 || y0 < 0 || w < 8 || w > 130 || h < 8 || h > (score ? 150 : 30)
                    || x0 + w > source.Width || y0 + h > source.Height) throw new ArgumentOutOfRangeException();
                int outputY = i / 5 * 60;
                int glyphHeight = Math.Min(h, 28);
                int glyphWidth = score ? Math.Max(1, w * glyphHeight / h) : w;
                if (!score) glyphHeight = h;
                for (int y = 0; y < glyphHeight; y++)
                for (int x = 0; x < glyphWidth; x++)
                {
                    Color c = source.GetPixel(x0 + x * w / glyphWidth, y0 + y * h / glyphHeight);
                    bool gold = c.R > 175 && c.G > 125 && c.R - c.B > 50;
                    bool white = c.R > 185 && c.G > 185 && c.B > 185;
                    bool marked = mask == 1 ? c.R < 90 && c.G < 90 && c.B < 90
                        : mask == 2 ? c.R > 150 && c.G > 65 && c.R - c.G > 38 && c.G - c.B > 22
                        : mask == 3 ? white
                        : score ? (c.R > 175 && c.R - c.G > 75 && c.R - c.B > 70)
                            || (c.G > 165 && c.B > 145 && c.G - c.R > 55)
                        : mask == 5 ? gold || white || (c.G > 172 && c.B > 155 && c.G - c.R > 70)
                        : mask == 6 ? Math.Min(c.R, Math.Min(c.G, c.B)) > 150
                            && Math.Max(c.R, Math.Max(c.G, c.B)) - Math.Min(c.R, Math.Min(c.G, c.B)) < 35
                        : gold;
                    if (!marked) continue;
                    int tx = 155 + x * 2, ty = outputY + y * 2;
                    output.SetPixel(tx, ty, Color.Black);
                    output.SetPixel(tx + 1, ty, Color.Black);
                    output.SetPixel(tx, ty + 1, Color.Black);
                    output.SetPixel(tx + 1, ty + 1, Color.Black);
                }
            }
            using (var encoded = new MemoryStream())
            {
                output.Save(encoded, ImageFormat.Png);
                return encoded.ToArray();
            }
        }
    }

    public static bool ReadsZero(byte[] jpeg, int x0, int y0, int width, int height, bool cyan)
    {
        using (var stream = new MemoryStream(jpeg, false))
        using (var source = new Bitmap(stream))
        {
            if (x0 < 0 || y0 < 0 || width < 14 || height < 18 || x0 + width > source.Width || y0 + height > source.Height)
                return false;
            var gold = new bool[width, height];
            int left = width, top = height, right = -1, bottom = -1;
            for (int y = 0; y < height; y++)
            for (int x = 0; x < width; x++)
            {
                Color c = source.GetPixel(x0 + x, y0 + y);
                bool marked = cyan
                    ? c.G > 172 && c.B > 155 && c.G - c.R > 70
                    : c.R > 175 && c.G > 125 && c.R - c.B > 50;
                if (!marked) continue;
                gold[x, y] = true;
                left = Math.Min(left, x);
                top = Math.Min(top, y);
                right = Math.Max(right, x);
                bottom = Math.Max(bottom, y);
            }
            int w = right - left + 1, h = bottom - top + 1;
            if (w < 12 || w > 24 || h < 18 || h > 27 || left == 0 || (!cyan && top == 0) || right == width - 1 || bottom == height - 1)
                return false;
            int center = (left + right) / 2;
            bool upperStroke = false, lowerStroke = false;
            for (int x = center - 2; x <= center + 2; x++)
            {
                upperStroke |= gold[x, top] || gold[x, top + 1] || gold[x, top + 2];
                lowerStroke |= gold[x, bottom] || gold[x, bottom - 1] || gold[x, bottom - 2];
            }
            if (!upperStroke || !lowerStroke) return false;
            for (int y = top + h / 3; y <= top + 2 * h / 3; y++)
            {
                if (!(gold[left, y] || gold[left + 1, y] || gold[left + 2, y])
                    || !(gold[right, y] || gold[right - 1, y] || gold[right - 2, y])) return false;
                for (int x = center - w / 6; x <= center + w / 6; x++)
                    if (gold[x, y]) return false;
            }
            return true;
        }
    }

    public static int[] MeasureProbes(byte[] jpeg, int[] boxes)
    {
        int count = boxes.Length / 5;
        var result = new int[count];
        using (var stream = new MemoryStream(jpeg, false))
        using (var source = new Bitmap(stream))
        {
            for (int i = 0; i < count; i++)
            {
                int x0 = boxes[i * 5], y0 = boxes[i * 5 + 1], w = boxes[i * 5 + 2], h = boxes[i * 5 + 3];
                bool pink = boxes[i * 5 + 4] == 1;
                if (x0 < 0 || y0 < 0 || w < 4 || h < 4 || x0 + w > source.Width || y0 + h > source.Height)
                    throw new ArgumentOutOfRangeException();
                int matching = 0, total = 0;
                for (int y = y0; y < y0 + h; y += 3)
                for (int x = x0; x < x0 + w; x += 3)
                {
                    Color c = source.GetPixel(x, y);
                    total++;
                    if (pink
                        ? c.R > 140 && c.R - c.G >= 65 && c.B - c.G >= 12 && c.G * 2 < c.R
                        : c.R < 75 && c.G < 75 && c.B < 75) matching++;
                }
                result[i] = total == 0 ? 0 : (int)Math.Round(matching * 100.0 / total);
            }
        }
        return result;
    }

    // Measure vivid high-chroma pixel percentage (0..100) to distinguish active glowing covenant badges from inactive gray ones.
    // Filters out warm sand/brown map background so desert terrain does not false-trigger activation.
    public static int[] MeasureSaturation(byte[] jpeg, int[] boxes)
    {
        int count = boxes.Length / 4;
        var result = new int[count];
        using (var stream = new MemoryStream(jpeg, false))
        using (var source = new Bitmap(stream))
        {
            for (int i = 0; i < count; i++)
            {
                int x0 = Math.Max(0, boxes[i * 4]), y0 = Math.Max(0, boxes[i * 4 + 1]);
                int w = Math.Min(source.Width - x0, Math.Max(4, boxes[i * 4 + 2]));
                int h = Math.Min(source.Height - y0, Math.Max(4, boxes[i * 4 + 3]));
                int colorful = 0, total = 0;
                for (int y = y0; y < y0 + h; y += 2)
                for (int x = x0; x < x0 + w; x += 2)
                {
                    Color c = source.GetPixel(x, y);
                    int max = Math.Max(c.R, Math.Max(c.G, c.B));
                    int min = Math.Min(c.R, Math.Min(c.G, c.B));
                    total++;
                    bool isDesertBrown = c.R > c.G && c.G > c.B && c.R < 225 && (c.R - c.G) < 62 && (c.G - c.B) < 62;
                    if (!isDesertBrown && max >= 120 && (max - min) >= 58) colorful++;
                }
                result[i] = total == 0 ? 0 : (int)Math.Round(colorful * 100.0 / total);
            }
        }
        return result;
    }

    // Render a 960x540 JPEG with 1920x1080 coordinate grid labels for fast vision reasoning.
    public static byte[] RenderGrid(byte[] jpeg)
    {
        using (var stream = new MemoryStream(jpeg, false))
        using (var source = new Bitmap(stream))
        {
            int srcW = source.Width, srcH = source.Height;
            int outW = Math.Min(960, srcW);
            int outH = (int)Math.Round(outW * (double)srcH / srcW);
            using (var output = new Bitmap(outW, outH, PixelFormat.Format24bppRgb))
            using (var g = Graphics.FromImage(output))
            using (var penMajor = new Pen(Color.FromArgb(140, 0, 255, 255), 1))
            using (var font = new Font("Consolas", 11, FontStyle.Bold))
            using (var bg = new SolidBrush(Color.FromArgb(170, 0, 0, 0)))
            {
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
                g.DrawImage(source, 0, 0, outW, outH);
                double sx = (double)outW / srcW;
                double sy = (double)outH / srcH;
                for (int x = 200; x < srcW; x += 200)
                {
                    int gx = (int)Math.Round(x * sx);
                    g.DrawLine(penMajor, gx, 0, gx, outH);
                    g.FillRectangle(bg, gx + 1, 1, 36, 15);
                    g.DrawString(x.ToString(), font, Brushes.Cyan, gx + 2, 1);
                }
                for (int y = 200; y < srcH; y += 200)
                {
                    int gy = (int)Math.Round(y * sy);
                    g.DrawLine(penMajor, 0, gy, outW, gy);
                    g.FillRectangle(bg, 1, gy + 1, 36, 15);
                    g.DrawString(y.ToString(), font, Brushes.Cyan, 2, gy + 1);
                }
                using (var encoded = new MemoryStream())
                {
                    output.Save(encoded, ImageFormat.Jpeg);
                    return encoded.ToArray();
                }
            }
        }
    }
}
