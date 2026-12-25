using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Nassaj
{
    /// <summary>
    /// One window with one WebView2 control. This is the only place that makes a control, so no window, a new
    /// one of the page included, can miss a rule of ADR-276 D1. Until the page is there it shows its own text.
    /// </summary>
    internal sealed class BrowserWindow : Form
    {
        private const int MaxReloads = 3;
        private static readonly TimeSpan ReloadPeriod = TimeSpan.FromMinutes(1);
        private static readonly Color Background = Color.FromArgb(0x0f, 0x17, 0x29);
        private static readonly Color Foreground = Color.FromArgb(0xe7, 0xe9, 0xee);

        private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Background };
        private readonly TableLayoutPanel cover = new TableLayoutPanel { ColumnCount = 1, RowCount = 4, BackColor = Background, ForeColor = Foreground };
        private readonly Label notice = new Label { AutoSize = true, Anchor = AnchorStyles.None, MaximumSize = new Size(440, 0), TextAlign = ContentAlignment.MiddleCenter, Text = Words.Starting };
        private readonly FlowLayoutPanel buttons = new FlowLayoutPanel { AutoSize = true, Anchor = AnchorStyles.None, WrapContents = false, Visible = false, Margin = new Padding(0, 16, 0, 0) };
        private readonly Button download = CoverButton(Words.Download);
        private readonly Button again = CoverButton(Words.TryAgain);
        private readonly Func<Task<CoreWebView2Environment>> environment;
        private readonly Action<string> onMessage;
        private readonly Queue<DateTime> reloads = new Queue<DateTime>();
        private bool gone;

        /// <param name="environment">Shared by all windows; may come later than the window.</param>
        /// <param name="origin">The only address that may be shown.</param>
        /// <param name="onMessage">Receives the messages of the launcher page as JSON; null for the application, which has no way to send one.</param>
        public BrowserWindow(Func<Task<CoreWebView2Environment>> environment, Uri origin, Action<string> onMessage = null)
        {
            this.environment = environment;
            Origin = origin;
            this.onMessage = onMessage;
            SuspendLayout();
            AutoScaleDimensions = new SizeF(96, 96);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = "Nassaj";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = Background;
            MinimumSize = new Size(400, 480);
            ClientSize = onMessage == null ? new Size(1280, 820) : new Size(620, 820);
            StartPosition = FormStartPosition.CenterScreen;
            AddCover();
            Controls.Add(view);
            ResumeLayout(true);
        }

        public Uri Origin { get; }

        /// <summary>The control's browser; null before `Prepare`.</summary>
        public CoreWebView2 Core => view.CoreWebView2;

        /// <summary>The control is of no use any more. True when the user asked for a new one.</summary>
        public event Action<bool> Lost;

        /// <summary>Make the control and bind it to every rule before it shows anything. False when there is none.</summary>
        public async Task<bool> Prepare()
        {
            try
            {
                await view.EnsureCoreWebView2Async(await environment());
            }
            catch (WebView2RuntimeNotFoundException)
            {
                if (!gone) Fail("webview2-missing", "", Words.Missing);
                return false;
            }
            catch (Exception error)
            {
                // With a new profile the first control may take longer than the server; the window is closed meanwhile.
                if (!gone) Fail("control-failed", error.GetType().Name + " " + error.HResult.ToString("x8"));
                return false;
            }
            if (gone) return false;
            ApplySettings(Core.Settings);
            BindEvents();
            Log.Write("control-ready", Origin.Host);
            return true;
        }

        /// <summary>Take the own text away: the page has something to show.</summary>
        public void Reveal()
        {
            cover.Visible = false;
            if (ActiveForm == this) FocusPage();
        }

        /// <summary>Restore and activate, after a second start of the program, for a question or a clicked notification.</summary>
        public void BringForward()
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }

        /// <summary>Whoever opens Nassaj or comes back to it can type at once, without a click into the page.</summary>
        protected override void OnActivated(EventArgs e)
        {
            base.OnActivated(e);
            FocusPage();
        }

        /// <summary>Give the keyboard to the page; the page itself remembers in which field it was.</summary>
        private void FocusPage()
        {
            // A question of the browser itself, such as the one before a folder, would close when it loses the keyboard.
            if (gone || cover.Visible || Core == null || view.ContainsFocus) return;
            ActiveControl = view;
            view.Focus();
        }

        /// <summary>A screen smaller than the window, for example at 150 percent, still shows all of it.</summary>
        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            var room = Screen.FromControl(this).WorkingArea;
            if (Width <= room.Width && Height <= room.Height) return;
            Size = new Size(Math.Min(Width, room.Width), Math.Min(Height, room.Height));
            Location = new Point(room.X + (room.Width - Width) / 2, room.Y + (room.Height - Height) / 2);
        }

        /// <summary>The aborted start of a control ends inside this call, when IsDisposed is not true yet.</summary>
        protected override void Dispose(bool disposing)
        {
            gone = true;
            base.Dispose(disposing);
        }

        private void AddCover()
        {
            cover.RightToLeft = Words.Arabic ? RightToLeft.Yes : RightToLeft.No;
            cover.Font = new Font(SystemFonts.MessageBoxFont.FontFamily, 13);
            cover.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
            cover.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cover.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cover.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
            cover.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            cover.Controls.Add(notice, 0, 1);
            cover.Controls.Add(buttons, 0, 2);
            buttons.Controls.AddRange(new Control[] { again, download });
            again.Click += (sender, e) => Lost?.Invoke(true);
            download.Click += (sender, e) => Shell.Open(BrowserRuntime.DownloadPage);
            cover.Bounds = ClientRectangle;
            cover.Anchor = AnchorStyles.Left | AnchorStyles.Top | AnchorStyles.Right | AnchorStyles.Bottom;
            Controls.Add(cover); // Above the control, which is added after it.
        }

        private static Button CoverButton(string text) =>
            new Button { AutoSize = true, Text = text, FlatStyle = FlatStyle.Flat, Padding = new Padding(12, 4, 12, 4), Margin = new Padding(6, 0, 6, 0) };

        /// <summary>Say so in the window itself, with a way to try again.</summary>
        private void Fail(string what, string detail, string text = null)
        {
            Log.Write(what, detail);
            notice.Text = text ?? Words.Failed;
            download.Visible = text == Words.Missing;
            buttons.Visible = true;
            cover.Visible = true;
        }

        private void ApplySettings(CoreWebView2Settings settings)
        {
            settings.AreDevToolsEnabled = false;
            settings.AreHostObjectsAllowed = false;
            settings.IsWebMessageEnabled = onMessage != null;
            settings.IsStatusBarEnabled = false;
            settings.IsPasswordAutosaveEnabled = false;
            settings.IsGeneralAutofillEnabled = false;
            settings.IsSwipeNavigationEnabled = false;
            // As in the Electron window: Ctrl+R, Ctrl+F and Ctrl+P belong to the terminal and the editor.
            settings.AreBrowserAcceleratorKeysEnabled = false;
        }

        private void BindEvents()
        {
            Core.NavigationStarting += OnNavigation;
            Core.NewWindowRequested += OnNewWindow;
            Core.PermissionRequested += OnPermission;
            Core.ScreenCaptureStarting += OnScreenCapture;
            Core.LaunchingExternalUriScheme += OnExternalScheme;
            Core.WebMessageReceived += OnWebMessage;
            Core.ProcessFailed += OnProcessFailed;
            Core.DocumentTitleChanged += (sender, e) => Text = string.IsNullOrEmpty(Core.DocumentTitle) ? "Nassaj" : Core.DocumentTitle;
            Core.WindowCloseRequested += (sender, e) => Close();
            Core.DownloadStarting += (sender, e) => Log.Write("download", e.ResultFilePath);
            Core.NavigationCompleted += OnNavigated;
        }

        private void OnNavigated(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            Log.Write("navigated", PlaceOf(Core.Source) + (e.IsSuccess ? "" : " " + e.WebErrorStatus));
            // The launcher page is empty until it has its first state.
            if (onMessage == null) Reveal();
        }

        /// <summary>True only for a page of exactly this scheme, host and port, without a user name in the address.</summary>
        private bool IsLocal(string address) => Uri.TryCreate(address, UriKind.Absolute, out var target)
            && target.Scheme == Origin.Scheme && target.Host == Origin.Host && target.Port == Origin.Port && target.UserInfo.Length == 0;

        private void OnNavigation(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            // The page writes its own document into a blank window (editor preview).
            if (IsLocal(e.Uri) || e.Uri == "about:blank") return;
            e.Cancel = true;
            Log.Write("navigation-refused", (e.IsRedirected ? "redirect " : "") + PlaceOf(e.Uri));
            OpenInBrowser(e.Uri);
        }

        private async void OnNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            if (!IsLocal(e.Uri) && e.Uri != "about:blank")
            {
                Log.Write("window-refused", PlaceOf(e.Uri));
                OpenInBrowser(e.Uri);
                return;
            }
            using (e.GetDeferral())
            {
                var window = new BrowserWindow(environment, Origin);
                window.Lost += again => window.Dispose();
                window.Show();
                // Every setting and rule is bound before the page gets the window.
                if (await window.Prepare()) e.NewWindow = window.Core;
            }
        }

        /// <summary>
        /// Everything is refused and never remembered, except that our own page may save several files after one click.
        /// WebView2 reports such a click as not made by the user, and a refusal would end every later download until the
        /// page is loaded again (both seen on Windows, 2026-12-25), so the address of the page alone decides.
        /// </summary>
        private void OnPermission(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            var allowed = e.PermissionKind == CoreWebView2PermissionKind.MultipleAutomaticDownloads && IsLocal(e.Uri);
            e.State = allowed ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
            e.SavesInProfile = false;
            e.Handled = true;
            Log.Write(allowed ? "permission-allowed" : "permission-refused", e.PermissionKind.ToString());
        }

        /// <summary>Screen capture is not among the permissions; it has its own event.</summary>
        private static void OnScreenCapture(object sender, CoreWebView2ScreenCaptureStartingEventArgs e)
        {
            e.Cancel = true;
            e.Handled = true;
            Log.Write("capture-refused");
        }

        /// <summary>Without this WebView2 offers to open links like ms-settings: in the program that owns them.</summary>
        private static void OnExternalScheme(object sender, CoreWebView2LaunchingExternalUriSchemeEventArgs e)
        {
            e.Cancel = true;
            Log.Write("scheme-refused", PlaceOf(e.Uri));
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (onMessage != null && IsLocal(e.Source)) onMessage(e.WebMessageAsJson);
            else Log.Write("page-message-refused", PlaceOf(e.Source));
        }

        /// <summary>A page that ended is loaded again, a browser that ended needs a new control. WebView2 replaces its other processes itself.</summary>
        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            Log.Write("process-failed", e.ProcessFailedKind.ToString());
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) Lost?.Invoke(false);
            if (e.ProcessFailedKind != CoreWebView2ProcessFailedKind.RenderProcessExited) return;
            var now = DateTime.UtcNow;
            while (reloads.Count > 0 && now - reloads.Peek() > ReloadPeriod) reloads.Dequeue();
            if (reloads.Count == MaxReloads)
            {
                Fail("page-failed", "again and again");
                return;
            }
            reloads.Enqueue(now);
            Core.Reload();
        }

        /// <summary>An address for the log: no path and no query, which may name a conversation or hold a token.</summary>
        private static string PlaceOf(string address) => !Uri.TryCreate(address, UriKind.Absolute, out var target) ? "?"
            : target.Host.Length > 0 ? target.GetLeftPart(UriPartial.Authority) : target.Scheme + ":";

        /// <summary>Only web pages reach the browser of the user; a file or a Windows settings link never does.</summary>
        private static void OpenInBrowser(string address)
        {
            if (!Uri.TryCreate(address, UriKind.Absolute, out var target)) return;
            if (target.Scheme != Uri.UriSchemeHttp && target.Scheme != Uri.UriSchemeHttps) return;
            Shell.Open(target.AbsoluteUri);
        }
    }

    /// <summary>What Windows opens for the user.</summary>
    internal static class Shell
    {
        /// <summary>Hand a web address to the browser of the user; a computer without one is no reason to fail.</summary>
        public static void Open(string address)
        {
            try
            {
                Process.Start(new ProcessStartInfo(address) { UseShellExecute = true });
            }
            catch (System.ComponentModel.Win32Exception error)
            {
                Log.Write("no-browser", error.NativeErrorCode.ToString());
            }
        }
    }
}
