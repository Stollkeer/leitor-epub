# Builds dist\LeitorEPUB.exe with the .NET Framework 4.8 C# compiler (no SDK needed) and the WebView2 SDK in _deps\.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dist = Join-Path $root 'dist'
$wv = Join-Path $root '_deps\webview2'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path "$wv\lib\net462\Microsoft.Web.WebView2.Core.dll")) {
    New-Item -ItemType Directory -Force $wv | Out-Null
    $pkg = Join-Path $root '_deps\webview2.nupkg'
    Invoke-WebRequest 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2' -OutFile $pkg -UseBasicParsing
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($pkg, $wv)
}
if (-not (Test-Path "$root\assets\leitor.ico")) { python "$root\tools\make_icon.py" "$root\assets\leitor.ico" }

New-Item -ItemType Directory -Force $dist | Out-Null
Copy-Item "$wv\lib\net462\Microsoft.Web.WebView2.Core.dll", "$wv\lib\net462\Microsoft.Web.WebView2.WinForms.dll" $dist -Force
Copy-Item "$wv\runtimes\win-x64\native\WebView2Loader.dll" $dist -Force
if (Test-Path "$dist\web") { Remove-Item "$dist\web" -Recurse -Force }
Copy-Item "$root\web" "$dist\web" -Recurse

$fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
& $csc /nologo /target:winexe /platform:x64 /optimize+ /utf8output `
    "/out:$dist\LeitorEPUB.exe" "/win32icon:$root\assets\leitor.ico" "/win32manifest:$root\src\app.manifest" `
    "/reference:$dist\Microsoft.Web.WebView2.Core.dll" "/reference:$dist\Microsoft.Web.WebView2.WinForms.dll" `
    "/reference:$fw\System.IO.Compression.dll" "/reference:$fw\System.Windows.Forms.dll" "/reference:$fw\System.Drawing.dll" `
    "$root\src\LeitorEPUB.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
Write-Host "Built $dist\LeitorEPUB.exe"
