# Sonos 402 Diagnostic Script
# Run from project root: .\scripts\diagnose-sonos-402.ps1
# Checks: firewall, network, Sonos reachability

Write-Host "=== Sonos 402 Diagnostic ===" -ForegroundColor Cyan

# 1. Firewall rule for port 8000
Write-Host "`n[1] Firewall rule (port 8000):" -ForegroundColor Yellow
$rule = Get-NetFirewallRule -DisplayName "Browser-to-Sonos Stream (Port 8000)" -ErrorAction SilentlyContinue
if ($rule) {
    Write-Host "  OK - Rule exists" -ForegroundColor Green
} else {
    Write-Host "  MISSING - Run: .\scripts\add-firewall-rule.ps1 as Administrator" -ForegroundColor Red
}

# 2. Local port 8000 listening
Write-Host "`n[2] Port 8000 listening:" -ForegroundColor Yellow
$listening = netstat -an | Select-String ":8000.*LISTENING"
if ($listening) {
    Write-Host "  OK - Something is listening on 8000" -ForegroundColor Green
} else {
    Write-Host "  NOT LISTENING - Start companion server first (npm run dev)" -ForegroundColor Red
}

# 3. Network interfaces
Write-Host "`n[3] Your IP addresses:" -ForegroundColor Yellow
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike "127.*" } | ForEach-Object {
    Write-Host "  $($_.IPAddress) ($($_.InterfaceAlias))"
}

# 4. Instructions
Write-Host "`n[4] For local stream (our server):" -ForegroundColor Yellow
Write-Host "  - Sonos (192.168.2.x) must reach PC on port 8000"
Write-Host "  - Set STREAM_HOST to PC IP on Sonos subnet, e.g:"
Write-Host "    `$env:STREAM_HOST = `"192.168.2.XXX`""
Write-Host "  - From phone/device on 192.168.2.x, test the current Stream URL printed by the server at startup (http://PC_IP:8000/stream/<token>.mp3)"

Write-Host "`n[5] Test stream reachability (run when server is up):" -ForegroundColor Yellow
$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -like "192.168.*" } | Select-Object -First 1).IPAddress
if ($ip) {
    Write-Host "  curl -I <Stream URL from server console>   (host should be ${ip})"
} else {
    Write-Host "  curl -I <Stream URL from server console>"
}
