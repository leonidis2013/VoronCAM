<p align="center"><img src="public/logo.svg" width="120" alt=""></p>

# VoronCAM

Watches, records and reports on your Klipper prints, on your own server. A self-hosted alternative to Obico.

![An alert in VoronCAM](docs/alert.png)

- **Failed prints:** a fast detector looks at the main camera every 10 seconds. A vision AI on your own Jetson gives a second opinion before anything is done to the print.
- **First layer:** the nozzle camera is read all through layer 1, and every look is marked on a map of the bed.
- **Filament run-out:** uses a filament sensor if Klipper has one, and the nozzle camera.
- **Nozzle blob or knocked camera:** compares the nozzle with its normal view. Needs no AI.
- **Two levels:** choose what happens when it *looks like* it is going wrong, and when it *really has*: nothing, alert, alert and pause if you don't answer, or pause right away.
- **Skip one part** and keep the rest printing. VoronCAM suggests which one.
- **Recording:** both cameras, searchable, with temperatures, flow, layers and alerts on one timeline. Timelapse included.
- **Print performance:** gantry leveling, probe repeatability, bed mesh, temperatures, motion, electronics and timing for every print, and trends across prints.
- **Your own graphs:** choose the pens, colors, scale and time in Settings, live and for recordings. Any number Klipper knows can be a pen.
- **Crash context:** when Klipper stops, the video, readings and the end of `klippy.log` are kept.
- **Alerts** through the Home Assistant app (buttons work from anywhere) and ntfy.
- **Made for** computers, phones (add it to the Home Screen) and a wall panel.

> Pausing depends on the network, the printer and the AI all working. VoronCAM is an extra pair of eyes, not a safety device. Never rely on it instead of a smoke detector, or for leaving a risky print alone.

## Install on TrueNAS

1. **Apps > Discover Apps > Custom App > Install via YAML**, and paste [`truenas-app.yaml`](truenas-app.yaml).
2. Open the log of the `voroncam` container and copy the **setup code**.
3. Open `http://<your TrueNAS>:9089`, enter the code and create your login.
4. In **Settings > Printer and cameras**, enter Moonraker's address and press **Connect and find cameras**.

The detector downloads its model (about 200 MB) once, on first start. On any other Docker machine: `docker compose up -d` with [`docker-compose.yml`](docker-compose.yml), then port 8080.

## Vision AI on a Jetson

With Ollama there is nothing to prepare on the Jetson except that it listens on the network (`OLLAMA_HOST=0.0.0.0`). In **Settings > AI** enter `http://<your Jetson>:11434`, pick a model and press **Save**. If Ollama does not have the model yet, VoronCAM downloads it there and shows the progress. Then press **Test**.

Any other server that speaks the OpenAI format works too, but it must already have its model.

| Model | Download | When |
|---|---|---|
| `qwen3-vl:4b-instruct` | 3.3 GB | Best place to start |
| `qwen3-vl:2b-instruct` | 1.9 GB | Quicker, leaves room for other models, misses more |
| `qwen2.5vl:3b` | 3.2 GB | If the first one does not run |
| `gemma3:4b` | 3.3 GB | If the others keep getting the same thing wrong |

All fit a Jetson with 8 GB. Avoid models that think out loud before answering: they run out of time here.

- **Check that it uses the GPU:** the test in Settings tells you, and how long an answer took. On the CPU, answers are too slow. JetPack 7 users have reported this with Ollama's standard installer. Starting it with `JETSON_JETPACK=6` in its environment has helped some (`sudo systemctl edit ollama`, add `[Service]` and `Environment="JETSON_JETPACK=6"`, then `sudo systemctl restart ollama`); building `llama.cpp` with CUDA and running `llama-server` also works here.
- **Short of memory?** Other models loaded at the same time share the same 8 GB.
- Without a vision AI, failed prints, blobs and camera problems are still watched. First layer, camera-based run-out and the bed check need it.

## Reaching it from outside

Put it behind a reverse proxy with https. Do not forward the port itself. For nginx:

```nginx
location / {
    proxy_pass http://<your TrueNAS>:9089;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 1h;
}
```

The two `X-Forwarded` lines matter: without them VoronCAM thinks every visitor is at home.

Then, at the https address: **Settings > Security > Add a passkey**, turn on **Only passkeys from outside**, and enter the address in **Settings > Alerts**.

**How it is protected:** one user, passwords stored with scrypt, passkeys that require your face, finger or PIN, growing waits after wrong tries, strict cookies, a fresh confirmation before logins or keys change, and tokens encrypted on disk and never shown again. Nothing but the sign-in page is served to strangers.

**Locked out?** `docker exec voroncam node server.js --reset-login`, then use the new setup code from the log. Prints and settings stay.

## On a wall panel

**Settings > Security > Make a panel link** gives an address for a kiosk or dashboard, also inside a frame. It works on your home network only, can watch, pause and answer alerts, and cannot change settings. Use the `http://` home address if the dashboard itself is `http://`.

## Good to know

- **Run-out by camera is late by nature:** the camera sees the nozzle, not the spool, so it notices after plastic stops coming out. A filament switch in Klipper catches it earlier, and VoronCAM uses it by itself.
- **A pause waits for the current move.** During `PRINT_START` Klipper finishes that macro first.
- **Space:** at the normal settings, expect very roughly 0.2 to 0.6 GB per hour for two cameras. The oldest videos go first; reports stay.
- **Only one app per job:** if Obico runs too, both can pause a print. Turn one off once you trust the other.

## Updates

Versions are year.major.minor, for example `2026.01.00`. VoronCAM shows when a new one is out; redeploy the app to get it.

## For developers

No npm packages. `npm test` runs everything against a pretend printer (about 6 minutes, needs ffmpeg; `node test/run.js --quick` for the short part). `npm run demo` opens a demo at port 8090.

The failure detection model comes from the [Obico project](https://github.com/TheSpaghettiDetective/obico-server) (AGPL-3.0). It is downloaded from there when first started and is not part of this repository.

© Jerod Ulicki
