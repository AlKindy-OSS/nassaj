# Run a test (the installer's, or $Script) as a new Windows user without administrator rights, on a disposable machine only.
param([Parameter(Mandatory)][string]$Installer, [string]$Script = 'windows-installer.mjs', [string]$Parts = '', [switch]$UnusualName,
  [string]$Name = 'nassaj-standard-user') # 20 characters, the longest that Windows allows, so the paths are too.
$ErrorActionPreference = 'Stop'
if ($env:NASSAJ_DISPOSABLE_PROFILE -ne '1') { throw 'Set NASSAJ_DISPOSABLE_PROFILE=1 on a disposable machine' }

# Arabic letters, a space and an apostrophe. In numbers, because PowerShell 5 reads this file in the code page of the machine.
if ($UnusualName) { $name = -join [char[]](0x0633, 0x0627, 0x0644, 0x0645) + " O'Neil" }
$password = ConvertTo-SecureString ([guid]::NewGuid().ToString() + 'Aa1!') -AsPlainText -Force
New-LocalUser -Name $name -Password $password | Out-Null
Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $name # Users

$root = Split-Path $PSScriptRoot
icacls $root /grant "${name}:(OI)(CI)RX" /Q | Out-Null
if ($LASTEXITCODE) { throw 'The new user cannot be given access to the test' }

$node = (Get-Command node).Source
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = "$env:SystemRoot\System32\cmd.exe"
$start.Arguments = "/d /s /c `"`"$node`" `"$PSScriptRoot\$Script`" --disposable-account `"$(Resolve-Path $Installer)`" $Parts 2>&1`""
$start.WorkingDirectory = $root
$start.UserName = $name
$start.Password = $password
# With the profile and no variables of our own, Windows gives the program the variables of the new user.
$start.LoadUserProfile = $true
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.StandardOutputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$process = [Diagnostics.Process]::Start($start)
while ($null -ne ($line = $process.StandardOutput.ReadLine())) { $line }
$process.WaitForExit()
exit $process.ExitCode
