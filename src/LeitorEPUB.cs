// Leitor EPUB: a small Windows host for the HTML reader in web\.
// C# 5 (.NET Framework 4.8 csc), WebView2. Build with build.ps1.
//
// URL layout served to the WebView (all from this process, nothing goes to the network):
//   https://leitor.local/app/...            files from the web\ folder next to the exe
//   https://leitor.local/book/<token>/...   entries of the open .epub (a zip)
//   https://leitor.local/meta/<token>/sizes.json   uncompressed size of every entry
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: System.Reflection.AssemblyTitle("Leitor EPUB")]
[assembly: System.Reflection.AssemblyProduct("Leitor EPUB")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.0.0.0")]

static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string file = null;
        foreach (string a in args) { if (!a.StartsWith("--")) { file = a; break; } }
        Application.Run(new ReaderForm(file));
    }
}

class ReaderForm : Form
{
    const string Host = "https://leitor.local/";
    readonly WebView2 web;
    readonly string appDir;
    readonly string webRoot;
    readonly string dataDir;
    readonly object zipLock = new object();
    ZipArchive zip;
    Dictionary<string, ZipArchiveEntry> entries;
    Dictionary<string, ZipArchiveEntry> entriesLower;
    string bookPath;
    int token;
    string pendingFile;
    bool pageReady;
    bool fullScreen;
    FormWindowState stateBeforeFull;

    public ReaderForm(string file)
    {
        appDir = Path.GetDirectoryName(Application.ExecutablePath);
        webRoot = Path.Combine(appDir, "web");
        dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LeitorEPUB");
        Directory.CreateDirectory(dataDir);
        pendingFile = file;

        Text = "Leitor EPUB";
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        BackColor = Color.FromArgb(250, 248, 243);
        StartPosition = FormStartPosition.Manual;
        RestoreBounds_();
        KeyPreview = true;

        web = new WebView2();
        web.Dock = DockStyle.Fill;
        web.DefaultBackgroundColor = BackColor;
        Controls.Add(web);
        Load += delegate { InitAsync(); };
        FormClosing += delegate { SaveBounds(); CloseBook(); };
    }

    async void InitAsync()
    {
        try
        {
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDir, "WebView2"), null);
            await web.EnsureCoreWebView2Async(env);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "Não foi possível iniciar o WebView2 (Microsoft Edge WebView2 Runtime).\n\n" + ex.Message,
                "Leitor EPUB", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }
        var core = web.CoreWebView2;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.AreDevToolsEnabled = true;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        // SmartScreen checks every navigation online; for the made-up local host it waits ~2 s per page and chapter
        // (measured 2026-12-03: 2.0-2.2 s per chapter with it, see README). Everything shown here is local.
        core.Settings.IsReputationCheckingRequired = false;
        core.AddWebResourceRequestedFilter(Host + "*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += OnResource;
        core.WebMessageReceived += OnMessage;
        core.NewWindowRequested += delegate (object s, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; OpenExternal(e.Uri); };
        core.NavigationStarting += OnNavigationStarting;
        core.FrameNavigationStarting += OnFrameNavigationStarting;
        core.DocumentTitleChanged += delegate { Text = core.DocumentTitle; };
        web.Source = new Uri(Host + "app/index.html");
    }

    // ---------- requests ----------

    void OnResource(object sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        try
        {
            var uri = new Uri(e.Request.Uri);
            string path = Uri.UnescapeDataString(uri.AbsolutePath).TrimStart('/');
            byte[] data = null;
            string type = "application/octet-stream";
            if (path.StartsWith("app/"))
            {
                string rel = path.Substring(4).Replace('/', Path.DirectorySeparatorChar);
                string full = Path.GetFullPath(Path.Combine(webRoot, rel));
                if (full.StartsWith(webRoot, StringComparison.OrdinalIgnoreCase) && File.Exists(full))
                {
                    data = File.ReadAllBytes(full);
                    type = MimeOf(full, uri.Query);
                }
            }
            else if (path.StartsWith("book/") || path.StartsWith("meta/"))
            {
                bool isMeta = path.StartsWith("meta/");
                string rest = path.Substring(5);
                int slash = rest.IndexOf('/');
                if (slash > 0)
                {
                    int tk;
                    string inner = rest.Substring(slash + 1);
                    if (int.TryParse(rest.Substring(0, slash), out tk) && tk == token)
                    {
                        if (isMeta) { if (inner == "sizes.json") { data = SizesJson(); type = "application/json"; } }
                        else
                        {
                            data = ReadEntry(inner);
                            type = MimeOf(inner, uri.Query);
                            // many EPUB 2 books keep XHTML in .html files (with <a id="x"/>, which the HTML parser
                            // would read as an open tag): serve those as XHTML
                            if (data != null && type == "text/html" && !uri.Query.Contains("as=html") && LooksLikeXhtml(data)) type = "application/xhtml+xml";
                        }
                    }
                }
            }
            if (data == null)
            {
                e.Response = web.CoreWebView2.Environment.CreateWebResourceResponse(null, 404, "Not Found", "Content-Type: text/plain");
                return;
            }
            string headers = "Content-Type: " + type + "\r\nContent-Length: " + data.Length + "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *";
            e.Response = web.CoreWebView2.Environment.CreateWebResourceResponse(new MemoryStream(data), 200, "OK", headers);
        }
        catch (Exception ex)
        {
            e.Response = web.CoreWebView2.Environment.CreateWebResourceResponse(
                new MemoryStream(Encoding.UTF8.GetBytes(ex.Message)), 500, "Error", "Content-Type: text/plain");
        }
    }

    byte[] ReadEntry(string name)
    {
        lock (zipLock)
        {
            if (zip == null) return null;
            ZipArchiveEntry en;
            if (!entries.TryGetValue(name, out en) && !entriesLower.TryGetValue(name.ToLowerInvariant(), out en)) return null;
            using (var s = en.Open())
            using (var ms = new MemoryStream())
            {
                s.CopyTo(ms);
                return ms.ToArray();
            }
        }
    }

    byte[] SizesJson()
    {
        var sb = new StringBuilder("{");
        lock (zipLock)
        {
            if (zip == null) return null;
            bool first = true;
            foreach (var kv in entries)
            {
                if (!first) sb.Append(',');
                first = false;
                sb.Append(JsonString(kv.Key)).Append(':').Append(kv.Value.Length);
            }
        }
        sb.Append('}');
        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    static bool LooksLikeXhtml(byte[] data)
    {
        string head = Encoding.UTF8.GetString(data, 0, Math.Min(data.Length, 2048));
        return head.Contains("http://www.w3.org/1999/xhtml") || head.TrimStart('﻿', ' ', '\r', '\n', '\t').StartsWith("<?xml");
    }

    static string MimeOf(string name, string query)
    {
        string ext = Path.GetExtension(name).ToLowerInvariant();
        // ?as=html lets the reader re-load a malformed XHTML chapter with the forgiving HTML parser
        if (query != null && query.Contains("as=html")) return "text/html; charset=utf-8";
        switch (ext)
        {
            case ".html": case ".htm": return "text/html";
            case ".xhtml": case ".xht": return "application/xhtml+xml";
            case ".xml": case ".opf": case ".ncx": return "application/xml";
            case ".css": return "text/css";
            case ".js": return "text/javascript";
            case ".json": return "application/json";
            case ".svg": return "image/svg+xml";
            case ".png": return "image/png";
            case ".jpg": case ".jpeg": return "image/jpeg";
            case ".gif": return "image/gif";
            case ".webp": return "image/webp";
            case ".ico": return "image/x-icon";
            case ".ttf": return "font/ttf";
            case ".otf": return "font/otf";
            case ".woff": return "font/woff";
            case ".woff2": return "font/woff2";
            case ".mp3": return "audio/mpeg";
            case ".mp4": case ".m4v": return "video/mp4";
            case ".txt": return "text/plain; charset=utf-8";
            default: return "application/octet-stream";
        }
    }

    // ---------- books ----------

    bool OpenBook(string path)
    {
        try
        {
            path = Path.GetFullPath(path);
            var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var z = new ZipArchive(fs, ZipArchiveMode.Read, false);
            var map = new Dictionary<string, ZipArchiveEntry>(StringComparer.Ordinal);
            var lower = new Dictionary<string, ZipArchiveEntry>(StringComparer.Ordinal);
            foreach (var en in z.Entries)
            {
                string n = en.FullName.Replace('\\', '/');
                map[n] = en;
                lower[n.ToLowerInvariant()] = en;
            }
            if (!map.ContainsKey("META-INF/container.xml") && !lower.ContainsKey("meta-inf/container.xml"))
            {
                z.Dispose();
                throw new InvalidDataException("O arquivo não tem META-INF/container.xml: não parece um EPUB.");
            }
            lock (zipLock)
            {
                if (zip != null) zip.Dispose();
                zip = z;
                entries = map;
                entriesLower = lower;
                bookPath = path;
                token++;
            }
            Post("book", token.ToString(), bookPath);
            return true;
        }
        catch (Exception ex)
        {
            Post("error", "Não foi possível abrir " + Path.GetFileName(path) + ": " + ex.Message);
            return false;
        }
    }

    void CloseBook()
    {
        lock (zipLock)
        {
            if (zip != null) zip.Dispose();
            zip = null;
        }
    }

    void ShowOpenDialog()
    {
        using (var dlg = new OpenFileDialog())
        {
            dlg.Filter = "Livros EPUB (*.epub)|*.epub|Todos os arquivos (*.*)|*.*";
            dlg.Title = "Abrir livro";
            if (bookPath != null) dlg.InitialDirectory = Path.GetDirectoryName(bookPath);
            if (dlg.ShowDialog(this) == DialogResult.OK) OpenBook(dlg.FileName);
        }
    }

    // ---------- messages from the page: "command|arg" ----------

    void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string msg;
        try { msg = e.TryGetWebMessageAsString(); } catch { return; }
        if (msg == null) return;
        int bar = msg.IndexOf('|');
        string cmd = bar < 0 ? msg : msg.Substring(0, bar);
        string arg = bar < 0 ? "" : msg.Substring(bar + 1);
        switch (cmd)
        {
            case "ready":
                pageReady = true;
                if (pendingFile != null) { string f = pendingFile; pendingFile = null; OpenBook(f); }
                else if (bookPath != null) Post("book", token.ToString(), bookPath);
                else Post("nobook");
                break;
            case "open": ShowOpenDialog(); break;
            case "drop":
                {
                    var objs = e.AdditionalObjects;
                    if (objs == null) break;
                    for (int k = 0; k < objs.Count; k++)
                    {
                        var f = objs[k] as CoreWebView2File;
                        if (f != null && f.Path.EndsWith(".epub", StringComparison.OrdinalIgnoreCase)) { OpenBook(f.Path); return; }
                    }
                    Post("error", "Só arquivos .epub podem ser abertos.");
                }
                break;
            case "openpath":
                if (File.Exists(arg)) OpenBook(arg);
                else Post("missing", arg);
                break;
            case "zoom": zoomSetting = arg; ApplyZoom(); break;
            case "external": OpenExternal(arg); break;
            case "fullscreen": SetFullScreen(!fullScreen); break;
            case "exitfullscreen": SetFullScreen(false); break;
            case "reveal":
                if (File.Exists(arg)) Process.Start("explorer.exe", "/select,\"" + arg + "\"");
                break;
        }
    }

    void Post(params string[] parts)
    {
        if (web.CoreWebView2 == null || !pageReady) return;
        web.CoreWebView2.PostWebMessageAsString(string.Join("|", parts));
    }

    // ---------- navigation guards ----------

    void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
    {
        string u = e.Uri ?? "";
        if (u.StartsWith(Host)) return;
        e.Cancel = true;
        if (u.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
        {
            // a file dropped on the window
            try
            {
                string local = new Uri(u).LocalPath;
                if (local.EndsWith(".epub", StringComparison.OrdinalIgnoreCase)) OpenBook(local);
                else Post("error", "Só arquivos .epub podem ser abertos.");
            }
            catch { }
            return;
        }
        OpenExternal(u);
    }

    void OnFrameNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
    {
        string u = e.Uri ?? "";
        if (u.StartsWith(Host) || u.StartsWith("about:") || u.StartsWith("data:")) return;
        e.Cancel = true;
        if (u.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
        {
            try { string local = new Uri(u).LocalPath; if (local.EndsWith(".epub", StringComparison.OrdinalIgnoreCase)) OpenBook(local); } catch { }
            return;
        }
        OpenExternal(u);
    }

    static void OpenExternal(string url)
    {
        if (url == null) return;
        if (!(url.StartsWith("http://") || url.StartsWith("https://") || url.StartsWith("mailto:"))) return;
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    // ---------- interface scale ----------
    // "auto": on a 4K-wide monitor the reader should look at least as large as at 150% Windows scaling;
    // at 150% and above (or on smaller monitors) the page is left at the Windows scale.
    string zoomSetting = "auto";

    [DllImport("user32.dll")]
    static extern uint GetDpiForWindow(IntPtr hwnd);

    void ApplyZoom()
    {
        if (web.CoreWebView2 == null) return;
        double z = 1.0;
        if (zoomSetting == "auto" || string.IsNullOrEmpty(zoomSetting))
        {
            double scale = 1.0;
            try { scale = GetDpiForWindow(Handle) / 96.0; } catch { }
            if (scale <= 0) scale = 1.0;
            int physWidth = Screen.FromControl(this).Bounds.Width;   // physical pixels (the process is per-monitor DPI aware)
            if (physWidth >= 3400) z = Math.Max(1.0, 1.5 / scale);
        }
        else
        {
            double v;
            if (double.TryParse(zoomSetting, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out v))
                z = Math.Max(0.5, Math.Min(3.0, v));
        }
        if (Math.Abs(web.ZoomFactor - z) > 0.001) web.ZoomFactor = z;
    }

    protected override void OnResizeEnd(EventArgs e) { base.OnResizeEnd(e); ApplyZoom(); }   // moved to another monitor

    // ---------- window ----------

    void SetFullScreen(bool on)
    {
        if (on == fullScreen) return;
        fullScreen = on;
        if (on)
        {
            stateBeforeFull = WindowState;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            WindowState = stateBeforeFull;
        }
        Post("fullscreen", on ? "1" : "0");
    }

    protected override bool ProcessCmdKey(ref Message m, Keys keyData)
    {
        if (keyData == Keys.F11) { SetFullScreen(!fullScreen); return true; }
        if (keyData == Keys.Escape && fullScreen) { SetFullScreen(false); return true; }
        if (keyData == (Keys.Control | Keys.O)) { ShowOpenDialog(); return true; }
        return base.ProcessCmdKey(ref m, keyData);
    }

    string BoundsFile { get { return Path.Combine(dataDir, "window.txt"); } }

    void RestoreBounds_()
    {
        var wa = Screen.PrimaryScreen.WorkingArea;
        Rectangle r = new Rectangle(wa.Left + wa.Width / 8, wa.Top + wa.Height / 12, wa.Width * 3 / 4, wa.Height * 5 / 6);
        bool max = false;
        try
        {
            if (File.Exists(BoundsFile))
            {
                var p = File.ReadAllText(BoundsFile).Split(',');
                var saved = new Rectangle(int.Parse(p[0]), int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]));
                max = p.Length > 4 && p[4] == "1";
                foreach (var s in Screen.AllScreens)
                    if (s.WorkingArea.IntersectsWith(saved) && saved.Width >= 400 && saved.Height >= 300) { r = saved; break; }
            }
        }
        catch { }
        Bounds = r;
        if (max) WindowState = FormWindowState.Maximized;
    }

    void SaveBounds()
    {
        try
        {
            if (fullScreen) return;
            Rectangle r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            File.WriteAllText(BoundsFile, string.Format("{0},{1},{2},{3},{4}", r.X, r.Y, r.Width, r.Height,
                WindowState == FormWindowState.Maximized ? "1" : "0"));
        }
        catch { }
    }

    static string JsonString(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }
}
