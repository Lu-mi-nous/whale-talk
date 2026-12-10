using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class ArknightsWindow
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr window, IntPtr destination, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int length);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr token, int tokenInfoClass, IntPtr buffer, int size, out int required);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);

    public static int ReadIntegrityLevel(int pid)
    {
        var process = OpenProcess(0x1000, false, (uint)pid);
        if (process == IntPtr.Zero) return -1;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(process, 8, out token)) return -1;
            try
            {
                int size;
                GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
                if (size <= 0) return -1;
                var buffer = Marshal.AllocHGlobal(size);
                try
                {
                    if (!GetTokenInformation(token, 25, buffer, size, out size)) return -1;
                    var sid = Marshal.ReadIntPtr(buffer);
                    var count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                    return count == 0 ? -1 : Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)count - 1));
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            finally { CloseHandle(token); }
        }
        finally { CloseHandle(process); }
    }

    public static string ReadProcessPath(int pid)
    {
        var handle = OpenProcess(0x1000, false, (uint)pid);
        if (handle == IntPtr.Zero) return null;
        try
        {
            var path = new StringBuilder(32768);
            var length = path.Capacity;
            return QueryFullProcessImageName(handle, 0, path, ref length) ? path.ToString() : null;
        }
        finally { CloseHandle(handle); }
    }

    public static bool CanCapture(IntPtr window, int pid)
    {
        uint actualPid;
        return window != IntPtr.Zero && IsWindowVisible(window) && !IsIconic(window)
            && GetWindowThreadProcessId(window, out actualPid) != 0 && actualPid == (uint)pid;
    }

    public static bool IsForeground(IntPtr window, int pid)
    {
        return GetForegroundWindow() == window && CanCapture(window, pid);
    }

    public static string ReadJpeg(IntPtr window, int pid, bool foregroundOnly = false)
    {
        var priorDpi = SetThreadDpiAwarenessContext(new IntPtr(-4));
        try
        {
            if (!CanCapture(window, pid)) throw new InvalidOperationException("not-visible");
            Rect client;
            var origin = new Point();
            if (!GetClientRect(window, out client) || !ClientToScreen(window, ref origin))
                throw new InvalidOperationException("window-geometry-unavailable");
            var width = client.Right - client.Left;
            var height = client.Bottom - client.Top;
            if (width < 320 || height < 200 || (long)width * height > 12000000L)
                throw new InvalidOperationException("unsupported-window-size");
            using (var image = new Bitmap(width, height, PixelFormat.Format24bppRgb))
            {
                // PrintWindow captures the specified client independently of the foreground app.
                bool printed = false;
                if (!foregroundOnly) using (var graphics = Graphics.FromImage(image))
                {
                    var device = graphics.GetHdc();
                    try { printed = PrintWindow(window, device, 3); }
                    finally { graphics.ReleaseHdc(device); }
                }
                if (!printed || !HasImage(image))
                {
                    if (!IsForeground(window, pid)) throw new InvalidOperationException("foreground-needed");
                    using (var graphics = Graphics.FromImage(image))
                        graphics.CopyFromScreen(origin.X, origin.Y, 0, 0, image.Size, CopyPixelOperation.SourceCopy);
                    if (!IsForeground(window, pid) || !HasImage(image))
                        throw new InvalidOperationException("capture-unavailable");
                }
                var currentOrigin = new Point();
                Rect currentClient;
                if (!CanCapture(window, pid) || !GetClientRect(window, out currentClient) || !ClientToScreen(window, ref currentOrigin)
                    || origin.X != currentOrigin.X || origin.Y != currentOrigin.Y || width != currentClient.Right || height != currentClient.Bottom)
                    throw new InvalidOperationException("window-changed");
                using (var bytes = new MemoryStream())
                {
                    image.Save(bytes, ImageFormat.Jpeg);
                    return Convert.ToBase64String(bytes.ToArray());
                }
            }
        }
        finally
        {
            if (priorDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(priorDpi);
        }
    }

    private static bool HasImage(Bitmap image)
    {
        var reference = image.GetPixel(image.Width / 2, image.Height / 2);
        for (int x = 1; x <= 8; x++)
        for (int y = 1; y <= 8; y++)
        {
            var pixel = image.GetPixel(x * image.Width / 9, y * image.Height / 9);
            if (Math.Abs(reference.R - pixel.R) + Math.Abs(reference.G - pixel.G) + Math.Abs(reference.B - pixel.B) > 30)
                return true;
        }
        return false;
    }
}
