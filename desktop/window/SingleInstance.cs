using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace Nassaj
{
    /// <summary>
    /// One Nassaj for each session of the user; a second start only brings the first forward. `Release` ends that
    /// before the program does, so a new one can start while this one waits for its launcher.
    /// </summary>
    internal sealed class SingleInstance : IDisposable
    {
        private const int AnyProcess = -1;
        private readonly Mutex mutex;
        private readonly EventWaitHandle show;
        private RegisteredWaitHandle registration;
        private bool released;

        private SingleInstance(Mutex mutex, EventWaitHandle show)
        {
            this.mutex = mutex;
            this.show = show;
        }

        /// <summary>Called on another thread when the program was started again.</summary>
        public event Action StartedAgain;

        /// <summary>The instance, or null after telling the running one to come forward.</summary>
        public static SingleInstance Acquire(string name)
        {
            // Made before the mutex is asked for: a signal sent before the first one listens is kept.
            var show = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\" + name + ".show");
            var mutex = new Mutex(false, @"Local\" + name);
            if (Take(mutex)) return new SingleInstance(mutex, show);
            using (show)
            using (mutex)
            {
                AllowSetForegroundWindow(AnyProcess);
                show.Set();
            }
            return null;
        }

        /// <summary>Owning it counts, not having made it: another process may hold a handle for a moment.</summary>
        private static bool Take(Mutex mutex)
        {
            try
            {
                return mutex.WaitOne(0);
            }
            catch (AbandonedMutexException)
            {
                return true; // The last one was killed.
            }
        }

        /// <summary>From now on a second start is reported.</summary>
        public void Listen() => registration = ThreadPool.RegisterWaitForSingleObject(show, (state, timedOut) => StartedAgain?.Invoke(), null, Timeout.Infinite, false);

        /// <summary>Let the next start open its own window. Only on the thread that acquired it.</summary>
        public void Release()
        {
            if (released) return;
            released = true;
            registration?.Unregister(null);
            mutex.ReleaseMutex();
        }

        public void Dispose()
        {
            Release();
            mutex.Dispose();
            show.Dispose();
        }

        [DllImport("user32.dll")]
        private static extern bool AllowSetForegroundWindow(int processId);
    }
}
