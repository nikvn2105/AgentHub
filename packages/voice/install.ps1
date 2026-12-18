$ErrorActionPreference = 'Stop'

$voiceDir = Join-Path $env:LOCALAPPDATA 'AgentHub\voice'
$venvDir = Join-Path $voiceDir '.venv'
$python = Join-Path $venvDir 'Scripts\python.exe'
$pythonw = Join-Path $venvDir 'Scripts\pythonw.exe'
$modelsDir = Join-Path $voiceDir 'models'
$taskName = 'AgentHubVoice'

& python -c 'import sys; sys.exit(not (sys.version_info[:2] == (3, 13) and sys.maxsize > 2**32))'
if ($LASTEXITCODE -ne 0) { throw 'ZiK requires Python 3.13 x64 on PATH.' }

New-Item -ItemType Directory -Path $voiceDir -Force | Out-Null
$files = 'zik.py', 'download_models.py', 'requirements.txt', 'config.example.json'
foreach ($file in $files) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $voiceDir -Force
}

$config = Join-Path $voiceDir 'config.json'
if (-not (Test-Path -LiteralPath $config)) {
    Copy-Item -LiteralPath (Join-Path $voiceDir 'config.example.json') -Destination $config
}

& python -m venv $venvDir
if ($LASTEXITCODE -ne 0) { throw 'Could not create the ZiK virtual environment.' }
& $python -m pip --isolated install --disable-pip-version-check --no-cache-dir --only-binary=:all: --index-url https://pypi.org/simple -r (Join-Path $voiceDir 'requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'Could not install the ZiK Python packages.' }
& $python (Join-Path $voiceDir 'download_models.py') --dir $modelsDir
if ($LASTEXITCODE -ne 0) { throw 'Could not install the ZiK models.' }

$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $pythonw -Argument ('"{0}"' -f (Join-Path $voiceDir 'zik.py')) -WorkingDirectory $voiceDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Installed ZiK at $voiceDir. Task $taskName starts at logon."
