param(
  [string]$TaskName = "AgentHub-Nightly-Archive",
  [string]$Time = "03:30",
  [string]$ArchiveDir = (Join-Path $(if ((Test-Path (Join-Path $env:USERPROFILE ".openprojects")) -or -not (Test-Path (Join-Path $env:USERPROFILE ".agent-hub"))) { Join-Path $env:USERPROFILE ".openprojects" } else { Join-Path $env:USERPROFILE ".agent-hub" }) "archive"),
  [string]$NodePath = (Get-Command node.exe -ErrorAction Stop).Source,
  [string]$ScriptPath = (Join-Path $PSScriptRoot "migrate-runs.mjs")
)

$ErrorActionPreference = "Stop"
$args = "`"$ScriptPath`" --apply --prune-clean-worktrees --archive-dir `"$ArchiveDir`" --worktree-age-hours 24 --clean-worktree-age-days 30 --run-age-days 7"

$action = New-ScheduledTaskAction -Execute $NodePath -Argument $args
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "Nightly offload of completed openprojects runs and worktrees to $ArchiveDir" `
  -Force | Out-Null

Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-Table -AutoSize
