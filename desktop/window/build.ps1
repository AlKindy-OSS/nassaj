# Compile Nassaj.exe with the MSBuild of the computer; packages only as fixed by packages.lock.json (ADR-276 R2).
#   desktop\window\build.ps1 -Icon <file.ico> -Output <new folder> [-TestBuild]
# -TestBuild opens the debugging port and reads the switches of the tests; never for users.
param([Parameter(Mandatory)] [string] $Icon, [Parameter(Mandatory)] [string] $Output, [switch] $TestBuild)
$ErrorActionPreference = 'Stop'

# Everything a user needs; the package brings more, for example texts for editors and a second loader.
$files = 'Nassaj.exe', 'Nassaj.exe.config', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll', 'LICENSE.webview2.txt'

$msbuild = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.Component.MSBuild -find MSBuild\**\Bin\MSBuild.exe | Select-Object -First 1
if (-not $msbuild) { throw 'MSBuild is missing' }
$iconFile = (Resolve-Path $Icon).Path
$compiled = Join-Path $PSScriptRoot 'bin'
if (Test-Path $compiled) { Remove-Item -Recurse $compiled }
& $msbuild (Join-Path $PSScriptRoot 'Nassaj.csproj') -restore -nologo -v:m -t:Rebuild -p:RestoreLockedMode=true "-p:NassajIcon=$iconFile" "-p:NassajTestBuild=$($TestBuild.ToString().ToLower())"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
New-Item -ItemType Directory $Output | Out-Null
foreach ($file in $files) { Copy-Item (Join-Path $compiled $file) $Output }
Get-ChildItem $Output | ForEach-Object { '{0,8} {1}' -f $_.Length, $_.Name }
