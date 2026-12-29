# Run on the release workstation after the platform release passed CI.
# No changes to GitHub or the server unless -Publish is explicit.
[CmdletBinding()]
param(
 [Parameter(Mandatory)][ValidateSet('android','windows')][string]$Platform,
 [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
 [Parameter(Mandatory)][string]$Directory,
 [switch]$Publish
)
$ErrorActionPreference='Stop'
$Platform=$Platform.ToLowerInvariant()
$Directory=(Resolve-Path $Directory).Path
$repo='xiaoxiaoxiaoHuanGe/TransDot'
$tag="v$Version"
$base="https://tdot.eyyy.top/updates/$Platform"
$remote="/opt/1panel/www/sites/tdot.eyyy.top/updates/$Platform"
$branch='update-feed'
$scriptRoot=Split-Path $PSScriptRoot
function Invoke-FeedGh {
 $out=& gh @args
 if($LASTEXITCODE){throw 'GitHub operation failed'}
 $out
}
function Invoke-FeedHost([string]$Command){
 & ssh -o BatchMode=yes mydesk-server $Command
 if($LASTEXITCODE){throw 'Update host operation failed'}
}
function Send-FeedFile($Name,$Destination){
 for($attempt=1;$attempt -le 3;$attempt++){
  & scp -q -o BatchMode=yes -o ServerAliveInterval=10 -o ConnectTimeout=15 (Join-Path $Directory $Name) "mydesk-server:$Destination"
  if($LASTEXITCODE -eq 0){return}
  if($attempt -lt 3){Start-Sleep -Seconds (2*$attempt)}
 }
 throw 'Upload failed after three attempts'
}
if($Platform -eq 'android'){
 $names=@("TransDot-v$Version-arm64-v8a.apk","TransDot-v$Version-universal.apk")
 $notes="$scriptRoot/docs/releases/v$Version.md"
}else{
 $names=@("TransDot_${Version}_x64-setup.exe")
 $notes="$scriptRoot/.github/release-notes/desktop-v$Version.md"
}
if($Publish){
 $who=Invoke-FeedGh api user --jq .login
 $access=Invoke-FeedGh repo view $repo --json 'nameWithOwner,viewerPermission' | ConvertFrom-Json
 if($who -ne 'xiaoxiaoxiaoHuanGe' -or $access.nameWithOwner -ne $repo -or $access.viewerPermission -notin 'ADMIN','WRITE','MAINTAIN'){throw 'Wrong repository or account'}
 $release=Invoke-FeedGh api "repos/$repo/releases/tags/$tag" | ConvertFrom-Json
 if($release.draft -or $release.prerelease -or $release.tag_name -cne $tag){throw 'Stable release required'}
 $head=Invoke-FeedGh api "repos/$repo/commits/$tag" --jq .sha
 if($head -ne (git rev-parse HEAD) -or (git status --porcelain)){throw 'Check out the clean release commit first'}
 foreach($name in $names){
  $asset=@($release.assets | Where-Object name -ceq $name)
  if($asset.Count -ne 1 -or $asset[0].digest -ne "sha256:$((Get-FileHash (Join-Path $Directory $name)).Hash)"){throw "Release hash mismatch $name"}
 }
}
& "$PSScriptRoot/Sign-Channel.ps1" -Platform $Platform -Directory $Directory -Version $Version -Notes (Get-Content $notes -Raw)
$manifest="$Platform-stable.json"
$path=Join-Path $Directory $manifest
$digest=(Get-FileHash $path).Hash.ToLowerInvariant()
if(!$Publish){Write-Output "Local manifest $path SHA256 $digest";return}

# The dedicated static site has no access to app sessions or the application database.
$stage="$remote/.stage-$([guid]::NewGuid().ToString('N'))"
Invoke-FeedHost "set -eu; test -d $remote; mkdir -m700 $stage"
foreach($name in $names){
 Send-FeedFile $name "$stage/$name"
 $hash=(Get-FileHash (Join-Path $Directory $name)).Hash.ToLowerInvariant()
 Invoke-FeedHost "set -eu; cd $stage; echo '$hash  $name' | sha256sum -c -; mkdir -p -m755 $remote/$Version; chmod 644 $name; if test -e $remote/$Version/$name; then cmp $name $remote/$Version/$name; else mv $name $remote/$Version/$name; fi; curl --max-time 180 -fsS $base/$Version/$name -o verified; echo '$hash  verified' | sha256sum -c -; unlink verified"
}
Send-FeedFile $manifest "$stage/stable.json"
Invoke-FeedHost "set -eu; cd $stage; echo '$digest  stable.json' | sha256sum -c -; chmod 644 stable.json"
# Publish the GitHub fallback with compare-and-swap, preserving the other channel.
$refs=Invoke-FeedGh api "repos/$repo/git/matching-refs/heads/$branch" | ConvertFrom-Json
if(!($refs | Where-Object ref -eq "refs/heads/$branch")){
 Invoke-FeedGh api "repos/$repo/git/refs" -f "ref=refs/heads/$branch" -f "sha=$head" | Out-Null
}
$tree=Invoke-FeedGh api "repos/$repo/git/trees/$branch`?recursive=1" | ConvertFrom-Json
if($tree.truncated){throw 'Incomplete feed tree'}
$source="$Platform/stable.json"
$entry=$tree.tree | Where-Object path -ceq $source
$api="repos/$repo/contents/$source"
$body=@{branch=$branch;message="Publish $Platform $tag";content=[Convert]::ToBase64String([IO.File]::ReadAllBytes($path))}
if($entry){
 $body.sha=$entry.sha
 $old=Invoke-FeedGh api "$api`?ref=$branch" | ConvertFrom-Json
 $envJson=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($old.content))|ConvertFrom-Json
 $previous=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($envJson.payload))|ConvertFrom-Json
 if([version]$previous.versionName -gt [version]$Version){throw 'Refusing to downgrade'}
}
if(!$entry -or $old.content.Replace("`n",'') -cne $body.content){
 $body|ConvertTo-Json -Compress | gh api --method PUT $api --input - | Out-Null
 if($LASTEXITCODE){throw 'Feed publication failed'}
}
$check=Invoke-FeedGh api "$api`?ref=$branch" | ConvertFrom-Json
if($check.content.Replace("`n",'') -cne $body.content){throw 'GitHub feed mismatch'}
Invoke-FeedHost "set -eu; cd $remote; if test -f stable.json; then cp -p stable.json $stage/previous; fi; mv $stage/stable.json stable.json; if ! (curl -fsS --max-time 15 $base/stable.json -o $stage/current && echo '$digest  $stage/current' | sha256sum -c -); then mv stable.json $stage/failed; if test -f $stage/previous; then mv $stage/previous stable.json; fi; exit 1; fi"
Write-Output "Verified $Platform $tag on both channels"
