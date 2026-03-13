# Add Windows Firewall rule so Sonos can reach the stream server on port 8000.
# Run as Administrator: Right-click PowerShell -> Run as administrator, then:
#   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
#   cd e:\Projects\Browser_to_Sonos_extensions\scripts
#   .\add-firewall-rule.ps1

$ruleName = "Browser-to-Sonos Stream (Port 8000)"
$port = 8000

$existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Firewall rule '$ruleName' already exists."
    exit 0
}

New-NetFirewallRule -DisplayName $ruleName `
    -Direction Inbound `
    -Protocol TCP `
    -LocalPort $port `
    -Action Allow `
    -Profile Any

Write-Host "Added firewall rule: $ruleName (TCP port $port)"
Write-Host "Sonos devices can now reach the stream server."
