using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace Nassaj
{
    /// <summary>`%LOCALAPPDATA%\Nassaj\window.log`: what the window did and what the launcher wrote as errors. One JSON object on each line.</summary>
    internal static class Log
    {
        private const long MaxBytes = 1_000_000;
        private const int MaxText = 4000;
        private static readonly string File = Path.Combine(Places.Local, "window.log");
        private static readonly int Process = System.Diagnostics.Process.GetCurrentProcess().Id;
        private static readonly object Gate = new object();

        /// <summary>Never pass a refused message or an address with a query here: they may hold a password or a token.</summary>
        public static void Write(string what, string detail = "")
        {
            if (detail.Length > MaxText) detail = detail.Substring(0, MaxText);
            var line = new JavaScriptSerializer().Serialize(new { at = DateTime.UtcNow.ToString("o"), pid = Process, what, detail }) + "\n";
            var bytes = new UTF8Encoding(false).GetBytes(line);
            lock (Gate)
            {
                try
                {
                    Append(bytes);
                }
                catch (Exception error) when (error is IOException || error is UnauthorizedAccessException)
                {
                    Debug.WriteLine(error); // A full or locked disk must not stop the window.
                }
            }
        }

        private static void Append(byte[] bytes)
        {
            Directory.CreateDirectory(Places.Local);
            if (new FileInfo(File) is var file && file.Exists && file.Length > MaxBytes)
            {
                System.IO.File.Delete(File + ".old");
                System.IO.File.Move(File, File + ".old");
            }
            // The next Nassaj may already write while this one still ends.
            using (var stream = new FileStream(File, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
                stream.Write(bytes, 0, bytes.Length);
        }
    }
}
