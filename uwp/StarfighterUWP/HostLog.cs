using System;
using System.Globalization;
using System.IO;
using Windows.Storage;

namespace StarfighterUWP
{
    /// <summary>
    /// One log file, written next to the app data, plus the debugger output window.
    /// The page's own errors and the frame rate arrive here, so a console run leaves a record.
    /// </summary>
    static class HostLog
    {
        private const long MaxBytes = 1024 * 1024;
        private static readonly object Gate = new object();
        private static string _path;

        public static void Write(string line)
        {
            var stamp = DateTime.Now.ToString("HH:mm:ss.fff", CultureInfo.InvariantCulture);
            var text = stamp + " " + line;
            System.Diagnostics.Debug.WriteLine("[starfighter] " + text);

            try
            {
                lock (Gate)
                {
                    if (_path == null)
                    {
                        _path = Path.Combine(ApplicationData.Current.LocalFolder.Path, "starfighter.log");
                    }
                    var info = new FileInfo(_path);
                    if (info.Exists && info.Length > MaxBytes) File.Delete(_path);
                    File.AppendAllText(_path, text + Environment.NewLine);
                }
            }
            catch (Exception)
            {
                // a log line must never take the game down
            }
        }
    }
}
