using System;
using System.IO;

namespace Nassaj
{
    /// <summary>What only a test build can do. The user build contains none of the values (ADR-276 R8).</summary>
    internal static class TestBuild
    {
#if NASSAJ_TEST_BUILD
        public static readonly string BrowserArguments = "--remote-debugging-port=9333 --use-fake-device-for-media-stream";
        public static readonly string Language = Environment.GetEnvironmentVariable("NASSAJ_TEST_LANGUAGE");

        /// <summary>The rights that the launcher is told of: "1" raised, "0" ordinary; otherwise the real ones.</summary>
        public static bool? Raised
        {
            get
            {
                var wanted = Environment.GetEnvironmentVariable("NASSAJ_TEST_RAISED");
                return string.IsNullOrEmpty(wanted) ? (bool?)null : wanted == "1";
            }
        }

        /// <summary>While the named file exists, WebView2 is looked for in a folder without one, so its own "not found" error comes.</summary>
        public static string BrowserFolder => File.Exists(Environment.GetEnvironmentVariable("NASSAJ_TEST_NO_WEBVIEW2") ?? "") ? @"C:\no-webview2-here" : null;
#else
        public static readonly string BrowserArguments = null;
        public static readonly string Language = null;
        public static bool? Raised => null;
        public static string BrowserFolder => null;
#endif
    }
}
