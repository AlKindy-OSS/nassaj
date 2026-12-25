using System;
using System.Collections;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

[assembly: AssemblyTitle("Nassaj")]
[assembly: AssemblyProduct("Nassaj")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace Nassaj
{
    /// <summary>The Windows desktop edition of Nassaj: windows only, the launcher decides (ADR-276 D1, PROTOCOL.md).</summary>
    internal static class Program
    {
        /// <summary>The same name as in product.cjs, so windows and shortcuts share one taskbar button.</summary>
        public const string AppId = "tech.alkindy.nassaj";

        [STAThread]
        private static void Main()
        {
            RemoveBrowserOverrides();
            using (var instance = SingleInstance.Acquire(AppId))
            {
                if (instance == null) return;
                AppDomain.CurrentDomain.UnhandledException += (sender, e) => Log.Write("crash", e.ExceptionObject.ToString());
                // The dialog of Windows Forms would block the window, so neither the user nor an update could close it.
                Application.ThreadException += (sender, e) => Log.Write("error", e.Exception.ToString());
                Marshal.ThrowExceptionForHR(SetCurrentProcessExplicitAppUserModelID(AppId));
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var host = new WindowHost(instance)) Application.Run(host);
                Log.Write("ended");
            }
        }

        /// <summary>WEBVIEW2_* variables could open a debugging port or name another browser; nothing outside decides that.</summary>
        private static void RemoveBrowserOverrides()
        {
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                var name = (string)entry.Key;
                if (name.StartsWith("WEBVIEW2_", StringComparison.OrdinalIgnoreCase)) Environment.SetEnvironmentVariable(name, null);
            }
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
    }

    /// <summary>Folders of the installation and of the user.</summary>
    internal static class Places
    {
        public static readonly string Resources = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "resources");

        /// <summary>What belongs to this computer only and never roams: the browser profile and the log of the window.</summary>
        public static readonly string Local = Path.Combine(LocalData(), "Nassaj");

        public static readonly string BrowserProfile = Path.Combine(Local, "webview");

        /// <summary>The variable that the launcher reads as well; .NET alone would answer "" for a folder that is not there yet.</summary>
        private static string LocalData()
        {
            var folder = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            return !string.IsNullOrEmpty(folder) && Path.IsPathRooted(folder)
                ? folder
                : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.DoNotVerify);
        }
    }

    /// <summary>The few sentences that must be there before, or without, the launcher.</summary>
    internal static class Words
    {
        /// <summary>The display language of Windows: `ar` or `en`.</summary>
        public static readonly string Language = TestBuild.Language ?? (CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ar" ? "ar" : "en");
        public static readonly bool Arabic = Language == "ar";

        public static readonly string Starting = Arabic ? "جارٍ تشغيل نسّاج…" : "Starting Nassaj…";
        public static readonly string Failed = Arabic ? "تعذّر عرض صفحة نسّاج." : "Nassaj could not show its page.";
        public static readonly string TryAgain = Arabic ? "إعادة المحاولة" : "Try again";
        public static readonly string Missing = Arabic
            ? "يحتاج نسّاج إلى WebView2، وهو جزء من ويندوز يعرض نافذته، ولا يوجد على هذا الجهاز. نزّله من مايكروسوفت وثبّته، ثم اضغط «إعادة المحاولة»."
            : "Nassaj needs WebView2, the part of Windows that shows its window. It is missing on this computer. Download it from Microsoft and install it, then choose \"Try again\".";
        public static readonly string Download = Arabic ? "تنزيل من مايكروسوفت" : "Download from Microsoft";
    }
}
