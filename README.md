# Dead Air

**It knows you're talking when your recording doesn't.**

![Mic light: green. Levels: fine. Your file: silent.](docs/problem.png)

You can record for forty minutes with a green mic light and end up with a silent file. Dead Air watches for that while you are still recording. It uses the [Presage SmartSpectra SDK](https://smartspectra.presagetech.com/docs) to see when you are speaking, and checks whether sound is reaching the recording file on your disk.

| You are | The file has | Dead Air says |
|---|---|---|
| Talking | Sound | All good |
| Quiet | Silence | Just a pause |
| **Talking** | **Silence** | **DEAD AIR** |
| Not clearly visible | Anything | Can't tell, so it doesn't guess |

When it catches a loss, it plays back your last good line so you know where to pick up.

## Try it in two minutes, without a camera or key

You need Node.js 22 or newer and `ffmpeg` (which includes `ffprobe`).

```bash
npm install
npm start
```

Click **Replay sample (no camera/key)**. It runs a scripted 25-second recording with a voice, a harmless pause, a lost voice and a recovery. The talking signal in this sample is scripted, not live.

## Use it with your camera

1. Get an API key from [physiology.presagetech.com](https://physiology.presagetech.com).
2. Run `cp .env.example .env` and paste the key into `.env`.
3. Run `npm start`. On Linux, `./run.sh` also sets the webcam to a steady 30 fps.
4. Click **Enable camera & start live test**, start talking, then click **Simulate voice drop** and keep talking.

The live test needs Linux with PulseAudio or PipeWire. To watch your own recordings, open **Details** and choose **Watch Recording Folder**. Recordings must be `.mkv` or `.webm`, with your voice on its own track.

## What I measured

One person, one laptop, one room, with voice cuts made by the built-in test:

- **Live:** 9 of 9 voice cuts caught. The median was 2.9 seconds and the slowest was 5.8 seconds.
- **Offline replay of the same session, with room noise removed:** see below.

| | Cuts caught | False alarms in 8 pauses |
|---|---|---|
| Dead Air | 9 of 9 | 1 (a sip of water) |
| Plain 3-second silence alarm | 8 of 9 | 8 |
| Simple mouth-movement check | 9 of 9 | 0 to 2, depending on its threshold |

The live pauses also raised no alarms, but room noise kept the file from ever counting as silent, so they prove little. That is why I ran the replay. This is a small test, not an accuracy score.

## Limits

- Noise or music on the voice track can hide a loss.
- Sipping, chewing or mouthing words can look like talking.
- The OBS connection is written but has not been tested with a live OBS session.
- On Linux, OBS and Dead Air usually can't share one webcam.

## Privacy

- The camera starts only when you click, and **Stop camera** turns it off.
- Video stays on your device. SDK telemetry is turned off. The SDK contacts Presage to authenticate.
- Temporary test recordings are deleted on exit unless you choose **Keep demo file**.
- Use it only on yourself or with the speaker's consent. It makes no health claims.
- Don't share the `dist/` folder: the build puts your API key inside it.

## Tests

```bash
npm test
```

How detection, fault types and recorder adapters work is described in [docs/TECHNICAL.md](docs/TECHNICAL.md).

## Built with

Presage SmartSpectra SDK, Electron, esbuild and FFmpeg. Code is under the [MIT licence](LICENSE); the SDK has its own terms.
