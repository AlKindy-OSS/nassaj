/** What a person and Windows itself do outside the page: windows, buttons, dialogs, the clipboard and the end of the session. */
import { powershell, until } from './session.mjs';

const NATIVE = `
Add-Type -Namespace Test -Name Native -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string kind, string title);
[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint which);
[DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr window, int message, IntPtr first, string second);
[DllImport("user32.dll", EntryPoint = "SendMessageW")] public static extern IntPtr Send(IntPtr window, int message, IntPtr first, IntPtr second);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, int message, IntPtr first, IntPtr second);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, int[] box);
public static int[] Box(IntPtr window) { var box = new int[4]; GetWindowRect(window, box); return box; }
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr window, int index);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr window, System.Text.StringBuilder text, int size);
'@
$none = [IntPtr]::Zero; $any = [NullString]::Value # A plain $null would arrive as an empty text.
function Title($window) { $text = New-Object Text.StringBuilder 1000; [void][Test.Native]::GetWindowText($window, $text, 1000); "$text" }
function Below($parent) {
  $window = $none
  while (($window = [Test.Native]::FindWindowEx($parent, $window, $any, $any)) -ne $none) { $window; Below $window }
}
`;
const WM = { button: 0x00f5, system: 0x0112, close: 0xf060 };

/**
 * The top windows of a process: `{handle, title, visible, enabled, minimised, front, icon, mirrored, box, parts}`, where `box` is
 * left, top, right, bottom and `parts` are the visible texts and buttons in it, `{handle, text}`.
 */
export async function windows(pid) {
  const text = await powershell(`${NATIVE}$front = [Test.Native]::GetForegroundWindow(); $window = $none
    $list = @(while (($window = [Test.Native]::FindWindowEx($none, $window, $any, $any)) -ne $none) {
      $owner = 0; [void][Test.Native]::GetWindowThreadProcessId($window, [ref]$owner)
      if ($owner -ne ${pid}) { continue }
      $visible = [Test.Native]::IsWindowVisible($window)
      $parts = @(if ($visible) { Below $window | Where-Object { [Test.Native]::IsWindowVisible($_) } | ForEach-Object { @{ handle = [int64]$_; text = Title $_ } } | Where-Object { $_.text } })
      @{ handle = [int64]$window; title = Title $window; visible = $visible; enabled = [Test.Native]::IsWindowEnabled($window); minimised = [Test.Native]::IsIconic($window)
         box = [Test.Native]::Box($window); front = $window -eq $front; icon = $visible -and [Test.Native]::Send($window, 0x7F, [IntPtr]1, $none) -ne $none; mirrored = ([Test.Native]::GetWindowLong($window, -20) -band 0x400000) -ne 0; parts = $parts }
    }); ConvertTo-Json -Compress -Depth 5 -InputObject $list`);
  return JSON.parse(text);
}

const act = (body) => powershell(NATIVE + body);

/** The visible window that has this text in it, and the part itself. */
export async function windowWith(pid, text, timeoutMs = 20_000) {
  return until(`a window with "${text}"`, async () => {
    for (const window of await windows(pid)) {
      const part = window.visible && (window.parts.find((entry) => entry.text === text) ?? window.parts.find((entry) => entry.text.includes(text)));
      if (part) return { ...window, part };
    }
    return undefined;
  }, timeoutMs);
}

export async function pressButton(pid, text) {
  const { part } = await windowWith(pid, text);
  await act(`[void][Test.Native]::PostMessage([IntPtr]${part.handle}, ${WM.button}, $none, $none)`);
}

/** The X of a window. */
export const pressX = ({ handle }) => act(`[void][Test.Native]::PostMessage([IntPtr]${handle}, ${WM.system}, [IntPtr]${WM.close}, $none)`);
export const minimise = ({ handle }) => act(`[void][Test.Native]::ShowWindow([IntPtr]${handle}, 6)`);

/** Send a message as Windows does and return the answer of the window. */
export const sendMessage = async ({ handle }, message, first = 0, second = 0) => Number(await act(`[int64][Test.Native]::Send([IntPtr]${handle}, ${message}, [IntPtr]${first}, [IntPtr]${second})`));

export const KEYS = { enter: 0x0d, escape: 0x1b };
/** Press a key in the control that `windowWith` found, whatever window is in front. */
export const pressKey = ({ part }, key) => act(`[void][Test.Native]::PostMessage([IntPtr]${part.handle}, 0x0100, [IntPtr]${key}, $none)`);

/** Click with the mouse in the middle of the thing on the screen that has this text; false when there is none. */
export const clickOn = async (part) => Boolean(await powershell(`Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
  Add-Type -Namespace Test -Name Mouse -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int flags, int x, int y, int data, int extra);'
  $found = [Windows.Automation.AutomationElement]::RootElement.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -like "*$env:TEST_PART*" -and $_.Current.BoundingRectangle.Width -gt 0 } | Select-Object -Last 1
  if ($found) {
    $place = $found.Current.BoundingRectangle
    [Windows.Forms.Cursor]::Position = New-Object Drawing.Point([int]($place.X + $place.Width / 2), [int]($place.Y + $place.Height / 2))
    [Test.Mouse]::mouse_event(2, 0, 0, 0, 0); [Test.Mouse]::mouse_event(4, 0, 0, 0, 0); 'clicked' }`, { TEST_PART: part }));

/**
 * Every visible dialog as `$all`, `{window, owner}`, and as `$dialogs` those that the program `pid` asked for: the last of the windows
 * that own each other is one of its own. The dialog itself may run in another process: WebView2 shows it in one of Edge's.
 */
const dialogsOf = (pid) => `$window = $none
  function ProcessOf($window) { $process = 0; [void][Test.Native]::GetWindowThreadProcessId($window, [ref]$process); $process }
  $all = @(while (($window = [Test.Native]::FindWindowEx($none, $window, '#32770', $any)) -ne $none) {
    if (-not [Test.Native]::IsWindowVisible($window)) { continue }
    $root = $window
    while (($next = [Test.Native]::GetWindow($root, 4)) -ne $none) { $root = $next }
    @{ window = $window; owner = (Get-Process -Id (ProcessOf $window) -ErrorAction SilentlyContinue).Name; isOurs = $root -ne $window -and (ProcessOf $root) -eq ${pid} }
  }); $dialogs = @($all | Where-Object { $_.isOurs });`;

/** Type a path into the open or folder dialog that the program asked Windows for and confirm it, until it is gone. */
export async function answerFileDialog(pid, file) {
  let isAnswered = false;
  try {
    await until(`the file dialog for ${file}`, async () => {
      const answered = await powershell(`${NATIVE}${dialogsOf(pid)}
        if (-not $dialogs) { 'none'; exit }
        $dialog = $dialogs[0].window
        Start-Sleep -Milliseconds 1500
        $box = [Test.Native]::FindWindowEx($dialog, $none, 'ComboBoxEx32', $any)
        $edit = if ($box -ne $none) { [Test.Native]::FindWindowEx([Test.Native]::FindWindowEx($box, $none, 'ComboBox', $any), $none, 'Edit', $any) } else { [Test.Native]::FindWindowEx($dialog, $none, 'Edit', $any) }
        [void][Test.Native]::SendMessage($edit, 0x000C, $none, $env:TEST_FILE)
        [void][Test.Native]::PostMessage([Test.Native]::GetDlgItem($dialog, 1), ${WM.button}, $none, $none)
        'answered'`, { TEST_FILE: file });
      if (answered === 'none') return isAnswered;
      isAnswered = true;
      return false;
    }, 45_000);
  } catch (error) {
    const left = await powershell(`${NATIVE}${dialogsOf(pid)}$all | ForEach-Object { "$($_.owner): $(Title $_.window)" }
      $dialogs | ForEach-Object { [void][Test.Native]::PostMessage([Test.Native]::GetDlgItem($_.window, 2), ${WM.button}, $none, $none) }`);
    throw new Error(`${error.message}; open dialogs, ours now cancelled: ${left || 'none'}`, { cause: error });
  }
}

/** A file dialog of another program. `isOpen` waits for it; `end` closes it and returns its answer, which is `Cancel` when nobody else gave one. */
export function foreignDialog() {
  const title = 'Dialog of another program';
  const answer = powershell(`Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object Windows.Forms.OpenFileDialog -Property @{ Title = '${title}'; CheckFileExists = $false }
    "$($dialog.ShowDialog()) $($dialog.FileName)"`);
  answer.catch(() => {}); // `end` reports it
  const find = `$window = [Test.Native]::FindWindowEx($none, $none, '#32770', '${title}');`;
  return {
    isOpen: async () => Boolean(await act(`${find} if ($window -ne $none -and [Test.Native]::IsWindowVisible($window)) { 'open' }`)),
    end: async () => {
      await act(`${find} [void][Test.Native]::PostMessage([Test.Native]::GetDlgItem($window, 2), ${WM.button}, $none, $none)`);
      return answer;
    },
  };
}

/** Another program comes to the front for `seconds` and leaves by itself, as when the user switches and returns. */
export async function otherWindow(seconds) {
  const problem = await powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  Add-Type -Namespace Test -Name Mouse -ReferencedAssemblies System.Drawing -MemberDefinition @'
[DllImport("user32.dll")] public static extern void mouse_event(int flags, int x, int y, int data, int extra);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, int flags);
[DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(System.Drawing.Point point);
'@
  $form = New-Object Windows.Forms.Form -Property @{ Text = 'Another program'; StartPosition = 'Manual'; Left = 0; Top = 0 }
  $timer = New-Object Windows.Forms.Timer -Property @{ Interval = ${seconds * 1000} }
  $timer.add_Tick({ $form.Close() })
  $form.add_Shown({ # Windows lets nobody come to the front by himself, but a click brings any window there. It has to hit this one.
    [void][Test.Mouse]::SetWindowPos($form.Handle, [IntPtr](-1), 0, 0, 0, 0, 0x13)
    $point = $form.PointToScreen((New-Object Drawing.Point 60, 100))
    if ([Test.Mouse]::WindowFromPoint($point) -ne $form.Handle) { 'the other window is covered where the click should hit it' | Write-Host; $form.Close(); return }
    [Windows.Forms.Cursor]::Position = $point
    [Test.Mouse]::mouse_event(2, 0, 0, 0, 0); [Test.Mouse]::mouse_event(4, 0, 0, 0, 0); $timer.Start() })
  [void]$form.ShowDialog()`);
  if (problem) throw new Error(problem);
}

/** Click on the title bar of a window, which brings it to the front and touches nothing in it. */
export const clickTitle = ({ box: [left, top, right] }) => powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  Add-Type -Namespace Test -Name Mouse -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int flags, int x, int y, int data, int extra);'
  [Windows.Forms.Cursor]::Position = New-Object Drawing.Point ${Math.round((left + right) / 2)}, ${top + 12}
  [Test.Mouse]::mouse_event(2, 0, 0, 0, 0); [Test.Mouse]::mouse_event(4, 0, 0, 0, 0)`);

/** Keys of the real keyboard, for whatever has it. */
export const typeKeys = (text) => powershell(`Add-Type -AssemblyName System.Windows.Forms
  [Windows.Forms.SendKeys]::SendWait($env:TEST_TEXT)`, { TEST_TEXT: text });

/** The whole screen as a picture, for a person to look at after the run. */
export const picture = (file) => powershell(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $area = [Windows.Forms.SystemInformation]::VirtualScreen
  $image = New-Object Drawing.Bitmap $area.Width, $area.Height
  [Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [Drawing.Point]::Empty, $area.Size)
  $image.Save($env:TEST_FILE)`, { TEST_FILE: file });

export const setClipboard = (text) => powershell('Set-Clipboard -Value $env:TEST_TEXT', { TEST_TEXT: text });
export const getClipboard = () => powershell('Get-Clipboard');
