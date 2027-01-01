# VM Stream guest clipboard agent (Andrew Jan 1, 2027).
# VMware's VNC server carries no clipboard, so this tiny loop syncs
# the guest clipboard with the NUC bridge both ways. Text only,
# in-memory on the NUC, tailnet only. Installed in Startup.
$Base = "http://100.87.81.52:8494"
$last = ""
$seq = 0
while ($true) {
  try {
    $d = Invoke-RestMethod -Uri "$Base/api/clipboard?source=guest" -TimeoutSec 5
    if ($d.seq -gt $seq) {
      $seq = $d.seq
      if ($d.source -eq "browser" -and $d.text -and $d.text -ne $last) {
        Set-Clipboard -Value $d.text
        $last = $d.text
      }
    }
    $cur = Get-Clipboard -Raw -ErrorAction SilentlyContinue
    if ($cur -and $cur -ne $last) {
      $last = $cur
      $body = @{ text = $cur; source = "guest" } | ConvertTo-Json
      $r = Invoke-RestMethod -Uri "$Base/api/clipboard" -Method Post `
        -ContentType "application/json" -Body $body -TimeoutSec 5
      $seq = $r.seq
    }
  } catch { }
  Start-Sleep -Milliseconds 1200
}
