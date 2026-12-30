param([Parameter(Mandatory=$true)][string]$Source, [Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
# Stream the reviewed files, including dot directories, without a PowerShell
# pipeline per byte or a second recursive discovery of the staging tree.
$sourceRoot = [System.IO.Path]::GetFullPath($Source)
$prefix = [System.IO.Path]::GetFileName($sourceRoot) + '/'
$manifestName = 'package-manifest.json'
$manifest = [System.IO.File]::ReadAllText([System.IO.Path]::Combine($sourceRoot, $manifestName)) | ConvertFrom-Json
$archive = [System.IO.Compression.ZipFile]::Open($Destination, [System.IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($relative in @($manifestName) + $manifest.files.file) {
        if (!$relative -or $relative -match '(^|/)\.{1,2}(/|$)|[\\:]|^/') { throw 'Invalid package path' }
        $file = [System.IO.Path]::Combine($sourceRoot, $relative)
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $archive, $file, $prefix + $relative, [System.IO.Compression.CompressionLevel]::Fastest)
    }
} finally {
    $archive.Dispose()
}
