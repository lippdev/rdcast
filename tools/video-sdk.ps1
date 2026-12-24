# Build-time headers and Intel dispatcher only. GPU runtimes come from the driver.
param([string]$Root = "$PSScriptRoot/../target/video-sdk")
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
New-Item -ItemType Directory -Path $Root -Force | Out-Null
$Root = (Resolve-Path $Root).Path
function Get-VideoSdk($Name, $Repo, $Commit, $Sparse) {
    $dir = "$Root/$Name"
    git init -q $dir
    git -C $dir config remote.origin.url "https://github.com/$Repo.git"
    git -C $dir config remote.origin.promisor true
    git -C $dir config remote.origin.partialclonefilter blob:none
    if ($Sparse) { git -C $dir sparse-checkout set $Sparse }
    git -C $dir fetch --depth=1 --filter=blob:none origin $Commit
    git -C $dir checkout --detach --quiet $Commit
}
Get-VideoSdk AMF GPUOpen-LibrariesAndSDKs/AMF 57ee0cfb0e1a08d9041f77435653794c1b012be0 amf/public/include
Get-VideoSdk nv FFmpeg/nv-codec-headers 1889e62e2d35ff7aa9baca2bceb14f053785e6f1 include
Get-VideoSdk libvpl intel/libvpl ec718e8ede859f16d29c3cdeba3a3025031bc83d
cmake -S "$Root/libvpl" -B "$Root/build" -A x64 -DBUILD_SHARED_LIBS=OFF -DBUILD_EXPERIMENTAL=OFF
cmake --build "$Root/build" --config Release --target VPL --parallel 4
if (!(Test-Path "$Root/build/Release/vpl.lib")) { throw 'Missing Intel dispatcher' }
$env:RDCAST_VIDEO_SDK = $Root
if ($env:GITHUB_ENV) { "RDCAST_VIDEO_SDK=$Root" >> $env:GITHUB_ENV }
