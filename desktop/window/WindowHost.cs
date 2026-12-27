using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace Nassaj
{
    /// <summary>Shows what the launcher says and tells it what the user and Windows do; see PROTOCOL.md for every message.</summary>
    internal sealed class WindowHost : ApplicationContext
    {
        private const string User = "user", WindowsItself = "windows";
        private const int CloseAnswerMs = 10_000;
        private const int EndOfSessionMs = 4000;
        private const int NoticeMs = 10_000;
        private static readonly Uri ScreenOrigin = new Uri("https://launcher.nassaj.example/");

        /// <summary>Messages of the launcher page that go to the launcher as they are.</summary>
        private static readonly string[] PageActions = { "install-component", "restore-database", "retry", "show-log", "open-update" };

        private readonly SynchronizationContext ui = new WindowsFormsSynchronizationContext();
        private readonly SingleInstance instance;
        private readonly SessionWindow session = new SessionWindow();
        private readonly NotifyIcon notice = new NotifyIcon { Text = "Nassaj", Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) };
        private readonly System.Windows.Forms.Timer closeLimit = new System.Windows.Forms.Timer { Interval = CloseAnswerMs };

        private LauncherProcess launcher;
        private Task<CoreWebView2Environment> environment;
        private BrowserWindow screen;
        private BrowserWindow app;
        private Question question;
        /// <summary>What the launcher wants to be seen: the port, or else the state of its page.</summary>
        private int? port;
        private Dictionary<string, object> state;
        private bool pageReady;
        private string noticeId;
        private bool closing;
        private bool quitting;

        public WindowHost(SingleInstance instance)
        {
            this.instance = instance;
            SynchronizationContext.SetSynchronizationContext(ui);
            closeLimit.Tick += (sender, e) => AcceptClosing();
            session.Ending += OnSessionEnding;
            session.Resumed += () => launcher?.Send(new { type = "resumed" });
            instance.StartedAgain += () => ui.Post(ignored => { Log.Write("second-start"); BringForward(); }, null);
            notice.BalloonTipShown += (sender, e) => Log.Write("notification-shown");
            notice.BalloonTipClicked += (sender, e) => OnNoticeClicked();
            notice.BalloonTipClosed += (sender, e) => notice.Visible = false;
            ui.Post(ignored => Start(), null);
        }

        private BrowserWindow Front => app ?? screen;

        private void Start()
        {
            Log.Write("started", Words.Language);
            environment = OpenBrowserAfterLauncher();
            Refresh();
            instance.Listen();
        }

        /// <summary>The launcher first: a faulty or missing WebView2 must not keep an update from being offered (R6).</summary>
        private async Task<CoreWebView2Environment> OpenBrowserAfterLauncher()
        {
            await Task.Yield(); // The window with its own text comes before anything that takes time.
            await StartLauncher();
            return await BrowserRuntime.Open();
        }

        // --- The launcher

        private async Task StartLauncher()
        {
            var proxy = await LauncherEnvironment.WindowsProxy();
            try
            {
                launcher = new LauncherProcess(proxy);
            }
            catch (Win32Exception error)
            {
                Log.Write("launcher-not-started", error.NativeErrorCode.ToString());
                ShowLauncherStopped();
                return;
            }
            launcher.Send(new { type = "hello", protocol = 1, language = Words.Language, elevated = Rights.AreRaised });
            Follow(launcher);
        }

        private async void Follow(LauncherProcess current)
        {
            try
            {
                Message message;
                while ((message = await current.Next()) != null) Receive(message);
            }
            catch (Exception error)
            {
                // Whatever a message broke: only the steps below notice the end of the launcher, and without them the X does nothing.
                // The text of any other exception may hold a value of the message, so its type is enough.
                Log.Write("launcher-defect", error is ProtocolException ? error.Message : error.GetType().Name);
                if (!(error is ProtocolException)) state = null; // It may be what cannot be shown; the error page builds on it.
                current.Kill();
            }
            await current.End();
            OnLauncherEnded();
        }

        private void OnLauncherEnded()
        {
            var expected = quitting || closing;
            Log.Write("launcher-ended", expected ? "expected" : "unexpected");
            launcher = null;
            session.Reason = null;
            if (expected) ExitThread();
            else ShowLauncherStopped();
        }

        private void ShowLauncherStopped()
        {
            var last = state ?? new Dictionary<string, object> { ["language"] = Words.Language };
            Show(new Dictionary<string, object>(last) { ["name"] = "error", ["code"] = "desktop_launcher_stopped" });
        }

        private void Receive(Message message)
        {
            if (message.Type == "preparing")
            {
                session.Reason = message.TextOrNull("reason");
                return;
            }
            if (quitting) return; // Nothing else means anything once the windows are gone.
            switch (message.Type)
            {
                case "screen": Show(message.State); break;
                case "open": Open(message.Port); break;
                case "focus": BringForward(); break;
                case "notify": Notify(message.Text("id"), message.Text("title"), message.Text("text")); break;
                case "ask": Ask(message); break;
                case "quit": Quit(); break;
                default: throw new ProtocolException("unknown type");
            }
        }

        // --- What is seen

        private void Show(Dictionary<string, object> next)
        {
            state = next;
            port = null;
            Refresh();
        }

        private void Open(int next)
        {
            port = next;
            Refresh();
        }

        /// <summary>Make the windows match `port` and `state`. The new window comes before the old one goes, so Nassaj never leaves the taskbar.</summary>
        private void Refresh()
        {
            if (port is int wanted)
            {
                if (app?.Origin.Port == wanted) return;
                CancelQuestion();
                var last = app;
                OpenApp(wanted);
                Remove(ref last);
                Remove(ref screen);
            }
            else if (screen != null)
            {
                PostState();
            }
            else
            {
                CancelQuestion();
                OpenScreen();
                CloseOthers();
            }
        }

        private async void OpenScreen()
        {
            pageReady = false;
            var window = screen = Add(new BrowserWindow(() => environment, ScreenOrigin, FromPage));
            if (!await window.Prepare()) return;
            window.Core.SetVirtualHostNameToFolderMapping(ScreenOrigin.Host, Path.Combine(Places.Resources, "launcher", "screen"), CoreWebView2HostResourceAccessKind.DenyCors);
            window.Core.Navigate(ScreenOrigin + "index.html");
        }

        /// <summary>The launcher page and its bridge are gone before the control of the application exists: `Prepare` begins after this returns.</summary>
        private async void OpenApp(int next)
        {
            var window = app = Add(new BrowserWindow(() => environment, new Uri("http://127.0.0.1:" + next + "/")));
            await Task.Yield();
            if (await window.Prepare()) window.Core.Navigate(window.Origin.AbsoluteUri);
        }

        private BrowserWindow Add(BrowserWindow window)
        {
            window.FormClosing += OnClosing;
            window.Lost += askedFor => ui.Post(ignored => Recreate(window, askedFor), null);
            window.Show();
            return window;
        }

        /// <summary>The browser processes ended, or a control never came: a new environment and new windows, the server untouched.</summary>
        private void Recreate(BrowserWindow lost, bool askedFor)
        {
            if (quitting || lost != Front) return;
            Log.Write("recreate", askedFor ? "asked for" : "browser ended");
            CancelQuestion();
            environment = BrowserRuntime.Open();
            var (oldApp, oldScreen) = (app, screen);
            app = screen = null;
            Refresh();
            Remove(ref oldApp);
            Remove(ref oldScreen);
        }

        /// <summary>The page of the application, and every window it opened.</summary>
        private void CloseOthers()
        {
            app = null;
            foreach (var window in Application.OpenForms.OfType<BrowserWindow>().Where(window => window != screen).ToList()) window.Dispose();
        }

        private static void Remove(ref BrowserWindow window)
        {
            window?.Dispose();
            window = null;
        }

        private void BringForward()
        {
            Front?.BringForward();
            question?.Activate();
        }

        // --- The launcher page

        private void PostState()
        {
            if (!pageReady || state == null) return;
            screen.Core.PostWebMessageAsJson(Message.Serialize(new { type = "screen", state }));
            screen.Reveal();
        }

        /// <summary>Only the messages of PROTOCOL.md, built anew, so nothing else of the page reaches the launcher.</summary>
        private void FromPage(string json)
        {
            var message = Message.Parse(json);
            if (message?.Type == "ready")
            {
                pageReady = true;
                PostState();
            }
            else if (launcher == null)
            {
                if (message?.Type == "retry") StartAgain();
            }
            else if (message?.Type == "create-owner")
            {
                launcher.Send(new { type = message.Type, username = message.Text("username", true), password = message.Text("password", true) });
            }
            else if (message != null && PageActions.Contains(message.Type))
            {
                launcher.Send(new { type = message.Type });
            }
            else
            {
                Log.Write("page-message-refused", "type");
            }
        }

        private async void StartAgain()
        {
            Show(new Dictionary<string, object>(state) { ["name"] = "starting", ["code"] = null });
            await StartLauncher();
        }

        // --- Questions and notifications

        private void Ask(Message message)
        {
            if (question != null) throw new ProtocolException("ask: one at a time");
            var (id, buttons, preferred, cancel) = (message.Text("id"), message.Buttons, message.Text("default"), message.Text("cancel"));
            if (!new[] { preferred, cancel }.All(choice => buttons.Any(button => button.Key == choice))) throw new ProtocolException("ask: default or cancel");
            closeLimit.Stop();
            Front?.BringForward();
            question = new Question(Front, message.Text("title"), message.Text("text"), buttons, preferred, cancel, choice =>
            {
                question = null;
                if (choice == cancel) AcceptClosing();
                launcher?.Send(new { type = "answer", id, choice });
            });
            question.Ask();
        }

        private void CancelQuestion() => question?.Cancel();

        private void Notify(string id, string title, string text)
        {
            noticeId = id;
            notice.Visible = true;
            notice.ShowBalloonTip(NoticeMs, title, text, ToolTipIcon.None);
            Log.Write("notification-sent");
        }

        private void OnNoticeClicked()
        {
            notice.Visible = false;
            BringForward();
            launcher?.Send(new { type = "answer", id = noticeId, choice = "open" });
        }

        // --- The end

        private void OnClosing(object sender, FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.WindowsShutDown) return; // `session` hears of it, too.
            e.Cancel = true;
            RequestClose();
        }

        /// <summary>The launcher decides; without one there is nothing left to ask.</summary>
        private void RequestClose()
        {
            if (closing) return;
            closing = true;
            Log.Write("closing", User);
            if (launcher == null) Quit();
            else launcher.Send(new { type = "closing", by = User });
            closeLimit.Start();
        }

        /// <summary>Nassaj stays open, or the launcher never answered: the next X counts again.</summary>
        private void AcceptClosing()
        {
            closeLimit.Stop();
            closing = false;
        }

        /// <summary>The windows leave at once and a new start opens its own; this program ends when the launcher has.</summary>
        private void Quit()
        {
            if (quitting) return;
            quitting = true;
            closeLimit.Stop();
            Log.Write("quit");
            CancelQuestion();
            foreach (var window in Application.OpenForms.OfType<BrowserWindow>().ToList()) window.Dispose();
            app = screen = null;
            notice.Visible = false;
            instance.Release();
            if (launcher == null) ExitThread();
        }

        private void OnSessionEnding()
        {
            Log.Write("closing", WindowsItself);
            closing = true;
            launcher?.Send(new { type = "closing", by = WindowsItself });
            launcher?.WaitForEnd(EndOfSessionMs);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                notice.Dispose();
                session.Dispose();
                closeLimit.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
