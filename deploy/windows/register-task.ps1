<#
.SYNOPSIS
  Windows にログオンしたら WSL2 を起こし、そのまま動かし続けるタスクを登録する（claude-deck 用）。

.EXAMPLE
  # 管理者の PowerShell で:
  powershell -ExecutionPolicy Bypass -File .\register-task.ps1 -Distro Ubuntu
  # 外すとき:
  powershell -ExecutionPolicy Bypass -File .\register-task.ps1 -Uninstall
#>
param(
  [string]$Distro = "Ubuntu",
  [string]$TaskName = "claude-deck-wsl",
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "タスク $TaskName を削除しました。"
  exit 0
}

$distros = (wsl.exe -l -q) -replace "`0", "" | Where-Object { $_ -ne "" }
if ($distros -notcontains $Distro) {
  Write-Error "WSL のディストリビューション '$Distro' が見つかりません。候補: $($distros -join ', ')"
}

# sleep infinity を走らせ続けることで WSL が止まらないようにする。
# systemd（wsl.conf の [boot] systemd=true）が claude-deck のユーザーサービスを起動する。
$cmd = "wsl.exe -d $Distro --exec /bin/sh -c 'sleep infinity'"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -Command `"$cmd`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description "claude-deck: WSL2 ($Distro) をログオン時に起動して動かし続ける" -Force | Out-Null

Write-Host "タスク $TaskName を登録しました。今すぐ動かすには: Start-ScheduledTask -TaskName $TaskName"
