param(
  [ValidateSet("hard")]
  [string]$Mode = "hard",
  [switch]$NoRestart,
  [string]$LogPath,
  [switch]$Elevated
)

$ErrorActionPreference = "SilentlyContinue"

if (-not $LogPath) {
  $LogPath = Join-Path $env:TEMP ("speed-clean-" + [Guid]::NewGuid().ToString("N") + ".log")
}

$ExitFile = "$LogPath.exit"

function Write-Log([string]$text) {
  if ($null -eq $text) { $text = "" }
  Write-Output $text
  Add-Content -Path $LogPath -Value $text -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Write-Step([string]$text) {
  Write-Log ""
  Write-Log "========================================"
  Write-Log $text
  Write-Log "========================================"
}

function Ensure-Admin {
  $currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($currentIdentity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    if ($Elevated) {
      Write-Log "ERRO: execute como Administrador."
      Set-Content -Path $ExitFile -Value "5" -Encoding ASCII -ErrorAction SilentlyContinue
      exit 5
    }

    Write-Log "Solicitando permissão de Administrador (UAC)..."

    Remove-Item -Path $LogPath -Force -ErrorAction SilentlyContinue
    Remove-Item -Path $ExitFile -Force -ErrorAction SilentlyContinue

    $args = @(
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      $PSCommandPath,
      "-Mode",
      $Mode,
      "-LogPath",
      $LogPath,
      "-Elevated"
    )
    if ($NoRestart) { $args += "-NoRestart" }

    try {
      Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $args -Wait -ErrorAction Stop
    } catch {
      Write-Log "Cancelado ou falha ao elevar privilégios."
      Set-Content -Path $ExitFile -Value "7" -Encoding ASCII -ErrorAction SilentlyContinue
      exit 7
    }

    if (Test-Path $LogPath) {
      Get-Content -Path $LogPath -Raw -ErrorAction SilentlyContinue | Write-Output
    }

    $code = 6
    if (Test-Path $ExitFile) {
      $raw = (Get-Content -Path $ExitFile -Raw -ErrorAction SilentlyContinue).Trim()
      $parsed = 6
      if ([int]::TryParse($raw, [ref]$parsed)) { $code = $parsed }
    }
    exit $code
  }
}

function Stop-CitrixProcesses {
  Write-Step "[1/7] Finalizando processos"
  $names = @("wfcrun32", "selfservice", "receiver", "redirector")
  foreach ($n in $names) {
    Stop-Process -Name $n -Force
  }
}

function Stop-CitrixServices {
  Write-Step "[2/7] Parando serviços"
  $serviceNames = @("Citrix Workspace Service", "Citrix HDX Service")
  foreach ($svc in $serviceNames) {
    $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
    if ($s) {
      Stop-Service -Name $svc -Force
    } else {
      $byDisplay = Get-Service | Where-Object { $_.DisplayName -eq $svc }
      if ($byDisplay) {
        Stop-Service -Name $byDisplay.Name -Force
      }
    }
  }
}

function Get-CitrixUninstallEntries {
  $paths = @(
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )
  $entries = foreach ($p in $paths) {
    Get-ItemProperty $p | Where-Object { $_.DisplayName -like "Citrix*" -or $_.DisplayName -like "*Citrix*" }
  }
  $entries | Sort-Object DisplayName -Unique
}

function Uninstall-CitrixBestEffort {
  Write-Step "[3/7] Desinstalando Citrix (melhor esforço)"
  $entries = Get-CitrixUninstallEntries
  if (-not $entries) {
    Write-Log "Nenhuma entrada de desinstalação Citrix encontrada."
    return
  }

  foreach ($e in $entries) {
    $name = $e.DisplayName
    $uninstall = $e.UninstallString
    if (-not $uninstall) {
      Write-Log "Ignorado (sem UninstallString): $name"
      continue
    }

    if ($uninstall -match "MsiExec\.exe") {
      $guid = $null
      if ($uninstall -match "\{[0-9A-Fa-f\-]{36}\}") {
        $guid = $Matches[0]
      }
      if (-not $guid) {
        Write-Log "Ignorado (MSI sem GUID detectável): $name"
        continue
      }

      Write-Log "MSI: $name ($guid)"
      Start-Process -FilePath "msiexec.exe" -ArgumentList "/x", $guid, "/qn", "/norestart" -Wait -WindowStyle Hidden
    } else {
      Write-Log "Ignorado (não MSI, para evitar parâmetros incorretos): $name"
    }
  }
}

function Remove-CitrixFolders {
  Write-Step "[4/7] Removendo pastas"
  $folders = @(
    "C:\Program Files\Citrix",
    "C:\Program Files (x86)\Citrix",
    "$env:LOCALAPPDATA\Citrix",
    "$env:APPDATA\Citrix",
    "C:\ProgramData\Citrix"
  )
  foreach ($f in $folders) {
    if (Test-Path $f) {
      Remove-Item -Path $f -Recurse -Force
      Write-Log "Removido: $f"
    }
  }
}

function Clean-TempFiles {
  Write-Step "[5/7] Limpando arquivos temporários"
  $tempPath = $env:TEMP
  if (Test-Path $tempPath) {
    Get-ChildItem -Path $tempPath -Force | Remove-Item -Recurse -Force
    Write-Log "Limpo: $tempPath"
  }

  $ica = Join-Path $env:USERPROFILE "Downloads\*.ica"
  Remove-Item -Path $ica -Force
  Write-Log "Removido: $ica"
}

function Clean-Registry {
  Write-Step "[6/7] Limpando registro"
  $keys = @(
    "HKCU:\Software\Citrix",
    "HKLM:\Software\Citrix",
    "HKLM:\Software\WOW6432Node\Citrix"
  )
  foreach ($k in $keys) {
    if (Test-Path $k) {
      Remove-Item -Path $k -Recurse -Force
      Write-Log "Removido: $k"
    }
  }
}

function Reset-Network {
  Write-Step "[7/7] Resetando WinSock e rede"
  Start-Process -FilePath "netsh" -ArgumentList "winsock", "reset" -Wait -WindowStyle Hidden
  Start-Process -FilePath "ipconfig" -ArgumentList "/flushdns" -Wait -WindowStyle Hidden
  Write-Log "WinSock reset + flushdns concluídos."
}

Ensure-Admin
Stop-CitrixProcesses
Stop-CitrixServices
Uninstall-CitrixBestEffort
Remove-CitrixFolders
Clean-TempFiles
Clean-Registry
Reset-Network

Write-Log ""
Write-Log "========================================"
Write-Log "LIMPEZA FINALIZADA COM SUCESSO!"
Write-Log "========================================"
Write-Log ""
if (-not $NoRestart) {
  Write-Log "IMPORTANTE: reinicie o computador agora."
}

Set-Content -Path $ExitFile -Value "0" -Encoding ASCII -ErrorAction SilentlyContinue
