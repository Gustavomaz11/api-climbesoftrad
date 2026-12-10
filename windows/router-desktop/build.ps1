param(
    [Parameter(Mandatory=$true)][string] $NodeHome,
    [Parameter(Mandatory=$true)][string] $WixBin,
    [string] $OutputDirectory = (Join-Path $PSScriptRoot '..\..\instalavel\desktop')
)
$ErrorActionPreference = 'Stop'
$NodeHome = (Resolve-Path -LiteralPath $NodeHome).Path
$WixBin = (Resolve-Path -LiteralPath $WixBin).Path
$project = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$agent = Join-Path $project 'agent'
$node = Join-Path $NodeHome 'node.exe'
$target = & $node -p "process.platform + '/' + process.arch + '/' + process.versions.node.split('.')[0]"
if ($target -ne 'win32/x64/24') { throw 'Use a distribuição oficial do Node 24 para Windows x64.' }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$scratchParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$scratch = (New-Item -ItemType Directory -Path (Join-Path $scratchParent ('ClimbeDicomBuild-' + [Guid]::NewGuid().ToString('N')))).FullName
function Invoke-BuildTool([string]$tool, [string[]]$arguments) {
    & $tool @arguments
    if ($LASTEXITCODE -ne 0) { throw "Falha em $tool (código $LASTEXITCODE)." }
}
try {
    $payload = (New-Item -ItemType Directory -Path "$scratch\runtime").FullName
    $stagedAgent = (New-Item -ItemType Directory -Path "$payload\agent").FullName
    Copy-Item -LiteralPath $node, "$NodeHome\LICENSE" -Destination $payload
    Copy-Item -LiteralPath "$agent\src" -Destination $stagedAgent -Recurse
    Copy-Item -LiteralPath "$agent\package.json","$agent\package-lock.json" -Destination $stagedAgent
    Invoke-BuildTool $node @("$NodeHome\node_modules\npm\bin\npm-cli.js",'ci','--prefix',$stagedAgent,'--omit=dev','--ignore-scripts','--no-audit','--no-fund')
    $exe = Join-Path $scratch 'ClimbeSoftRadEnvio.exe'
    $sources = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.cs' | ForEach-Object FullName)
    Invoke-BuildTool $compiler (@('/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001',"/out:$exe",
        '/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Net.Http.dll','/r:System.Configuration.dll',
        '/r:System.Security.dll','/r:System.Web.Extensions.dll',"$PSScriptRoot\..\shared\RouterFiles.cs") + $sources)
    Invoke-BuildTool "$WixBin\heat.exe" @('dir',$payload,'-nologo','-ag','-sreg','-scom','-srd','-sfrag',
        '-dr','INSTALLDIR','-cg','AgentPayload','-var','var.Payload','-out',"$scratch\Runtime.wxs")
    Invoke-BuildTool "$WixBin\candle.exe" @('-nologo','-arch','x64',"-dDesktopExe=$exe","-dPayload=$payload",
        "-dAppConfig=$PSScriptRoot\App.config",'-out',"$scratch\", "$PSScriptRoot\Package.wxs","$scratch\Runtime.wxs")
    $output = (New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
    $msi = Join-Path $output 'ClimbeSoftRad-Envio-DICOM-x64.msi'
    Invoke-BuildTool "$WixBin\light.exe" @('-nologo','-sval','-spdb','-out',$msi,"$scratch\Package.wixobj","$scratch\Runtime.wixobj")
    Get-Item -LiteralPath $msi | Select-Object FullName,Length
} finally {
    $buildDir = Get-Item -LiteralPath $scratch
    if ($buildDir.Parent.FullName.TrimEnd('\') -eq $scratchParent -and $buildDir.Name -match '^ClimbeDicomBuild-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $buildDir.FullName -Recurse -Force
    }
}
