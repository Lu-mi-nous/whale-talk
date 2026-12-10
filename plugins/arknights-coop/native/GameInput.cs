using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

// Local, session-bound helper. The normal-privilege controller owns all planning and OCR.
internal sealed class GameInput : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    private struct ClientRect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput { public int X, Y; public uint Data, Flags, Time; public IntPtr Extra; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Type; public MouseInput Mouse; }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint serverId);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr window, out ClientRect rect);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] inputs, int size);

    private readonly int pid;
    private readonly IntPtr hwnd;
    private readonly string executable;
    private Bitmap lastFrame;
    private Point lastOrigin;
    private int frameId;
    private long capturedAt;
    private bool used;

    private GameInput(Process game, string path)
    {
        pid = game.Id;
        hwnd = game.MainWindowHandle;
        executable = path;
    }

    private static long Now() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
    private static bool StopKey() { return (GetAsyncKeyState(0x77) & 0x8000) != 0; }  // F8

    private bool Geometry(out Point origin, out Size size)
    {
        origin = Point.Empty;
        size = Size.Empty;
        ClientRect rect;
        if (!ArknightsWindow.IsForeground(hwnd, pid)
            || !String.Equals(ArknightsWindow.ReadProcessPath(pid), executable, StringComparison.OrdinalIgnoreCase)
            || !GetClientRect(hwnd, out rect) || !ClientToScreen(hwnd, ref origin)) return false;
        size = new Size(rect.Right - rect.Left, rect.Bottom - rect.Top);
        return size.Width >= 640 && size.Height >= 360 && (long)size.Width * size.Height <= 12000000L;
    }

    private string Capture()
    {
        // A rejected capture cannot authorize another gesture on the old frame.
        used = true;
        Point origin, after;
        Size size, afterSize;
        if (!Geometry(out origin, out size)) return "error\tforeground";
        long timestamp = Now();
        string jpeg;
        try
        {
            jpeg = ArknightsWindow.ReadJpeg(hwnd, pid, true);
        }
        catch (InvalidOperationException error)
        {
            if (error.Message == "not-visible" || error.Message == "foreground-needed") return "error\tforeground";
            if (error.Message == "window-changed" || error.Message == "window-geometry-unavailable") return "error\twindow-changed";
            if (error.Message == "capture-unavailable" || error.Message == "unsupported-window-size") return "error\tcapture-temporary";
            throw;
        }
        catch (ExternalException)
        {
            return "error\tcapture-temporary";
        }
        if (!Geometry(out after, out afterSize) || origin != after || size != afterSize) return "error\twindow-changed";
        using (var bytes = new MemoryStream(Convert.FromBase64String(jpeg)))
        using (var decoded = new Bitmap(bytes))
        {
            if (decoded.Size != size) return "error\twindow-changed";
            if (lastFrame != null) lastFrame.Dispose();
            lastFrame = new Bitmap(decoded);
        }
        lastOrigin = origin;
        capturedAt = timestamp;
        used = false;
        return String.Join("\t", "frame", (++frameId).ToString(), timestamp.ToString(),
            size.Width.ToString(), size.Height.ToString(), jpeg);
    }

    private bool AttachedPoint(Point local, out Point screen)
    {
        screen = Point.Empty;
        Point origin;
        Size size;
        if (!Geometry(out origin, out size) || lastFrame == null || size != lastFrame.Size || origin != lastOrigin
            || local.X < 2 || local.X > size.Width - 3 || local.Y < 2 || local.Y > size.Height - 3) return false;
        screen = new Point(origin.X + local.X, origin.Y + local.Y);
        return GetAncestor(WindowFromPoint(screen), 2) == hwnd;
    }

    private bool SamePatch(Point local, Point screen)
    {
        const int radius = 9;
        int left = Math.Max(0, local.X - radius), top = Math.Max(0, local.Y - radius);
        int width = Math.Min(lastFrame.Width - left, radius * 2 + 1);
        int height = Math.Min(lastFrame.Height - top, radius * 2 + 1);
        using (var patch = new Bitmap(width, height))
        {
            using (var graphics = Graphics.FromImage(patch))
                graphics.CopyFromScreen(screen.X + left - local.X, screen.Y + top - local.Y, 0, 0, patch.Size);
            int total = 0, similar = 0;
            for (int y = 0; y < height; y += 3)
            for (int x = 0; x < width; x += 3)
            {
                var a = lastFrame.GetPixel(left + x, top + y);
                var b = patch.GetPixel(x, y);
                total++;
                if (Math.Abs(a.R - b.R) + Math.Abs(a.G - b.G) + Math.Abs(a.B - b.B) <= 85) similar++;
            }
            return similar * 100 >= total * 70;
        }
    }

    private static bool Send(uint flags, int x = 0, int y = 0)
    {
        var data = new Input { Mouse = new MouseInput { X = x, Y = y, Flags = flags } };
        return SendInput(1, new[] { data }, Marshal.SizeOf(typeof(Input))) == 1;
    }

    private static bool Move(Point p)
    {
        int x = p.X - GetSystemMetrics(76), y = p.Y - GetSystemMetrics(77);
        int w = GetSystemMetrics(78), h = GetSystemMetrics(79);
        return w > 1 && h > 1 && x >= 0 && y >= 0 && x < w && y < h
            && Send(0xC001, (int)Math.Round((x + 0.5) * 65536 / w), (int)Math.Round((y + 0.5) * 65536 / h));
    }

    private string Gesture(MoveRequest request)
    {
        Point from, to, face, cursor;
        long deadline = Math.Min(request.Deadline, capturedAt + (request.HasFace ? 2400 : (request.HoldMs > 0 ? 2200 : 1500)));
        int minBudget = request.HoldMs > 0 ? request.HoldMs + 350 : request.HasFace ? 950 : (request.Drag ? 420 : 200);
        if (used || request.Frame != frameId || lastFrame == null || Now() + minBudget >= deadline) return "error\tstale-frame";
        used = true;
        if (!AttachedPoint(request.From, out from) || !AttachedPoint(request.To, out to)
            || (request.HasFace && !AttachedPoint(request.Face, out face))
            || !SamePatch(request.From, from) || (request.Drag && !SamePatch(request.To, to))) return "error\twindow-changed";
        if (!request.HasFace) face = to;
        if ((GetAsyncKeyState(1) & 0x8000) != 0 || StopKey()) return "error\tinterrupted";
        if (!Move(from)) return "error\tinput";
        Thread.Sleep(55);
        Point check;
        if (!AttachedPoint(request.From, out check) || check != from || !GetCursorPos(out cursor)
            || Math.Abs(cursor.X - from.X) > 2 || Math.Abs(cursor.Y - from.Y) > 2
            || (GetAsyncKeyState(1) & 0x8000) != 0 || StopKey()
            || Now() + (request.HoldMs > 0 ? request.HoldMs + 200 : request.HasFace ? 820 : (request.Drag ? 320 : 130)) >= deadline)
            return "error\tinterrupted";

        bool mouseDown = false;
        bool finished = false;
        try
        {
            if (!Send(0x0002)) return "error\tinput";
            mouseDown = true;
            if (request.HoldMs > 0)
            {
                var hold = Stopwatch.StartNew();
                while (hold.ElapsedMilliseconds < request.HoldMs)
                {
                    if (!ArknightsWindow.IsForeground(hwnd, pid) || StopKey() || Now() >= deadline
                        || !GetCursorPos(out cursor) || Math.Abs(cursor.X - from.X) > 2 || Math.Abs(cursor.Y - from.Y) > 2)
                        return "error\tinterrupted";
                    Thread.Sleep(30);
                }
                // The hint may disappear as soon as the game receives mouse-up.
                string preview = Capture();
                used = true;
                return Now() <= deadline ? preview : "error\tstale-frame";
            }
            if (request.Drag)
            {
                Thread.Sleep(40);
                for (int step = 1; step <= 10; step++)
                {
                    var next = new Point(request.From.X + (request.To.X - request.From.X) * step / 10,
                        request.From.Y + (request.To.Y - request.From.Y) * step / 10);
                    Point onScreen;
                    if (!AttachedPoint(next, out onScreen) || StopKey() || Now() >= deadline || !Move(onScreen))
                        return "error\tinterrupted";
                    Thread.Sleep(20);
                }
                Thread.Sleep(50);
            }
            else Thread.Sleep(75);

            if (!Send(0x0004)) Send(0x0004);
            mouseDown = false;

            if (request.HasFace)
            {
                // 等待 Arknights 弹出四向朝向选择轮盘，再从落点向目标朝向拖拽确认部署
                Thread.Sleep(200);
                Point tileScreen;
                if (!AttachedPoint(request.To, out tileScreen) || StopKey() || Now() + 300 >= deadline || !Move(tileScreen))
                    return "error\tinterrupted";
                Thread.Sleep(45);
                if (!Send(0x0002)) return "error\tinput";
                mouseDown = true;
                Thread.Sleep(40);
                for (int step = 1; step <= 10; step++)
                {
                    var next = new Point(request.To.X + (request.Face.X - request.To.X) * step / 10,
                        request.To.Y + (request.Face.Y - request.To.Y) * step / 10);
                    Point onScreen;
                    if (!AttachedPoint(next, out onScreen) || StopKey() || Now() >= deadline || !Move(onScreen))
                        return "error\tinterrupted";
                    Thread.Sleep(18);
                }
                Thread.Sleep(50);
                if (!Send(0x0004)) Send(0x0004);
                mouseDown = false;
            }
            finished = ArknightsWindow.IsForeground(hwnd, pid) && !StopKey() && Now() <= deadline;
        }
        finally
        {
            if (mouseDown)
            {
                if (!Send(0x0004)) Send(0x0004);
            }
        }
        return finished ? "ok" : "error\tinput";
    }

    private struct MoveRequest
    {
        public int Frame;
        public int HoldMs;
        public long Deadline;
        public bool Drag;
        public bool HasFace;
        public Point From, To, Face;

        public static bool TryParse(string line, out MoveRequest request)
        {
            request = new MoveRequest();
            string[] fields = line.Split('\t');
            bool deploy = fields.Length == 9 && fields[0] == "deploy";
            bool drag = deploy || (fields.Length == 7 && fields[0] == "drag");
            bool hold = fields.Length == 6 && fields[0] == "hold";
            if (!drag && !hold && (fields.Length != 5 || fields[0] != "click")) return false;
            int x, y, toX, toY, faceX = 0, faceY = 0;
            if (!Int32.TryParse(fields[1], out request.Frame) || request.Frame <= 0
                || !Int64.TryParse(fields[2], out request.Deadline) || !Int32.TryParse(fields[3], out x)
                || !Int32.TryParse(fields[4], out y)) return false;
            if (hold && (!Int32.TryParse(fields[5], out request.HoldMs) || request.HoldMs < 450 || request.HoldMs > 1000))
                return false;
            toX = x;
            toY = y;
            if (drag && (!Int32.TryParse(fields[5], out toX) || !Int32.TryParse(fields[6], out toY))) return false;
            if (deploy && (!Int32.TryParse(fields[7], out faceX) || !Int32.TryParse(fields[8], out faceY))) return false;
            request.From = new Point(x, y);
            request.To = new Point(toX, toY);
            request.Face = deploy ? new Point(faceX, faceY) : request.To;
            request.Drag = drag;
            request.HasFace = deploy;
            return true;
        }
    }

    private static string ReadCommand(StreamReader reader)
    {
        var result = new StringBuilder();
        while (result.Length <= 128)
        {
            int next = reader.Read();
            if (next < 0) return null;
            if (next == '\n') return result.ToString();
            if (next != '\r') result.Append((char)next);
        }
        return null;
    }

    private static GameInput Bind()
    {
        Process[] games = Process.GetProcessesByName("Arknights");
        try
        {
            var visible = games.Where(game => game.MainWindowHandle != IntPtr.Zero
                && game.MainWindowTitle == "\u660e\u65e5\u65b9\u821f").ToArray();
            if (visible.Length != 1) return null;
            var target = visible[0];
            string path = ArknightsWindow.ReadProcessPath(target.Id);
            return path != null && String.Equals(Path.GetFileName(path), "Arknights.exe", StringComparison.OrdinalIgnoreCase)
                && Directory.Exists(Path.Combine(Path.GetDirectoryName(path), "Arknights_Data"))
                ? new GameInput(target, path) : null;
        }
        finally { foreach (var game in games) game.Dispose(); }
    }

    public void Dispose() { if (lastFrame != null) lastFrame.Dispose(); }

    public static int Main(string[] args)
    {
        if (Marshal.SizeOf(typeof(Input)) != 40) return 1;
        if (args.Length == 1 && args[0] == "--self-test")
        {
            MoveRequest check, dep;
            return MoveRequest.TryParse("drag\t7\t12345\t1\t2\t3\t4", out check)
                && check.Frame == 7 && check.To == new Point(3, 4) && !check.HasFace
                && MoveRequest.TryParse("deploy\t8\t12345\t10\t20\t30\t40\t210\t40", out dep)
                && dep.HasFace && dep.Face == new Point(210, 40)
                && MoveRequest.TryParse("hold\t9\t12345\t200\t300\t650", out check) && check.HoldMs == 650
                && !MoveRequest.TryParse("hold\t9\t12345\t200\t300\t2000", out check)
                && !MoveRequest.TryParse("click\t7\t0\t1\t2\tunexpected", out check) ? 0 : 1;
        }
        uint serverId, actualServerId;
        bool keepOpen = args.Length == 3 && args[2] == "--keep-open";
        if ((args.Length != 2 && !keepOpen) || !System.Text.RegularExpressions.Regex.IsMatch(args[0], "^qqb-arknights-[0-9a-f]{32}$")
            || !UInt32.TryParse(args[1], out serverId)) return 1;
        try
        {
            using (var pipe = new NamedPipeClientStream(".", args[0], PipeDirection.InOut,
                PipeOptions.None, TokenImpersonationLevel.Anonymous))
            {
                pipe.Connect(3000);
                if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out actualServerId) || actualServerId != serverId) return 2;
                bool firstWorker;
                using (var instance = new Mutex(false, @"Local\QQBridge.Arknights.GameInput", out firstWorker))
                using (var read = new StreamReader(pipe, Encoding.ASCII, false, 4096, true))
                using (var write = new StreamWriter(pipe, Encoding.ASCII, 4096, true) { AutoFlush = true })
                using (var game = Bind())
                {
                    if (!firstWorker) { write.WriteLine("error\tbusy"); return 7; }
                    if (game == null) { write.WriteLine("error\twindow"); return 3; }
                    int own = ArknightsWindow.ReadIntegrityLevel(Process.GetCurrentProcess().Id);
                    int target = ArknightsWindow.ReadIntegrityLevel(game.pid);
                    if (own < 8192 || own != target) { write.WriteLine("error\tintegrity"); return 4; }
                    SetThreadDpiAwarenessContext(new IntPtr(-4));
                    write.WriteLine("hello");
                    var session = Stopwatch.StartNew();
                    while (!StopKey() && (keepOpen || session.Elapsed.TotalMinutes < 35))
                    {
                        var command = Task.Factory.StartNew(() => ReadCommand(read));
                        var waiting = Stopwatch.StartNew();
                        while (!command.Wait(120))
                        {
                            if (StopKey() || (!keepOpen && waiting.Elapsed.TotalSeconds >= 45)) return 0;
                        }
                        string line = command.Result;
                        if (line == null || line == "stop" || StopKey()) return 0;
                        MoveRequest request;
                        if (line == "capture") write.WriteLine(game.Capture());
                        else if (MoveRequest.TryParse(line, out request)) write.WriteLine(game.Gesture(request));
                        else { write.WriteLine("error\tcommand"); return 5; }
                    }
                }
            }
            return 0;
        }
        catch { return 6; }
    }
}
