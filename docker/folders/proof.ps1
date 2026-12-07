# The folders proof on a real Windows computer, about two minutes: every refusal
# and warning of the folder rule on real folders (junctions, short names,
# OneDrive, network drives), a junction out of a shared folder from inside a
# real container, and, with -Relay and -Owner, a real install with a folder and
# an Edit folders that keeps the agent's key and data.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File proof.ps1 -Get <the release's get.ps1, a path or a URL> [-Relay <url> -Owner <hex>] [-NoPicker]
#
# It makes its folders under %USERPROFILE%\gp-proof-<random> and removes them at
# the end. Each line is PASS, FAIL or SKIP with the step's id (R: refused, W:
# warning, S: links, O: OneDrive, P: picker, D: docker, E: edit). It ends with
# the counts; paste the whole output in the thread. Windows PowerShell 5.1 and
# PowerShell 7 both run it.
param(
    [Parameter(Mandatory = $true)][string]$Get,
    [string]$Relay = '',
    [string]$Owner = '',
    [switch]$NoPicker
)
$proofRelay = $Relay
$proofOwner = $Owner
$work = Join-Path ([IO.Path]::GetTempPath()) ("gp-proof-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
$getPath = Join-Path $work 'get.ps1'
if ($Get -match '^https?://') { Invoke-WebRequest -UseBasicParsing -Uri $Get -OutFile $getPath } else { Copy-Item -LiteralPath $Get -Destination $getPath }
$image = ''
$m = Select-String -LiteralPath $getPath -Pattern "^\`$Image = if \(\`$env:GP_IMAGE\) \{ \`$env:GP_IMAGE \} else \{ '([^']+)' \}"
if ($m -and $m.Matches[0].Groups[1].Value -notlike '@*@') { $image = $m.Matches[0].Groups[1].Value } elseif ($env:GP_IMAGE) { $image = $env:GP_IMAGE }

# get.ps1's own functions: the rule, the resolver, the known folders, the picker, the yes.
$env:GP_GET_SOURCE = '1'
. $getPath
Remove-Item Env:GP_GET_SOURCE
$ErrorActionPreference = 'Continue'

$script:pass = 0; $script:fail = 0; $script:skip = 0
function Ok([string]$id) { $script:pass++; Write-Output "PASS  $id" }
function No([string]$id, [string]$why) { $script:fail++; Write-Output "FAIL  $id`: $why" }
function Sk([string]$id, [string]$why) { $script:skip++; Write-Output "SKIP  $id`: $why" }
function Check([string]$id, $expected, $got) { if ("$expected" -eq "$got") { Ok $id } else { No $id "expected '$expected', got '$got'" } }

$homeReal = Resolve-GpFolder $env:USERPROFILE
# Verdict: what get.ps1 says of a folder, as it resolves it: not-found, refuse <reason>, or ok <warning or ->.
function Verdict([string]$path) {
    $real = Resolve-GpFolder $path
    if (-not $real) { return 'not-found' }
    $r = Test-GpFolder -Os 'win' -HomePath $homeReal -Path $real
    if (-not $r.ok) { return "refuse $($r.reason)" }
    if ($r.warn) { return "ok $($r.warn)" } else { return 'ok -' }
}
function Rule([string]$path) {
    $r = Test-GpFolder -Os 'win' -HomePath $homeReal -Path $path
    if (-not $r.ok) { return "refuse $($r.reason)" }
    if ($r.warn) { return "ok $($r.warn)" } else { return 'ok -' }
}

$osName = (Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue).Caption
Write-Output "GHOST Protocol folders proof: $osName, PowerShell $($PSVersionTable.PSVersion), image $(if ($image) { $image } else { 'unknown' })"
$tag = [guid]::NewGuid().ToString('N').Substring(0, 6)
$root = Join-Path $env:USERPROFILE "gp-proof-$tag"
foreach ($d in 'shared', 'secret', 'second', 'a,b', "it's", 'keys\.ssh', 'deep\KEYS\.AWS', 'Long Folder Name For Proof') { New-Item -ItemType Directory -Force -Path (Join-Path $root $d) | Out-Null }
Set-Content -LiteralPath (Join-Path $root 'secret\s.txt') -Value 'secret'
Set-Content -LiteralPath (Join-Path $root 'shared\plan.txt') -Value 'plan'

try {
    # Refusals.
    Check 'R1 a comma is refused (characters)' 'refuse characters' (Verdict (Join-Path $root 'a,b'))
    Check 'R1 a quote is refused (characters)' 'refuse characters' (Verdict (Join-Path $root "it's"))
    Check 'R1 a colon past the drive is refused (characters)' 'refuse characters' (Rule 'C:\a:b')
    [IO.Directory]::CreateDirectory("\\?\$root\dot.") | Out-Null
    $v = Verdict "\\?\$root\dot."
    if ($v -like 'ok*') { No 'R2 a name ending in a dot is not shared' $v } else { Ok "R2 a name ending in a dot is not shared ($v)" }
    Check 'R2 the rule refuses a name ending in a dot or a space (name)' 'refuse name' (Rule "$root\dot.")
    $long = Join-Path $root 'Long Folder Name For Proof'
    $short = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($long).ShortPath
    if ($short -and $short -ne $long -and $short -match '~\d') {
        Check 'R3 a short (8.3) name is refused by the rule (short-name)' 'refuse short-name' (Rule $short)
        Check 'R3 and is resolved to the folder itself' (Resolve-GpFolder $long) (Resolve-GpFolder $short)
    } else { Sk 'R3' 'this drive makes no short names (fsutil 8dot3name)' }
    Check 'R4 a share (\\server\share) is refused by the rule (network)' 'refuse network' (Rule '\\server\share\folder')
    $unc = Verdict '\\localhost\C$\Users'
    if ($unc -eq 'not-found') { Sk 'R4 \\localhost\C$' 'not reachable here (admin shares off)' } else { Check 'R4 \\localhost\C$ resolved is refused (network)' 'refuse network' $unc }
    $net = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Network' })
    if ($net.Count) { Check "R4 the mapped drive $($net[0].Name) is refused (network)" 'refuse network' (Verdict $net[0].Name) } else { Sk 'R4 mapped drive' 'none mapped: map one (net use Z: \\server\share) to check it' }
    Check 'R5 a path with .. is refused by the rule (not-canonical)' 'refuse not-canonical' (Rule "$root\shared\..\secret")
    Check 'R5 and is resolved first, to the real folder' (Resolve-GpFolder "$root\secret") (Resolve-GpFolder "$root\shared\..\secret")

    # Warnings.
    Check 'W1 your user folder warns (home)' 'ok home' (Verdict $env:USERPROFILE)
    Check 'W2 the folder holding it warns (contains-home)' 'ok contains-home' (Verdict (Split-Path $env:USERPROFILE))
    $sys = $env:SystemDrive + '\'
    Check "W3 $sys holds your user folder (contains-home)" 'ok contains-home' (Verdict $sys)
    $other = @([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady -and $_.Name -ne $sys })
    if ($other.Count) { Check "W3 the drive $($other[0].Name) warns (drive-root)" 'ok drive-root' (Verdict $other[0].Name) } else { Check 'W3 a drive root warns (drive-root), by the rule' 'ok drive-root' (Rule 'D:\') }
    $hid = Join-Path $env:USERPROFILE ".gp-proof-$tag"
    New-Item -ItemType Directory -Path $hid | Out-Null
    Check 'W4 a dot folder in your user folder warns (hidden)' 'ok hidden' (Verdict $hid)
    Remove-Item -LiteralPath $hid -Force
    Check 'W5 AppData warns (system)' 'ok system' (Verdict (Join-Path $env:USERPROFILE 'AppData'))
    Check 'W6 a folder in .ssh warns (credentials), at any depth' 'ok credentials' (Verdict "$root\keys\.ssh")
    Check 'W6 and in upper case, deeper (KEYS\.AWS)' 'ok credentials' (Verdict "$root\deep\KEYS\.AWS")
    Check 'W6 and asked in another case than on disk' 'ok credentials' (Verdict "$root\DEEP\keys\.aws")
    Check 'W0 a plain folder needs no yes' 'ok -' (Verdict "$root\shared")

    # The yes: a no, no; nothing, no; a yes, yes; -Yes, yes.
    $answers = Join-Path $work 'answers'
    $script:GpMounts.Clear(); Set-Content -LiteralPath $answers -Value 'n'; $env:GP_GET_ANSWERS = $answers
    Add-GpFolder "$root\keys\.ssh" | Out-Null
    Check 'W7 a no: not shared' 0 $script:GpMounts.Count
    Remove-Item Env:GP_GET_ANSWERS; $env:GP_GET_NO_TTY = '1'
    Add-GpFolder "$root\keys\.ssh" | Out-Null
    Check 'W7 no answer at all: not shared' 0 $script:GpMounts.Count
    Remove-Item Env:GP_GET_NO_TTY
    Set-Content -LiteralPath $answers -Value 'y'; $env:GP_GET_ANSWERS = $answers
    Add-GpFolder "$root\keys\.ssh" | Out-Null
    Check 'W7 a yes: shared' 1 $script:GpMounts.Count
    Remove-Item Env:GP_GET_ANSWERS
    $script:GpMounts.Clear(); Add-GpFolder "$root\keys\.ssh" -Sure | Out-Null
    Check 'W7 -Yes: shared' 1 $script:GpMounts.Count
    $script:GpMounts.Clear()

    # No user folder known: every folder warns.
    $nh = Test-GpFolder -Os 'win' -HomePath '' -Path (Resolve-GpFolder "$root\shared")
    Check 'W8 with no user folder known, a plain folder warns (no-home)' 'no-home' $nh.warn

    # Junctions and links.
    New-Item -ItemType Junction -Path "$root\link-to-secret" -Target "$root\secret" | Out-Null
    Check 'S1 a junction picked is checked as the folder it points to' (Resolve-GpFolder "$root\secret") (Resolve-GpFolder "$root\link-to-secret")
    New-Item -ItemType Junction -Path "$root\shared\out" -Target "$root\secret" | Out-Null
    $fileLink = $true
    try { New-Item -ItemType SymbolicLink -Path "$root\shared\file-link" -Target "$root\secret\s.txt" -ErrorAction Stop | Out-Null } catch { $fileLink = $false }

    # OneDrive and the known folders.
    foreach ($k in 'Desktop', 'Documents', 'Downloads') {
        $p = Get-GpKnownFolder $k
        $where = if ($p -match 'OneDrive') { 'in OneDrive' } else { 'on this computer' }
        if ($p -and (Test-Path -LiteralPath $p)) { Ok "O1 $k is found $where`: $p ($(Verdict $p))" } else { No "O1 $k" "not found at '$p'" }
    }

    # The picker.
    if (-not $NoPicker) {
        Write-Output "P1: the folder chooser opens: choose $root\shared"
        $picked = Select-GpFolder
        Check 'P1 the chooser gives the folder chosen' (Resolve-GpFolder "$root\shared") (Resolve-GpFolder $picked)
    } else { Sk 'P1' '-NoPicker' }

    # Docker: the folder at its mirror, read and write, and nothing beside it.
    docker version --format '{{.Server.Version}}' *> $null
    if (-not $image -or $LASTEXITCODE -ne 0) { Sk 'D1' 'no image, or Docker Desktop is not running' }
    else {
        $script:GpMounts.Clear(); Add-GpFolder "$root\shared" | Out-Null
        $mount = $script:GpMounts[0]
        $c = "gp-proof-check-$tag"
        docker create --name $c --entrypoint sleep -v "$($mount.host):$($mount.path)" $image 120 *> $null
        docker start $c *> $null
        if ($LASTEXITCODE -ne 0) { No 'D1' 'docker could not start the image with the folder' }
        else {
            Check 'D1 docker inspect: the only mount is the folder, at its mirror' $mount.path ((docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' $c).Trim())
            Check 'D2 the agent reads the folder' 'plan' ((docker exec -u node $c cat "$($mount.path)/plan.txt" 2>$null) -join '')
            docker exec -u node $c sh -c "echo hi > '$($mount.path)/from-agent.txt'" 2>$null
            Check 'D2 and what it writes is on this computer' 'hi' ((Get-Content -LiteralPath "$root\shared\from-agent.txt" -ErrorAction SilentlyContinue) -join '')
            Check 'S2 a junction in the folder to a folder beside it reaches nothing' '' ((docker exec -u node $c cat "$($mount.path)/out/s.txt" 2>$null) -join '')
            if ($fileLink) { Check 'S2 nor does a file link to a file beside it' '' ((docker exec -u node $c cat "$($mount.path)/file-link" 2>$null) -join '') } else { Sk 'S2 file link' 'Windows made no file link (Developer Mode off)' }
            $sec = (Test-GpFolder -Os 'win' -HomePath $homeReal -Path (Resolve-GpFolder "$root\secret")).mirror
            Check 'S2 nor is the folder beside it there' '' ((docker exec -u node $c cat "$sec/s.txt" 2>$null) -join '')
        }
        docker rm -f $c *> $null
        $script:GpMounts.Clear()
    }

    # A real install with a folder, then Edit folders: the key and the volume stay.
    if ($proofRelay -and $proofOwner -and $image) {
        $name = "Proof $tag"; $c = "gp-proof-$tag"
        $out = & $getPath -Name $name -Relay $proofRelay -Owner $proofOwner -Updater no -Folder "$root\shared" 6>$null 2>$null
        $key1 = (@($out) | Where-Object { "$_" -like 'GP_AGENT_PUBKEY=*' } | Select-Object -First 1) -replace '^GP_AGENT_PUBKEY=', ''
        if ($key1) { Ok 'E1 the install with -Folder prints the agent''s key' } else { No 'E1 the install with -Folder' 'no key printed' }
        $env1 = (docker exec $c printenv GP_FOLDERS 2>$null) -join ''
        $parsed = $null; try { $parsed = $env1 | ConvertFrom-Json -ErrorAction Stop } catch {}
        if ($parsed -and $parsed.folders.Count -eq 1) { Ok 'E1 the agent''s GP_FOLDERS is JSON naming the folder' } else { No 'E1 the agent''s GP_FOLDERS is JSON naming the folder' "got '$env1'" }
        Check 'E1 gp folders lists the folder' 1 (@(docker exec $c gp folders 2>&1 | Where-Object { "$_" -like '* = /host/*' }).Count)
        & $getPath -Name $name -EditFolders -Folder "$root\shared", "$root\second" 6>$null 2>$null | Out-Null
        for ($i = 0; $i -lt 10; $i++) { docker exec $c true 2>$null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }
        $key2 = ((docker exec $c gp status --json 2>$null) -join "`n" | ConvertFrom-Json).agent_pubkey
        Check 'E2 after Edit folders the agent has the same key' $key1 $key2
        Check 'E2 and both folders' 2 (@(docker exec $c gp folders 2>&1 | Where-Object { "$_" -like '* = /host/*' }).Count)
        Check 'E2 and the same data volume' "$c-data" (docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' $c)
        if ((Read-Host "Remove the proof agent $c and its data volume? [y/N]") -match '^[Yy]') { docker rm -f $c *> $null; docker volume rm "$c-data" *> $null; Write-Output "removed $c" } else { Write-Output "kept $c" }
    } else { Sk 'E1' 'give -Relay and -Owner for the install and Edit folders' }
}
finally {
    cmd /c rd /s /q "\\?\$root" 2>$null
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Output "pass $script:pass, fail $script:fail, skip $script:skip"
if ($script:fail) { exit 1 }
