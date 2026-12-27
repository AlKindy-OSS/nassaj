using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace Nassaj
{
    /// <summary>The rights that this program was started with (B-2246).</summary>
    internal static class Rights
    {
        private const int ElevationTypeClass = 18; // TokenElevationType of TOKEN_INFORMATION_CLASS
        private const int Raised = 2;              // TokenElevationTypeFull

        /// <summary>
        /// True after "Run as administrator" while account control is on. With account control off every program of an
        /// administrator has these rights, so there "the usual way" would change nothing and the answer is false.
        /// </summary>
        public static bool AreRaised => TestBuild.Raised ?? HasRaisedToken();

        private static bool HasRaisedToken()
        {
            using (var identity = WindowsIdentity.GetCurrent())
            {
                if (GetTokenInformation(identity.Token, ElevationTypeClass, out var type, sizeof(int), out _)) return type == Raised;
            }
            Log.Write("rights-unknown");
            return false;
        }

        [DllImport("advapi32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int needed);
    }
}
