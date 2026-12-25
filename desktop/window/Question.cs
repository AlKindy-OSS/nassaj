using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Nassaj
{
    /// <summary>A question with one to three buttons over a window. It does not block the messages behind it.</summary>
    internal sealed class Question : Form
    {
        private const int TextWidth = 420;
        private readonly Form over;
        private readonly Action<string> answered;
        private string choice;

        /// <param name="over">The window that waits for the answer; null when there is none.</param>
        /// <param name="title">The question itself.</param>
        /// <param name="text">What it means.</param>
        /// <param name="buttons">Id and label, in reading order.</param>
        /// <param name="preferred">The id that Enter chooses.</param>
        /// <param name="cancel">The id that Escape, the X and `Cancel` choose.</param>
        /// <param name="answered">Called once with an id.</param>
        public Question(Form over, string title, string text, KeyValuePair<string, string>[] buttons, string preferred, string cancel, Action<string> answered)
        {
            this.over = over;
            this.answered = answered;
            choice = cancel;
            SuspendLayout();
            AutoScaleDimensions = new SizeF(96, 96);
            AutoScaleMode = AutoScaleMode.Dpi;
            Text = "Nassaj";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            Font = SystemFonts.MessageBoxFont;
            RightToLeft = Words.Arabic ? RightToLeft.Yes : RightToLeft.No;
            RightToLeftLayout = Words.Arabic;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = MinimizeBox = false;
            ShowInTaskbar = over == null;
            StartPosition = over == null ? FormStartPosition.CenterScreen : FormStartPosition.Manual;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            BackColor = SystemColors.Window;
            var row = new FlowLayoutPanel { AutoSize = true, Anchor = AnchorStyles.Right, Margin = new Padding(0, 20, 0, 0), WrapContents = false };
            foreach (var button in buttons) row.Controls.Add(Button(button.Key, button.Value, button.Key == preferred));
            var rows = new TableLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, ColumnCount = 1, Padding = new Padding(20) };
            rows.Controls.Add(new Label { Text = title, AutoSize = true, MaximumSize = new Size(TextWidth, 0), Font = new Font(Font.FontFamily, Font.Size * 1.3f, FontStyle.Bold), Margin = new Padding(0, 0, 0, 8) });
            rows.Controls.Add(new Label { Text = text, AutoSize = true, MaximumSize = new Size(TextWidth, 0), Margin = Padding.Empty });
            rows.Controls.Add(row);
            Controls.Add(rows);
            ResumeLayout(true);
        }

        /// <summary>Show it and let the window behind it wait.</summary>
        public void Ask()
        {
            // Only its input: a disabled Form would also paint its texts as disabled, dark on dark.
            if (over != null) EnableWindow(over.Handle, false);
            Show(over);
            Activate();
        }

        /// <summary>End it with its `cancel` choice.</summary>
        public void Cancel() => Close();

        private Button Button(string id, string label, bool preferred)
        {
            var button = new Button { Text = label, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, MinimumSize = new Size(96, 32),
                Padding = new Padding(8, 2, 8, 2), Margin = new Padding(8, 0, 0, 0), FlatStyle = FlatStyle.System };
            button.Click += (sender, e) => { choice = id; Close(); };
            if (preferred) AcceptButton = button;
            return button;
        }

        protected override bool ProcessCmdKey(ref System.Windows.Forms.Message message, Keys key)
        {
            if (key != Keys.Escape) return base.ProcessCmdKey(ref message, key);
            Close();
            return true;
        }

        /// <summary>In the middle of its window and on the screen; Windows Forms does this only for windows that block.</summary>
        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            if (over == null) return;
            var room = Screen.FromControl(over).WorkingArea;
            Location = new Point(Between(over.Left + (over.Width - Width) / 2, room.Left, room.Right - Width), Between(over.Top + (over.Height - Height) / 2, room.Top, room.Bottom - Height));
        }

        private static int Between(int value, int least, int most) => Math.Max(least, Math.Min(value, most));

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            (AcceptButton as Control)?.Select();
        }

        /// <summary>The window behind it wakes up first, otherwise Windows brings another program forward.</summary>
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            base.OnFormClosing(e);
            if (over != null && !over.IsDisposed) EnableWindow(over.Handle, true);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            base.OnFormClosed(e);
            answered(choice);
        }

        [DllImport("user32.dll")]
        private static extern bool EnableWindow(IntPtr window, bool enabled);
    }
}
