# Installs Leitor EPUB for the current user (no admin): copies dist\ to %LOCALAPPDATA%\Programs\Leitor EPUB,
# adds a Start menu shortcut, and registers the app for .epub (Open with, Default apps, and the default handler
# when no other app was chosen by the user). Run build.ps1 first. Undo with uninstall.ps1.
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot 'dist'
if (-not (Test-Path "$src\LeitorEPUB.exe")) { throw "Run build.ps1 first ($src\LeitorEPUB.exe not found)" }
$dest = Join-Path $env:LOCALAPPDATA 'Programs\Leitor EPUB'
$exe = Join-Path $dest 'LeitorEPUB.exe'

Get-Process LeitorEPUB -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Stop-Process -Force
New-Item -ItemType Directory -Force $dest | Out-Null
if (Test-Path "$dest\web") { Remove-Item "$dest\web" -Recurse -Force }
Copy-Item "$src\*" $dest -Recurse -Force

$progId = 'LeitorEPUB.epub'
$cmd = "`"$exe`" `"%1`""
function Set-Key($path, $values) {
    if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }
    foreach ($k in $values.Keys) {
        if ($k -eq '') { Set-Item -Path $path -Value $values[$k] }
        else { New-ItemProperty -Path $path -Name $k -Value $values[$k] -PropertyType String -Force | Out-Null }
    }
}
$C = 'HKCU:\Software\Classes'

# the file type
Set-Key "$C\$progId" @{ '' = 'Livro EPUB'; 'FriendlyTypeName' = 'Livro EPUB' }
Set-Key "$C\$progId\DefaultIcon" @{ '' = "`"$exe`",0" }
Set-Key "$C\$progId\shell" @{ '' = 'open' }
Set-Key "$C\$progId\shell\open" @{ 'FriendlyAppName' = 'Leitor EPUB' }
Set-Key "$C\$progId\shell\open\command" @{ '' = $cmd }

# .epub -> our type, and listed in "Open with"
Set-Key "$C\.epub" @{ 'Content Type' = 'application/epub+zip'; 'PerceivedType' = 'document' }
$cur = (Get-ItemProperty "$C\.epub" -ErrorAction SilentlyContinue).'(default)'
if (-not $cur -or $cur -eq $progId) { Set-Item "$C\.epub" -Value $progId }
Set-Key "$C\.epub\OpenWithProgids" @{ $progId = '' }

# the application itself (Open with list, friendly name)
Set-Key "$C\Applications\LeitorEPUB.exe" @{ 'FriendlyAppName' = 'Leitor EPUB' }
Set-Key "$C\Applications\LeitorEPUB.exe\SupportedTypes" @{ '.epub' = '' }
Set-Key "$C\Applications\LeitorEPUB.exe\DefaultIcon" @{ '' = "`"$exe`",0" }
Set-Key "$C\Applications\LeitorEPUB.exe\shell\open\command" @{ '' = $cmd }

# Default apps (Settings > Apps > Default apps)
Set-Key 'HKCU:\Software\LeitorEPUB\Capabilities' @{
    'ApplicationName' = 'Leitor EPUB'
    'ApplicationDescription' = 'Leitor de livros EPUB'
    'ApplicationIcon' = "`"$exe`",0"
}
Set-Key 'HKCU:\Software\LeitorEPUB\Capabilities\FileAssociations' @{ '.epub' = $progId }
Set-Key 'HKCU:\Software\RegisteredApplications' @{ 'Leitor EPUB' = 'Software\LeitorEPUB\Capabilities' }

# App Paths, so "LeitorEPUB" works from Win+R
Set-Key 'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\LeitorEPUB.exe' @{ '' = $exe; 'Path' = $dest }

# Start menu shortcut
$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Leitor EPUB.lnk'
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = $exe; $s.WorkingDirectory = $dest; $s.IconLocation = "$exe,0"; $s.Description = 'Leitor de livros EPUB'
$s.Save()

# tell Explorer the associations changed
Add-Type -Namespace Win32 -Name Shell -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, uint f, IntPtr a, IntPtr b);'
[Win32.Shell]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)

$choice = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.epub\UserChoice' -ErrorAction SilentlyContinue).ProgId
Write-Host "Installed to $dest"
if ($choice -and $choice -ne $progId) {
    Write-Host "Another app ($choice) was chosen for .epub. Windows lets only you change that:"
    Write-Host "Settings > Apps > Default apps > Choose default apps by file type > .epub > Leitor EPUB"
    Start-Process 'ms-settings:defaultapps'
} else {
    Write-Host ".epub files now open with Leitor EPUB."
}
