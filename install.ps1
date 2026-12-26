[CmdletBinding()]
param(
  [Alias('ProfileName')][string]$Profile = 'web',
  [ValidateSet('install','upgrade','remove','check')][string]$Action = 'install',
  [string]$Repo = '',
  [string]$Spec = ''
)
$ErrorActionPreference = 'Stop'
$arguments = @((Join-Path $PSScriptRoot 'manage.mjs'), $Action, $Profile)
if ($Spec) { $arguments += $Spec } elseif ($Repo) { $arguments += $Repo }
& node @arguments
if ($LASTEXITCODE -ne 0) { throw "DSH operation failed (exit $LASTEXITCODE)" }
