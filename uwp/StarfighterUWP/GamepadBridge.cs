using System;
using System.Globalization;
using System.Text;
using Windows.Gaming.Input;

namespace StarfighterUWP
{
    /// <summary>
    /// WebView2 on Xbox does not expose the Gamepad API to the page, so the host reads the controller
    /// itself and posts a W3C "standard mapping" state; web\xbox-bridge.js turns that back into a Gamepad.
    /// Buttons: 0 A, 1 B, 2 X, 3 Y, 4 LB, 5 RB, 6 LT, 7 RT, 8 View, 9 Menu, 10 LS, 11 RS, 12..15 d-pad.
    /// </summary>
    sealed class GamepadBridge
    {
        private readonly StringBuilder _sb = new StringBuilder(512);
        private string _last;

        /// <summary>Returns the new state as JSON, or null when nothing changed since the last call.</summary>
        public string Poll()
        {
            var pads = Gamepad.Gamepads;
            if (pads.Count == 0) return Changed("{\"t\":\"pad\",\"connected\":false}");

            var pad = pads[0];
            var r = pad.GetCurrentReading();
            var b = r.Buttons;
            var buttons = new[]
            {
                Bit(b, GamepadButtons.A),
                Bit(b, GamepadButtons.B),
                Bit(b, GamepadButtons.X),
                Bit(b, GamepadButtons.Y),
                Bit(b, GamepadButtons.LeftShoulder),
                Bit(b, GamepadButtons.RightShoulder),
                (float)r.LeftTrigger,
                (float)r.RightTrigger,
                Bit(b, GamepadButtons.View),
                Bit(b, GamepadButtons.Menu),
                Bit(b, GamepadButtons.LeftThumbstick),
                Bit(b, GamepadButtons.RightThumbstick),
                Bit(b, GamepadButtons.DPadUp),
                Bit(b, GamepadButtons.DPadDown),
                Bit(b, GamepadButtons.DPadLeft),
                Bit(b, GamepadButtons.DPadRight),
            };

            _sb.Clear();
            _sb.Append("{\"t\":\"pad\",\"connected\":true,\"axes\":[");
            Num(r.LeftThumbstickX); _sb.Append(',');
            Num(-r.LeftThumbstickY); _sb.Append(',');
            Num(r.RightThumbstickX); _sb.Append(',');
            Num(-r.RightThumbstickY);
            _sb.Append("],\"buttons\":[");
            for (int i = 0; i < buttons.Length; i++)
            {
                if (i > 0) _sb.Append(',');
                Num(buttons[i]);
            }
            _sb.Append("]}");
            return Changed(_sb.ToString());
        }

        private string Changed(string json)
        {
            if (json == _last) return null;
            _last = json;
            return json;
        }

        private static float Bit(GamepadButtons all, GamepadButtons one)
        {
            return (all & one) == one ? 1f : 0f;
        }

        private void Num(double v)
        {
            _sb.Append(v.ToString("0.###", CultureInfo.InvariantCulture));
        }
    }
}
