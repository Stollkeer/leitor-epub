# Removes what install.ps1 added. Reading positions stay in %LOCALAPPDATA%\LeitorEPUB unless -Purge is given.
param([switch]$Purge)
$dest = Join-Path $env:LOCALAPPDATA 'Programs\Leitor EPUB'
Get-Process LeitorEPUB -ErrorAction SilentlyContinue | Stop-Process -Force
$C = 'HKCU:\Software\Classes'
foreach ($k in "$C\LeitorEPUB.epub", "$C\Applications\LeitorEPUB.exe", 'HKCU:\Software\LeitorEPUB',
               'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\LeitorEPUB.exe') {
    if (Test-Path $k) { Remove-Item $k -Recurse -Force }
}
if ((Get-ItemProperty "$C\.epub" -ErrorAction SilentlyContinue).'(default)' -eq 'LeitorEPUB.epub') { Set-Item "$C\.epub" -Value '' }
Remove-ItemProperty "$C\.epub\OpenWithProgids" -Name 'LeitorEPUB.epub' -ErrorAction SilentlyContinue
Remove-ItemProperty 'HKCU:\Software\RegisteredApplications' -Name 'Leitor EPUB' -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Leitor EPUB.lnk') -ErrorAction SilentlyContinue
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
if ($Purge) { Remove-Item (Join-Path $env:LOCALAPPDATA 'LeitorEPUB') -Recurse -Force -ErrorAction SilentlyContinue }
Add-Type -Namespace Win32 -Name Shell -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, uint f, IntPtr a, IntPtr b);'
[Win32.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Host 'Leitor EPUB removed.'
