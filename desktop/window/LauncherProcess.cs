using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;

namespace Nassaj
{
    /// <summary>
    /// The launcher as a child process, one JSON object per line on its standard input and output (PROTOCOL.md).
    /// It ends by itself when this program disappears, because its input then closes.
    /// </summary>
    internal sealed class LauncherProcess
    {
        /// <summary>The certificates that Windows trusts, and the proxy variables.</summary>
        private const string NodeOptions = "--use-system-ca --use-env-proxy ";
        private const int MaxLine = 1_000_000;
        private const int EndLimitMs = 5000;

        private readonly Process process;
        private readonly Stream input;

        /// <summary>Start it with the Node of the package; throws when Windows refuses to.</summary>
        public LauncherProcess(string proxy)
        {
            var runtime = Path.Combine(Places.Resources, "runtime");
            process = new Process { StartInfo = new ProcessStartInfo(Path.Combine(runtime, "node.exe"),
                NodeOptions + "\"" + Path.Combine(Places.Resources, "launcher", "main.cjs") + "\"")
            {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = runtime,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            } };
            LauncherEnvironment.Apply(process.StartInfo.EnvironmentVariables, proxy);
            process.ErrorDataReceived += (sender, e) => { if (!string.IsNullOrEmpty(e.Data)) Log.Write("launcher-error", e.Data); };
            process.Start();
            process.BeginErrorReadLine();
            // .NET Framework has no setting for the encoding of this stream and would use that of the console.
            input = process.StandardInput.BaseStream;
            Log.Write("launcher", process.Id.ToString());
        }

        /// <summary>The next message, or null when the launcher closed its output. A line that is no message is skipped.</summary>
        public async Task<Message> Next()
        {
            string line;
            while ((line = await process.StandardOutput.ReadLineAsync()) != null)
            {
                if (line.Length > MaxLine) throw new ProtocolException("line too long");
                var message = Message.Parse(line);
                if (message != null) return message;
                Log.Write("stray-line");
            }
            return null;
        }

        /// <summary>Send one message; nothing happens when the launcher has ended, because `Next` tells that.</summary>
        public void Send(object message)
        {
            var bytes = new UTF8Encoding(false).GetBytes(Message.Serialize(message) + "\n");
            try
            {
                input.Write(bytes, 0, bytes.Length);
                input.Flush();
            }
            catch (IOException)
            {
                Log.Write("launcher-gone");
            }
        }

        /// <summary>Wait for its end after the output closed; one that stays without an output is of no use and is ended.</summary>
        public async Task End()
        {
            if (!await Task.Run(() => process.WaitForExit(EndLimitMs))) Kill();
        }

        /// <summary>True when it ended within the time, without letting go of the thread.</summary>
        public bool WaitForEnd(int limitMs) => process.WaitForExit(limitMs);

        /// <summary>End it by force. Windows ends its server with it.</summary>
        public void Kill()
        {
            try
            {
                process.Kill();
            }
            catch (Exception error) when (error is InvalidOperationException || error is Win32Exception)
            {
                // It has just ended, or is ending.
            }
        }
    }
}
