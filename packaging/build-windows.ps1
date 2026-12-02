$ErrorActionPreference = "Stop"

function Invoke-Uv {
    & uv @args
    if ($LASTEXITCODE -ne 0) {
        throw "uv $($args -join ' ') failed with exit code $LASTEXITCODE."
    }
}

$rootDir = Split-Path -Parent $PSScriptRoot
$browserStagingDir = Join-Path $rootDir "build/playwright-browsers"
Push-Location $rootDir
try {
    Invoke-Uv sync --locked --extra dev
    if (Test-Path $browserStagingDir) {
        Remove-Item -LiteralPath $browserStagingDir -Recurse -Force
    }
    $previousBrowserPath = $env:PLAYWRIGHT_BROWSERS_PATH
    try {
        $env:PLAYWRIGHT_BROWSERS_PATH = $browserStagingDir
        Invoke-Uv run --locked playwright install chromium
    } finally {
        $env:PLAYWRIGHT_BROWSERS_PATH = $previousBrowserPath
    }
    Invoke-Uv run --locked python packaging/playwright_browsers.py clear-package-local
    Invoke-Uv run --locked pyinstaller --noconfirm --clean packaging/160grab.spec
    Invoke-Uv run --locked python packaging/playwright_browsers.py sync-into-bundle --source $browserStagingDir --bundle-root "$rootDir/dist/160Grab/_internal"
    Invoke-Uv run --locked python packaging/build_release.py --platform windows --arch x64
} finally {
    Pop-Location
}
