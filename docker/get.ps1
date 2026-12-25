# get.ps1: install a GHOST Protocol agent on this machine (Windows), with Docker Desktop.
#
#   & ([scriptblock]::Create((irm <release>/get.ps1))) -Name "<agent name>" -Relay <relay url> -Owner <owner public key> [-Updater yes|no]
#       [-Folder <path>[,<path>...]] [-NoFolders] [-Yes]
#   & ([scriptblock]::Create((irm <release>/get.ps1))) -Name "<agent name>" -EditFolders [-Folder <path>[,<path>...]] [-Yes]
#
# A thin wrapper, the same as get.sh: every step is a docker command, and all
# the logic is in the image. It pulls the image, runs its init in a new data
# volume (the agent's key is made there and never leaves it), starts the
# agent's container, and prints the agent's public key as one line,
# GP_AGENT_PUBKEY=<64 hex>. No env file, so no line-ending trouble.
# -Updater yes also starts the update helper, gp-<slug>.updater, as get.sh
# does; without it, it asks when it can, else keeps what an earlier install chose.
#
# The folders the agent can use: none unless chosen. Each -Folder, and each
# folder chosen at the questions (Desktop, Documents and Downloads, wherever
# Windows keeps them, OneDrive too, and Add a folder, a folder picker), is
# mounted read and write at its mirror, /host/<drive letter>/<the rest>
# (C:\Users\Ann\Documents at /host/c/Users/Ann/Documents), and nowhere else.
# Its path is resolved first, as Windows itself resolves an open folder (links,
# junctions, subst drives, short names and .. followed), and the mount names
# that resolved path. A path Docker cannot mount safely (: , quotes or a
# control character) is refused, and so is a network drive or share (not in
# this release). A folder that is your user folder or holds it, a drive's root,
# a hidden folder in your user folder, AppData, or a folder that holds keys or
# passwords (.ssh, .aws, .gnupg and the like) needs a yes first: the question
# says why, and -Yes answers it for a script. The rule is
# docker/folders/vectors.json's, the same as the image's and Buzz Desktop's.
# -NoFolders asks nothing and shares none. -EditFolders gives a running agent a
# new list of folders: its container is made again with the same data volume,
# and the old one comes back if the new one does not start.
#   $env:GP_IMAGE    the image (the release fills it in)
#   $env:GP_NO_PULL  1: use the image already on this machine
param(
    [string]$Name = '',
    [string]$Relay = '',
    [string]$Owner = '',
    [ValidateSet('', 'yes', 'no')][string]$Updater = '',
    [string[]]$Folder = @(),
    [switch]$NoFolders,
    [switch]$Yes,
    [switch]$EditFolders
)
$ErrorActionPreference = 'Stop'

# --- The folder rule (docker/folders/vectors.json) ---------------------------
$GpCredentials = @('.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', '.oci', '.terraform.d', '.pki', '.npmrc', '.git-credentials',
    '.mozilla', '.thunderbird', '.password-store', '.claude', '.gp', 'keychains', 'library', 'appdata')
$GpSystem = @('library', 'appdata')
$GpWords = @{
    'not-absolute'  = 'not a full path to a folder'
    'not-canonical' = 'the path was not resolved (it holds . or ..)'
    'characters'    = 'its path holds a character Docker cannot mount safely (: , quotes or a control character such as a line break)'
    'name'          = 'a name ends with a dot or a space, which Windows reads as another name'
    'short-name'    = 'a short (8.3) name; pick the folder itself'
    'network'       = 'network drives and shares are not supported in this release: copy the files to this computer first'
    'home'          = "this is your whole user folder, with your apps' settings, keys and passwords"
    'contains-home' = "this holds your whole user folder, with your apps' settings, keys and passwords"
    'drive-root'    = 'this is a whole drive'
    'hidden'        = 'a hidden folder in your user folder, where apps keep settings and keys'
    'system'        = "Library and AppData hold your apps' settings, keys and passwords"
    'credentials'   = 'this is, or is inside, a folder that holds keys or passwords'
    'no-home'       = "we couldn't find your user folder, so we can't tell what this folder holds"
}

function Get-GpFold([string]$s) { return $s.Normalize([Text.NormalizationForm]::FormC).ToLowerInvariant() }

# Test-GpFolder: the rule for one resolved path. Os is win, mac or linux. Returns ok, reason (when refused), warn, host and mirror.
function Test-GpFolder([string]$Os, [string]$HomePath, [string]$Path) {
    $win = $Os -eq 'win'
    $norm = {
        param([string]$s)
        if (-not $win) { return $s }
        $s = $s.Replace('/', '\')
        if ($s.StartsWith('\\?\UNC\')) { $s = '\\' + $s.Substring(8) }
        elseif ($s.StartsWith('\\?\')) { $s = $s.Substring(4) }
        return $s
    }
    $refuse = { param($why) [pscustomobject]@{ ok = $false; reason = $why; warn = $null; host = $null; mirror = $null } }
    # (PowerShell's names are not case-sensitive: $pathF and $homeF below are the folded ones.)
    $p = & $norm $Path
    if (-not $p) { return & $refuse 'not-absolute' }
    if ($p -match "[\x00-\x1f\x7f""',]") { return & $refuse 'characters' }
    for ($i = 0; $i -lt $p.Length; $i++) {
        if ($p[$i] -eq ':' -and -not ($win -and $i -eq 1 -and $p[0] -match '[A-Za-z]')) { return & $refuse 'characters' }
    }
    if ($win -and $p.StartsWith('\\')) { return & $refuse 'network' }
    if ($win) { if ($p -notmatch '^[A-Za-z]:\\') { return & $refuse 'not-absolute' } }
    elseif (-not $p.StartsWith('/')) { return & $refuse 'not-absolute' }
    $sep = if ($win) { '\' } else { '/' }
    $segs = @($p.Split($sep) | Where-Object { $_ -ne '' })
    if ($segs | Where-Object { $_ -eq '.' -or $_ -eq '..' }) { return & $refuse 'not-canonical' }
    if ($win) {
        for ($i = 1; $i -lt $segs.Count; $i++) { if ($segs[$i] -match '[. ]$') { return & $refuse 'name' } }
        if ($segs | Where-Object { $_ -match '~\d' }) { return & $refuse 'short-name' }
        $hostPath = if ($segs.Count -eq 1) { $segs[0] + '\' } else { $segs -join '\' }
        $mirror = '/host/' + $segs[0].Substring(0, 1).ToLowerInvariant()
        if ($segs.Count -gt 1) { $mirror += '/' + (($segs | Select-Object -Skip 1) -join '/') }
    }
    else {
        $hostPath = '/' + ($segs -join '/')
        $mirror = if ($segs.Count) { '/host/' + ($segs -join '/') } else { '/host' }
    }
    $pathF = @($segs | ForEach-Object { Get-GpFold $_ })
    $homeF = @((& $norm $HomePath).Split($sep) | Where-Object { $_ -ne '' } | ForEach-Object { Get-GpFold $_ })
    $prefix = { param($a, $b) if ($a.Count -gt $b.Count) { return $false }; for ($i = 0; $i -lt $a.Count; $i++) { if ($a[$i] -cne $b[$i]) { return $false } }; return $true }
    $warn = $null
    # No user folder to measure from (empty, or the root): every folder warns.
    if (-not $homeF.Count) { $warn = 'no-home' }
    elseif ($homeF.Count -and (& $prefix $pathF $homeF)) { $warn = if ($pathF.Count -eq $homeF.Count) { 'home' } else { 'contains-home' } }
    elseif ($pathF.Count -le $(if ($win) { 1 } else { 0 })) { $warn = 'drive-root' }
    else {
        if ($homeF.Count -and (& $prefix $homeF $pathF)) {
            $first = $pathF[$homeF.Count]
            if ($first.StartsWith('.')) { $warn = 'hidden' }
            elseif ($GpSystem -contains $first) { $warn = 'system' }
        }
        if (-not $warn -and ($pathF | Where-Object { $GpCredentials -contains $_ })) { $warn = 'credentials' }
    }
    return [pscustomobject]@{ ok = $true; reason = $null; warn = $warn; host = $hostPath; mirror = $mirror }
}

# Resolve-GpFolder: the folder's final path, as Windows resolves the open folder (GetFinalPathNameByHandle: links, junctions, subst
# and mapped drives, short names), or $null when it is not a folder that is there. Elsewhere (the tests) realpath.
function Resolve-GpFolder([string]$Path) {
    if (-not $Path) { return $null }
    if ($Path -eq '~' -or $Path.StartsWith('~\') -or $Path.StartsWith('~/')) { $Path = $HOME + $Path.Substring(1) }
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return $null }
    $full = (Resolve-Path -LiteralPath $Path).ProviderPath
    if ($env:OS -ne 'Windows_NT') { $r = & realpath -e -- $full 2>$null; if ($LASTEXITCODE -eq 0) { return $r } else { return $null } }
    if (-not ('GpFinalPath' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class GpFinalPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sec, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder buf, uint size, uint flags);
    public static string Of(string path) {
        // FILE_FLAG_BACKUP_SEMANTICS opens a folder; no access is asked, only the handle's final name.
        using (SafeFileHandle h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            if (h.IsInvalid) return null;
            StringBuilder b = new StringBuilder(32768);
            uint n = GetFinalPathNameByHandleW(h, b, (uint)b.Capacity, 0);
            if (n == 0 || n >= b.Capacity) return null;
            return b.ToString();
        }
    }
}
'@
    }
    $final = [GpFinalPath]::Of($full)
    if (-not $final) { return $null }
    if ($final.StartsWith('\\?\UNC\')) { return '\\' + $final.Substring(8) }
    if ($final.StartsWith('\\?\')) { $final = $final.Substring(4) }
    # A drive that is a network drive is a network path, whatever its letter.
    try { if (([IO.DriveInfo]::new($final.Substring(0, 3))).DriveType -eq 'Network') { return '\\' + $final } } catch {}
    return $final
}

# Get-GpKnownFolder: where Windows keeps Desktop, Documents or Downloads for this user (OneDrive's, when it moved them).
function Get-GpKnownFolder([string]$Which) {
    if ($env:OS -ne 'Windows_NT') { return (Join-Path $HOME $Which) }
    switch ($Which) {
        'Desktop' { return [Environment]::GetFolderPath('Desktop') }
        'Documents' { return [Environment]::GetFolderPath('MyDocuments') }
        'Downloads' {
            $d = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction SilentlyContinue).'{374DE290-123F-4565-9164-39C4925E467B}'
            if ($d) { return [Environment]::ExpandEnvironmentVariables($d) }
            return (Join-Path $env:USERPROFILE 'Downloads')
        }
    }
}

# Select-GpFolder: one folder from the folder picker, or $null. $env:GP_GET_PICKS (the tests) is a file of answers, one a line, taken in turn.
function Select-GpFolder {
    if ($env:GP_GET_PICKS) {
        $lines = @(Get-Content -LiteralPath $env:GP_GET_PICKS)
        if (-not $lines.Count) { return $null }
        Set-Content -LiteralPath $env:GP_GET_PICKS -Value @($lines | Select-Object -Skip 1)
        return $(if ($lines[0]) { $lines[0] } else { $null })
    }
    Add-Type -AssemblyName System.Windows.Forms
    $d = New-Object System.Windows.Forms.FolderBrowserDialog
    $d.Description = 'Choose a folder for your GHOST Protocol agent'
    $d.ShowNewFolderButton = $false
    if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { return $d.SelectedPath }
    return $null
}

function Test-GpInteractive { return ($env:GP_GET_NO_TTY -ne '1') -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected }
function Read-GpYes([string]$Question) {
    if ($env:GP_GET_ANSWERS) {
        $lines = @(Get-Content -LiteralPath $env:GP_GET_ANSWERS)
        Set-Content -LiteralPath $env:GP_GET_ANSWERS -Value @($lines | Select-Object -Skip 1)
        return ($lines.Count -and $lines[0] -match '^[Yy]')
    }
    if (-not (Test-GpInteractive)) { return $false }
    return ((Read-Host "$Question [y/N]") -match '^[Yy]')
}

$script:GpMounts = [System.Collections.Generic.List[object]]::new()

# Add-GpFolder: checks one folder and adds it to the mounts, or says why not.
function Add-GpFolder([string]$Path, [switch]$Sure) {
    $real = Resolve-GpFolder $Path
    if (-not $real) { Write-Host "get.ps1: $Path is not a folder on this computer: not shared"; return }
    $os = if ($env:OS -eq 'Windows_NT') { 'win' } elseif ($IsMacOS) { 'mac' } else { 'linux' }
    $homeReal = Resolve-GpFolder $(if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME })
    $r = Test-GpFolder -Os $os -HomePath $homeReal -Path $real
    if (-not $r.ok) { Write-Host "get.ps1: $real is not shared: $($GpWords[$r.reason])"; return }
    if ($script:GpMounts | Where-Object { $_.path -eq $r.mirror }) { return }
    if ($r.warn -and -not $Sure) {
        if (-not (Read-GpYes "Share $real? Careful: $($GpWords[$r.warn]). The agent can read and change everything in it.")) {
            Write-Host "get.ps1: $real is not shared ($($GpWords[$r.warn]); -Yes shares it)"
            return
        }
    }
    $script:GpMounts.Add([pscustomobject]@{ host = $r.host; path = $r.mirror })
    Write-Host "get.ps1: $real is shared with the agent at $($r.mirror)"
}

# Select-GpFolders: the folders, from -Folder, else from the questions.
function Select-GpFolders {
    foreach ($f in $Folder) { Add-GpFolder $f -Sure:$Yes }
    if ($Folder.Count -or $NoFolders) { return }
    if (-not ($env:GP_GET_ANSWERS -or (Test-GpInteractive))) { return }
    Write-Host 'Folders the agent can use: none unless you choose them. Everything in a folder you share is the agent''s to read and change.'
    foreach ($k in 'Desktop', 'Documents', 'Downloads') {
        $p = Get-GpKnownFolder $k
        if ($p -and (Test-Path -LiteralPath $p -PathType Container) -and (Read-GpYes "Share your $k folder ($p)?")) { Add-GpFolder $p -Sure:$Yes }
    }
    while (Read-GpYes 'Add a folder?') {
        $p = Select-GpFolder
        if (-not $p) { break }
        Add-GpFolder $p -Sure:$Yes
    }
}

# Get-GpMountArgs: the docker run arguments for the folders: -v <host>:<mirror> each, and a bare -e GP_FOLDERS. The JSON
# itself goes through the environment ($script:GpFoldersJson, set by Start-GpAgent around docker run): Windows PowerShell 5.1
# does not escape the quotes inside a native program's argument, and docker would get GP_FOLDERS={home:C:\...}, not JSON.
function Get-GpMountArgs {
    $a = @()
    foreach ($m in $script:GpMounts) { $a += @('-v', "$($m.host):$($m.path)") }
    if ($script:GpMounts.Count) {
        $homeReal = Resolve-GpFolder $(if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME })
        $json = [pscustomobject]@{ home = $homeReal; folders = @($script:GpMounts) } | ConvertTo-Json -Compress -Depth 4
        $script:GpFoldersJson = $json
        $a += @('-e', 'GP_FOLDERS')
    }
    return , $a
}

if ($env:GP_GET_SOURCE -eq '1') { return }

$Image = if ($env:GP_IMAGE) { $env:GP_IMAGE } else { '@GP_IMAGE@' }
if ($Image -like '@*@') { Write-Error 'get.ps1: set $env:GP_IMAGE to the image to install (the release''s get.ps1 has it filled in)'; exit 2 }
if (-not $Name -or (-not $EditFolders -and (-not $Relay -or -not $Owner))) {
    Write-Error 'usage: get.ps1 -Name <agent name> -Relay <relay url> -Owner <owner public key> [-Updater yes|no] [-Folder <path>,...] [-NoFolders] [-Yes]; or get.ps1 -Name <agent name> -EditFolders [-Folder <path>,...] [-Yes]'
    exit 2
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Write-Error 'get.ps1: docker is not installed; install Docker Desktop first'; exit 1 }
docker version --format '{{.Server.Version}}' *> $null
if ($LASTEXITCODE -ne 0) { Write-Error 'get.ps1: Docker is not running; start Docker Desktop and try again'; exit 1 }

function Start-GpAgent([string]$slug) {
    $script:GpFoldersJson = $null
    $mountArgs = Get-GpMountArgs
    if ($script:GpFoldersJson) { $env:GP_FOLDERS = $script:GpFoldersJson } else { Remove-Item Env:GP_FOLDERS -ErrorAction SilentlyContinue }
    try {
        docker run -d --name "gp-$slug" --restart unless-stopped -v "gp-$slug-data:/data" @mountArgs $Image | Out-Null
        return ($LASTEXITCODE -eq 0)
    }
    finally { Remove-Item Env:GP_FOLDERS -ErrorAction SilentlyContinue }
}

# Get-GpOtherData <slug>: when a container gp-<slug> is here whose data is not in the volume gp-<slug>-data, the sentence that says where
# the data is and what to do; else nothing. This script would put a new agent, with a new key, in that agent's place.
# (The mounts come as JSON: Windows PowerShell 5.1 drops the double quotes a template with "/data" needs.)
function Get-GpOtherData([string]$slug) {
    $json = docker inspect --type container --format '{{json .Mounts}}' "gp-$slug" 2>$null
    if ($LASTEXITCODE -ne 0) { return }
    $where = 'in no volume or folder that Docker names'; $do = 'save what you need from it first'
    foreach ($m in ("$json" | ConvertFrom-Json)) {
        if ($m.Destination -ne '/data') { continue }
        if ($m.Type -eq 'volume' -and $m.Name -eq "gp-$slug-data") { return }
        if ($m.Type -eq 'volume' -and $m.Name) { $where = "in the volume $($m.Name)"; $do = 'update it by hand with that volume' }
        elseif ($m.Type -eq 'bind') { $where = "in the folder $($m.Source)"; $do = 'update it by hand with that folder' }
    }
    "get.ps1: nothing was changed, because the agent gp-$slug on this machine has its data $where and not in the volume gp-$slug-data, so a new agent with a new key would have taken its place: $do (the quick start, under Update), or choose another -Name for a new agent."
}

if ($EditFolders) {
    $slug = (docker run --rm $Image gp slug $Name | Select-String '^GP_SLUG=(.*)$').Matches.Groups[1].Value
    if (-not $slug) { Write-Error 'get.ps1: the name was refused'; exit 1 }
    $other = Get-GpOtherData $slug
    if ($other) { [Console]::Error.WriteLine($other); exit 1 }
    docker inspect --type container "gp-$slug" *> $null
    if ($LASTEXITCODE -ne 0) { Write-Error "get.ps1: no agent gp-$slug with its data volume gp-$slug-data on this machine"; exit 1 }
    $Image = docker inspect --format '{{.Config.Image}}' "gp-$slug"
    Select-GpFolders
    # The old container steps aside, stopped, and comes back if the new one does not start.
    docker rm -f "gp-$slug.old" *> $null
    docker stop "gp-$slug" | Out-Null
    docker rename "gp-$slug" "gp-$slug.old"
    if (Start-GpAgent $slug) {
        docker rm -f "gp-$slug.old" | Out-Null
        Write-Host "get.ps1: the agent runs again in container gp-$slug with the folders above, its data in volume gp-$slug-data"
        exit 0
    }
    docker rm -f "gp-$slug" *> $null
    docker rename "gp-$slug.old" "gp-$slug"
    docker start "gp-$slug" | Out-Null
    Write-Error 'get.ps1: the new container did not start; the agent runs as before'
    exit 1
}

if ($env:GP_NO_PULL -ne '1') { docker pull $Image | Write-Host; if ($LASTEXITCODE -ne 0) { exit 1 } }
$slug = (docker run --rm $Image gp slug $Name | Select-String '^GP_SLUG=(.*)$').Matches.Groups[1].Value
if (-not $slug) { Write-Error 'get.ps1: the name was refused'; exit 1 }
$other = Get-GpOtherData $slug # before init, which makes the volume and a key
if ($other) { [Console]::Error.WriteLine($other); exit 1 }
$out = docker run --rm -v "gp-$slug-data:/data" $Image init --name $Name --relay $Relay --owner $Owner
if ($LASTEXITCODE -ne 0) { $out | Write-Host; exit 1 }
Select-GpFolders
if (-not $script:GpMounts.Count -and ((docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "gp-$slug" 2>$null) -match '^GP_FOLDERS=')) {
    Write-Host 'get.ps1: the folders the agent had before are not shared now: give them again with -Folder (or -EditFolders later)'
}
docker rm -f "gp-$slug" *> $null
if (-not (Start-GpAgent $slug)) { exit 1 }
Write-Host "get.ps1: the agent runs in container gp-$slug, its data in volume gp-$slug-data"
if (-not $Updater) {
    docker inspect "gp-$slug.updater" *> $null
    if ($LASTEXITCODE -eq 0) { $Updater = 'yes' }
    elseif (Test-GpInteractive) {
        $answer = Read-Host 'Let GHOST Protocol update itself? Yes: it takes each new release by itself, a day after it came out and between two tasks, and goes back when one does not work. A helper with control of Docker does it. You can have the agent ask you first at any time. No: you update by hand. [y/N]'
        $Updater = if ($answer -match '^[Yy]') { 'yes' } else { 'no' }
    }
    else { $Updater = 'no' }
}
# -v: with the nameless /data volume Docker made for the helper. Never for the agent's own container, whose nameless volume may hold its key.
docker rm -f -v "gp-$slug.updater" *> $null
if ($Updater -eq 'yes') {
    docker run -d --name "gp-$slug.updater" --restart unless-stopped -v /var/run/docker.sock:/var/run/docker.sock $Image updater --target "gp-$slug" | Out-Null
    if ($LASTEXITCODE -ne 0) { exit 1 }
    Write-Host "get.ps1: the update helper runs in container gp-$slug.updater"
}
else { Write-Host 'get.ps1: no update helper; the agent says when a new version is out, and the quick start says how to update by hand' }
$out | Select-String '^GP_AGENT_PUBKEY=' | ForEach-Object { $_.Line }
