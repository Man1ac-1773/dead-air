# Dead Air: technical notes

A local studio tally light and silent-recording witness built with the Presage SmartSpectra SDK and FFmpeg. Dead Air compares live optical talking signals from your camera against the audio actually landing in your saved Matroska/WebM recording file—catching silent voice tracks even when your mic meter stays green.

## How It Works

```
┌─────────────────────────────┐   ┌───────────────────────┐   ┌───────────────────────────────┐
│  Presage SmartSpectra SDK   │   │   OS Mic Telemetry    │   │   Growing MKV/WebM on Disk    │
│  face.talking[].detected    │   │   (optional stream    │   │   ffmpeg -follow 1            │
│  + 478-pt landmark MAR      │   │   from adapter)       │   │   silencedetect + ashowinfo   │
│  (LandmarkSpeechGuard)      │   │                       │   │   + ffprobe + volumedetect    │
└──────────────┬──────────────┘   └───────────┬───────────┘   └───────────────┬───────────────┘
               │                              │                               │
               ▼                              ▼                               ▼
┌─────────────────────────────────────────────────────────────────────────────────────────────┐
│  DeadAirCorrelator + Root-Cause Enricher (dead-air/correlator.js, ipc.js)                   │
│  • Speech-gated pre-flight check once >= 0.6 s of visible speech is audible on disk         │
│  • Merges speech runs inside one continuous silence into ONE outage & ONE alert             │
│  • Never guesses silence on stalled readers or stalled camera ('unverified' / Can't verify)│
│  • No-camera audio-only watchdog warns on long silence (>= 8 s) with softer wording         │
│  • Extracts recorded WAV cliff waveform + probes alternate container tracks                 │
└─────────────────────────────────────────────┬───────────────────────────────────────────────┘
                                              ▼
      Minimal Studio Tally · Mini Tally (420x124) · Visual Flash · OS Alert · EDL / CSV
```

## 3-Way Fault Diagnosis

When an outage fires, Dead Air immediately classifies the likely cause and refines it asynchronously by inspecting alternate audio tracks inside the same file:

| Diagnosis `kind` | Meaning | Typical Cause |
|---|---|---|
| `routing_drop` | Mic input meter is active, but the saved voice track is silent (built-in test only) | OBS "Monitor Only (mute output)", unchecked recording track, exclusive-mode grab |
| `upstream_mute` | Both mic input and saved voice track are silent while you speak (built-in test only) | Hardware mute switch, wrong default OS input device, unplugged mic |
| `wrong_track` | Monitored track is silent, but another container track has real voice energy (`maxDb > -26`, `meanDb > -42`) | Multi-track routing mistake; hero card offers a one-click **Switch to Track N** button (1-based) |
| `file_silent` | External recorder source (OBS / Folder Watch) with no live mic telemetry stream | Saved track is silent (mic muted or misrouted — external recorder) |
| `audio_only_silence` | No-camera mode long silence (`>= 8 s`) | Cannot distinguish a pause from a fault without the camera |

Quiet ambient beds (for example, the demo adapter's `-32 dB` `BackgroundBed` track) intentionally stay below the `likelyVoice` threshold so downstream routing drops are not misclassified as `wrong_track`.

## Landmark Speech Guard

Presage's `face.talking[].detected` flag is cross-checked inside `speech-guard.js` against normalized inner-lip vertical opening (MAR, MediaPipe landmarks `13/14`, `82/87`, `312/317` divided by inter-ocular baseline `33/263`) over a 1.2 s sliding window:

- **`static_yawn`**: mouth held wide open (`marMean > 0.085`) with minimal syllable oscillation (`marTravel < 0.055`).
- **`closed_still`**: lips nearly closed and immobile (`marSpan < 0.014` and `marTravel < 0.035`).
- **`fallback`**: fewer than 8 landmark frames in the window falls back cleanly to the raw SDK flag so low-FPS setups never break.

You can toggle **Landmark guard** inside **Details → Timeline & Audio** for side-by-side comparison.

## Accessibility & Zero-Sidetone Support

Creators who are Deaf, hard of hearing, or recording without headphone sidetone cannot confirm audio by ear, and visual VU meters lie during downstream routing drops. Dead Air includes:

- **Silent Visual Alert Mode:** mute **Alert chime** while keeping the pulsing **Visual flash** border and native OS **Desktop alerts** active.
- **Recorded-File Cliff Waveform:** renders normalized RMS peaks straight from the saved `.mkv` file, showing green audible speech dropping to a red flatline at the outage boundary (also updated whenever you click **Hear last good line**).
- **Always-on-Top Mini Tally:** shrinks to a compact floating status bar while you present or record in another window.

## Open `RecorderAdapter` Contract

Any recorder (OBS, FFmpeg, custom capture pipelines) can plug into Dead Air by extending `RecorderAdapter` in `adapters.js` and emitting:

- `'recording-started'` `{ filePath, startWallMs, audioStreamIdx, sourceName, follow?, isTemp? }`
- `'file-changed'` `{ filePath }`
- `'recording-stopped'` `{ filePath? }`
- `'mic-level'` `{ db, linear, active }` (optional; unlocks `routing_drop` vs. `upstream_mute`)
- `'status'` `{ state, message }`
- `'error'` `Error`

Minimal custom adapter:

```js
const { RecorderAdapter } = require('./adapters');

class CustomRecorderAdapter extends RecorderAdapter {
  constructor() {
    super('custom-recorder');
  }
  async start({ filePath }) {
    this.emit('recording-started', {
      filePath,
      startWallMs: Date.now(),
      audioStreamIdx: 0,
      sourceName: 'Custom Recorder',
      follow: true,
    });
  }
  async stop() {
    this.emit('recording-stopped', {});
  }
}
```

Built-in adapters:

- `DemoFaultRecorderAdapter`: records a live 2-track flushed Matroska file (`Commentary` + `-32 dB` `BackgroundBed`) with live downstream-drop and upstream-mute fault toggles.
- `FolderWatchAdapter`: watches any directory for newly growing `.mkv` / `.webm` files or opens a closed file for inspection.
- `ObsWebSocketAdapter`: connects to `obs-websocket` 5.x via Node's built-in `WebSocket` and SHA-256 auth (zero extra npm dependencies).

## OBS Studio Setup

1. Set **Settings → Output → Recording → Recording Format** to **Matroska Video (`.mkv`)**.
2. Assign your microphone to an isolated audio track (e.g., Track 1 or Track 2) in **Advanced Audio Properties**.
3. In Dead Air, open **Details → Sources & Open Adapters** and either:
   - Click **Watch Recording Folder…** and select your OBS recording folder, or
   - Enable **Tools → WebSocket Server Settings** in OBS (default `ws://127.0.0.1:4455`) and click **Connect OBS**.

## Edit Marker Export

Outages export from **Details → Outages & Markers** as:

- **CMX 3600 EDL (`.edl`)**: Experimental Resolve / Premiere red timeline markers (assumes 30 fps) including outage duration and diagnosed `kind`.
- **CSV (`.csv`)**: columns `outage_id,start_sec,end_sec,start_tc,end_tc,duration_sec,cause,last_good_start_sec,last_good_end_sec,file`.

## Known Limits

- **Background noise hides losses:** Silence detection uses a loudness threshold (`-45 dB`). Hum, music, or game audio on the same track will mask a dead voice—always use a voice-only track.
- **Visible talking is not proof of speech:** Chewing has no dedicated detector, mouthing words can look like a loss, and nearly still-lip speech (ventriloquism) rarely triggers the signal.
- **Root-cause split requires mic telemetry:** Dead Air can only separate `routing_drop` from `upstream_mute` in the built-in live test / replay mode. With OBS or Folder Watch, silent tracks report `file_silent` (unless another container track carries voice, which triggers `wrong_track`).
- **One webcam, two apps on Linux:** OBS and Dead Air generally cannot share `/dev/video0` simultaneously. Let Dead Air use the webcam while OBS records the screen and mic.
- **Built-in live test uses Linux audio (PulseAudio/PipeWire):** The mic capture adapter is Linux-only as written. Use **Replay sample (no camera/key)** or **Folder Watch** elsewhere.
- **OBS live testing & pausing:** OBS integration is implemented via `obs-websocket` 5.x but not tested live here; pausing a recording or attaching mid-take is not yet supported.
- **EDL export is experimental:** Assumes 30 fps and has not yet been imported into DaVinci Resolve in this test cycle.

## Consent & Data Handling

- Camera capture starts only after you explicitly click **Enable camera** (or **Enable camera & start live test**), and stops immediately when you click **Stop camera** (stops the SDK session and releases media tracks).
- **Video stays on this device.** Telemetry is disabled (`enableTelemetry: false`), and the SDK contacts Presage to authenticate.
- Only the person recording should be on camera. Dead Air is not for monitoring other people.
- Temporary 2-track demo and replay `.mkv` files are tracked individually and deleted automatically on exit (and before each new test) unless **Keep demo file** is checked.
- Dead Air includes a **Use without camera** audio-only watchdog and makes no medical, diagnostic, or covert-monitoring claims.
- **Never distribute `dist/` bundles:** `build.mjs` embeds `SMARTSPECTRA_API_KEY` into the local renderer bundle at build time.

Setup and run steps are in the [main README](../README.md).
