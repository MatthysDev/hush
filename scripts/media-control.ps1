# Helper started by Hush (see src/media.ts). Reads "pause" / "resume" lines on stdin and
# drives the media players that Windows knows about: the same ones the keyboard
# Play/Pause key controls (Spotify, a browser tab playing a video, ...).
# Only players that were playing are paused, and only those are resumed.
# When Hush exits, stdin closes: anything still held is resumed before this script ends.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]

function Wait-Result($operation, [type]$type) {
    $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
    if (-not $task.Wait(3000)) { throw 'media request timed out' }
    $task.Result
}

$manager = Wait-Result ($managerType::RequestAsync()) $managerType
$held = New-Object System.Collections.ArrayList

function Suspend-Players {
    foreach ($s in $manager.GetSessions()) {
        if ("$($s.GetPlaybackInfo().PlaybackStatus)" -eq 'Playing' -and (Wait-Result ($s.TryPauseAsync()) ([bool]))) {
            $null = $held.Add($s)
            [Console]::Out.WriteLine("paused $($s.SourceAppUserModelId)")
        }
    }
}

function Resume-Players {
    foreach ($s in $held) {
        try {
            # A player the user already restarted or closed is left alone.
            if ("$($s.GetPlaybackInfo().PlaybackStatus)" -eq 'Paused' -and (Wait-Result ($s.TryPlayAsync()) ([bool]))) {
                [Console]::Out.WriteLine("resumed $($s.SourceAppUserModelId)")
            }
        } catch { [Console]::Out.WriteLine("error $($_.Exception.Message)") }
    }
    $held.Clear()
}

[Console]::Out.WriteLine('ready')
try {
    # ReadLine returns $null when Hush exits, which ends the loop.
    while ($null -ne ($command = [Console]::In.ReadLine())) {
        try {
            if ($command -eq 'pause') { Suspend-Players }
            elseif ($command -eq 'resume') { Resume-Players }
            [Console]::Out.WriteLine("done $command")
        } catch { [Console]::Out.WriteLine("error $($_.Exception.Message)") }
    }
} finally {
    Resume-Players
}
