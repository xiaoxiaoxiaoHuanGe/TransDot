# PowerShell 7 on the release machine. No private key is stored in Git or CI.
param(
 [Parameter(Mandatory)][ValidateSet('windows','android')] [string]$Platform,
 [Parameter(Mandatory)][string]$Directory,
 [Parameter(Mandatory)][string]$Version,
 [string]$Notes,
 [switch]$ExportPublic
)
$ErrorActionPreference='Stop'
$repo='xiaoxiaoxiaoHuanGe/TransDot'
$root=Split-Path $PSScriptRoot
$key=[Security.Cryptography.RSA]::Create()
$bytes=[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes("$env:LOCALAPPDATA/TransDot-Release/feed-key.dpapi"),$null,'CurrentUser')
try {
 $used=0
 $key.ImportPkcs8PrivateKey($bytes,[ref]$used)
 $pub=[Convert]::ToBase64String($key.ExportSubjectPublicKeyInfo())
 $paths=@("$root/desktop-v2/updater/public.b64","$root/android/app/src/main/res/raw/update_public.txt")
 foreach($p in $paths){
   if($ExportPublic -and !(Test-Path $p)){New-Item -ItemType Directory -Force (Split-Path $p)|Out-Null;[IO.File]::WriteAllText($p,$pub)}
   if([IO.File]::ReadAllText($p).Trim() -cne $pub){throw 'Unexpected signing identity'}
 }
 if($ExportPublic){return}
 if($Version -notmatch '^\d+\.\d+\.\d+$'){throw 'Invalid version'}
 if(!$Notes){throw 'Missing notes'}
 $url="https://github.com/$repo/releases/download/v$Version"
 if($Platform -eq 'android'){
  $manifest=Get-Content "$Directory/update.json" -Raw|ConvertFrom-Json
  if($manifest.versionName -ne $Version -or $manifest.versionCode -lt 1 -or $manifest.assets.Count -ne 2){throw 'Invalid Android manifest'}
  $code=$manifest.versionCode
  $names=@("TransDot-v$Version-arm64-v8a.apk","TransDot-v$Version-universal.apk")
 }else{
  $code=0
  $names=@("TransDot_${Version}_x64-setup.exe")
 }
 $assets=foreach($name in $names){
  $f=Get-Item "$Directory/$name"
  $hash=(Get-FileHash $f.FullName).Hash.ToLowerInvariant()
  if((Get-Content "$Directory/$name.sha256" -Raw).Trim() -cne "$hash  $name"){throw 'Checksum mismatch'}
  if($Platform -eq 'android'){
   $entry=@($manifest.assets|Where-Object url -eq "$url/$name")
   if($entry.Count -ne 1 -or $entry[0].sha256 -ne $hash -or $entry[0].size -ne $f.Length){throw 'Asset mismatch'}
   $entry[0]
  }else{
   if($f.VersionInfo.FileVersion -notin @($Version,"$Version.0")){throw 'Installer version mismatch'}
   @{abi='x64';size=$f.Length;sha256=$hash;url="$url/$name"}
  }
 }
 $doc=@{schema=1;platform=$Platform;versionName=$Version;versionCode=$code;notes=$Notes.Trim();assets=@($assets)}
 $raw=[Text.Encoding]::UTF8.GetBytes(($doc|ConvertTo-Json -Depth 6 -Compress))
 $sig=$key.SignData($raw,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
 $out=@{payload=[Convert]::ToBase64String($raw);signature=[Convert]::ToBase64String($sig)}|ConvertTo-Json -Compress
 if($out.Length -gt 10240){throw 'Manifest exceeds 10 KiB'}
 [IO.File]::WriteAllText((Join-Path (Resolve-Path $Directory) "$Platform-stable.json"),$out)
}finally{[Array]::Clear($bytes,0,$bytes.Length);$key.Dispose()}
