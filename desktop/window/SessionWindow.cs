using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Nassaj
{
    /// <summary>An invisible window that hears from Windows about the end of the session and about waking up, whatever else is open.</summary>
    internal sealed class SessionWindow : NativeWindow, IDisposable
    {
        private const int WmQueryEndSession = 0x11, WmEndSession = 0x16, WmPowerBroadcast = 0x218, ResumeAutomatic = 0x12;
        private string reason;

        public SessionWindow() => CreateHandle(new CreateParams { Caption = "Nassaj session" });

        /// <summary>Windows ends the session now. The program may be ended as soon as the handler returns.</summary>
        public event Action Ending;

        /// <summary>The computer woke up.</summary>
        public event Action Resumed;

        /// <summary>While there is a reason, Windows shows it and asks the user before it ends the session.</summary>
        public string Reason
        {
            set
            {
                reason = value;
                if (value == null) ShutdownBlockReasonDestroy(Handle);
                else ShutdownBlockReasonCreate(Handle, value);
            }
        }

        protected override void WndProc(ref System.Windows.Forms.Message message)
        {
            if (message.Msg == WmQueryEndSession)
            {
                message.Result = (IntPtr)(reason == null ? 1 : 0);
                return;
            }
            if (message.Msg == WmEndSession && message.WParam != IntPtr.Zero) Ending?.Invoke();
            if (message.Msg == WmPowerBroadcast && message.WParam == (IntPtr)ResumeAutomatic) Resumed?.Invoke();
            base.WndProc(ref message);
        }

        public void Dispose() => DestroyHandle();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool ShutdownBlockReasonCreate(IntPtr window, string reason);

        [DllImport("user32.dll")]
        private static extern bool ShutdownBlockReasonDestroy(IntPtr window);
    }
}
