using System;
using System.Globalization;
using System.IO;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Windows.ApplicationModel;
using Windows.UI.Xaml;
using Windows.UI.Xaml.Controls;
using Windows.UI.Xaml.Navigation;

namespace StarfighterUWP
{
    /// <summary>
    /// One full screen WebView2 that shows the game from the package (demo\ mapped to a virtual host).
    /// The host does three jobs: serve the files, forward the controller, and write the log.
    /// </summary>
    public sealed partial class MainPage : Page
    {
        private const string GameHost = "app.starfighter.example";
        private static readonly Uri GameUri = new Uri("https://" + GameHost + "/index.html");

        private readonly GamepadBridge _pad = new GamepadBridge();
        private DispatcherTimer _padTimer;
        private bool _started;

        public MainPage()
        {
            InitializeComponent();
        }

        private async void OnViewLoaded(object sender, RoutedEventArgs e)
        {
            if (_started) return;
            _started = true;
            try
            {
                await StartAsync();
            }
            catch (Exception ex)
            {
                HostLog.Write("start failed: " + ex);
            }
        }

        private async Task StartAsync()
        {
            // Both variables must be set before the CoreWebView2 exists.
            Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "FF000000");
#if DEBUG
            // Lets Edge DevTools attach from the PC: edge://inspect, connect to https://<xbox ip>:11443
            Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--enable-features=msEdgeDevToolsWdpRemoteDebugging");
#endif
            await View.EnsureCoreWebView2Async();

            var core = View.CoreWebView2;
            HostLog.Write("webview2 up: " + core.Environment.BrowserVersionString);

            var s = core.Settings;
            s.AreDevToolsEnabled = false;
            s.AreDefaultContextMenusEnabled = false;
            s.AreBrowserAcceleratorKeysEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsZoomControlEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            s.IsBuiltInErrorPageEnabled = false;

            var demo = Path.Combine(Package.Current.InstalledLocation.Path, "demo");
            core.SetVirtualHostNameToFolderMapping(GameHost, demo, CoreWebView2HostResourceAccessKind.DenyCors);

            var bridge = Path.Combine(Package.Current.InstalledLocation.Path, "web", "xbox-bridge.js");
            await core.AddScriptToExecuteOnDocumentCreatedAsync(File.ReadAllText(bridge));

            core.WebMessageReceived += OnWebMessage;
            core.NavigationStarting += OnNavigationStarting;
            core.NavigationCompleted += OnNavigationCompleted;
            core.NewWindowRequested += OnNewWindowRequested;
            core.ProcessFailed += OnProcessFailed;

            _padTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
            _padTimer.Tick += OnPadTick;
            _padTimer.Start();

            View.Source = GameUri;
        }

        private void OnPadTick(object sender, object e)
        {
            var core = View.CoreWebView2;
            if (core == null) return;
            var json = _pad.Poll();
            if (json != null) core.PostWebMessageAsJson(json);
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            try
            {
                var o = Windows.Data.Json.JsonObject.Parse(e.WebMessageAsJson);
                var kind = o.GetNamedString("t", "");
                if (kind == "log") HostLog.Write("page: " + o.GetNamedString("m", ""));
                else if (kind == "fps") HostLog.Write("fps " + o.GetNamedNumber("v", 0).ToString("0.0", CultureInfo.InvariantCulture));
            }
            catch (Exception ex)
            {
                HostLog.Write("bad page message: " + ex.Message);
            }
        }

        private void OnNavigationStarting(CoreWebView2 sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (e.Uri.StartsWith("https://" + GameHost + "/", StringComparison.OrdinalIgnoreCase)) return;
            HostLog.Write("blocked navigation: " + e.Uri);
            e.Cancel = true;
        }

        private void OnNavigationCompleted(CoreWebView2 sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            HostLog.Write(e.IsSuccess ? "page loaded" : "page load failed: " + e.WebErrorStatus);
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            HostLog.Write("blocked new window: " + e.Uri);
            e.Handled = true;
        }

        private void OnProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            HostLog.Write("process failed: " + e.ProcessFailedKind + " " + e.Reason);
        }
    }
}
