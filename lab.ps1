# A single Python parent keeps 1Password's Windows app authorization in one process.
if (-not (Get-Command python -CommandType Application -ErrorAction SilentlyContinue)) {
    Write-Error "Install Python 3.11 or later and retry."
    exit 1
}
& python -B (Join-Path $PSScriptRoot "lab") @args
exit $LASTEXITCODE
