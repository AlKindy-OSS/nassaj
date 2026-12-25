using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace Nassaj
{
    /// <summary>The WebView2 of this computer (ADR-276 D1).</summary>
    internal static class BrowserRuntime
    {
        /// <summary>Microsoft's page for a computer without it.</summary>
        public const string DownloadPage = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

        /// <summary>The environment that all windows share. The task fails with `WebView2RuntimeNotFoundException` when the computer has no WebView2.</summary>
        public static async Task<CoreWebView2Environment> Open()
        {
            Log.Write("webview2", CoreWebView2Environment.GetAvailableBrowserVersionString(TestBuild.BrowserFolder));
            // Reports of a crashed page stay on this computer.
            var options = new CoreWebView2EnvironmentOptions { AdditionalBrowserArguments = TestBuild.BrowserArguments, IsCustomCrashReportingEnabled = true };
            return await CoreWebView2Environment.CreateAsync(null, Places.BrowserProfile, options);
        }
    }
}
