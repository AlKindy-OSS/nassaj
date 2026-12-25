using System;
using System.Collections.Specialized;
using System.Linq;
using System.Net;
using System.Threading.Tasks;
using Microsoft.Win32;

namespace Nassaj
{
    /// <summary>What the launcher inherits: the settings of the user without those that change Node, and the proxy of Windows (ADR-276 R1, R3).</summary>
    internal static class LauncherEnvironment
    {
        private const string InternetSettings = @"Software\Microsoft\Windows\CurrentVersion\Internet Settings";
        /// <summary>The proxy that came from us and not from the user, so the launcher can keep it away from the agents.</summary>
        private const string Marker = "NASSAJ_WINDOWS_PROXY";
        private static readonly string[] ProxyVariables = { "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY" };
        private const string LocalAddresses = "localhost,127.0.0.1,::1";
        private static readonly TimeSpan ProxyLimit = TimeSpan.FromSeconds(3);
        private static readonly Uri Outside = new Uri("https://github.com/");

        /// <summary>Change `variables` for the launcher; `proxy` is the address that Windows names, or null.</summary>
        public static void Apply(StringDictionary variables, string proxy)
        {
            foreach (var name in variables.Keys.Cast<string>().Where(ChangesNode).ToList()) variables.Remove(name);
            variables.Remove(Marker);
            // What the user set himself stays exactly as it is.
            if (proxy == null || ProxyVariables.Any(name => !string.IsNullOrEmpty(variables[name]))) return;
            variables["HTTPS_PROXY"] = variables[Marker] = proxy;
            // Without this the launcher would ask the proxy for the server on this computer.
            variables["NO_PROXY"] = string.IsNullOrEmpty(variables["NO_PROXY"]) ? LocalAddresses : variables["NO_PROXY"] + "," + LocalAddresses;
        }

        /// <summary>A NODE_OPTIONS or OPENSSL_CONF of the computer would load code or settings into our Node.</summary>
        private static bool ChangesNode(string name)
        {
            var upper = name.ToUpperInvariant();
            return (upper.StartsWith("NODE_") && upper != "NODE_EXTRA_CA_CERTS") || upper.StartsWith("OPENSSL_");
        }

        /// <summary>The proxy that Windows uses for an address outside, or null. A proxy script gets three seconds.</summary>
        public static async Task<string> WindowsProxy()
        {
            // Asked for only when one is set: looking for a script on the network takes seconds on every start.
            using (var settings = Registry.CurrentUser.OpenSubKey(InternetSettings))
                if (!(settings?.GetValue("ProxyEnable") is int on && on != 0) && string.IsNullOrEmpty(settings?.GetValue("AutoConfigURL") as string)) return null;
            var search = Task.Run(() => WebRequest.GetSystemWebProxy().GetProxy(Outside));
            if (await Task.WhenAny(search, Task.Delay(ProxyLimit)) != search || search.IsFaulted)
            {
                Log.Write("proxy-unknown", search.Exception?.GetBaseException().GetType().Name ?? "no answer");
                return null;
            }
            return search.Result == null || search.Result == Outside ? null : search.Result.AbsoluteUri;
        }
    }
}
