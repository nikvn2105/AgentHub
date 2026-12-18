param([switch]$RemoveFiles)

$ErrorActionPreference = 'Stop'
$taskName = 'AgentHubVoice'
$task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($task) {
    if ($task.State -eq 'Running') {
        Stop-ScheduledTask -InputObject $task
    }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
}

if ($RemoveFiles) {
    $voiceDir = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'AgentHub\voice'))
    if (Test-Path -LiteralPath $voiceDir) {
        $folder = Get-Item -LiteralPath $voiceDir -Force
        if (-not $folder.PSIsContainer -or $folder.FullName -ne $voiceDir -or
            ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unexpected ZiK install path: $voiceDir"
        }
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force
    }
}
Write-Host 'Uninstalled the AgentHubVoice scheduled task.'
