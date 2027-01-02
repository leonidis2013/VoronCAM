<p align="center"><img src="public/logo.svg" width="120" alt=""></p>

# VoronCAM

Watches, records and reports on your Klipper prints, on your own server. A self-hosted alternative to Obico.

![An alert in VoronCAM](docs/alert.png)

- **Failed prints:** a fast detector looks at the main camera every 10 seconds. A vision AI on your own Jetson gives a second opinion before anything is done to the print.
- **First layer:** the nozzle camera is read all through layer 1, and every look is marked on a map of the bed.
- **First layer scan:** when layer 1 is done, the nozzle camera passes over every part, and jumps over empty bed, also inside a part. The live video is measured on the way, places that differ from the rest of the layer go to the vision AI, and photos are kept only of problems. Tap the bed map to see any spot in the recording. Needs a small macro on the printer.
- **Bed not clear:** one look as each print starts, while the bed heats. Alerts only.
- **Filament run-out:** uses a filament sensor if Klipper has one, and the nozzle camera.
- **Nozzle blob or knocked camera:** compares the nozzle with its normal view. Needs no AI.
- **Two levels:** choose what happens when it *looks like* it is going wrong, and when it *really has*: nothing, alert, alert and pause if you don't answer, or pause right away.
- **AI log:** the last exchanges with the vision AI word for word, and when the AI server dropped off and came back.
- **What is going on:** `M117` and `RESPOND` messages from your macros, bed heating, homing, leveling and mesh, in one list with the alerts.
- **Skip one part** and keep the rest printing. VoronCAM suggests which one.
- **Recording:** both cameras, searchable, with temperatures, flow, layers and alerts on one timeline. Play it from 0.1× to 60×, or step picture by picture. More pictures a second during the first layer and while a check is worried. A timelapse of each camera.
- **AI history:** every picture the vision AI looked at, what it said, which model, and how long it took, also when it gave no answer. Mark answers right or wrong.
- **Compare models:** show the same saved pictures to several models and see speed and answers side by side.
- **Your own questions:** read, change and test what the vision AI is asked. Compare a new question with the saved one on the pictures you marked.
- **Learns from what it missed:** mark a failure that no check noticed, live or in the recording. VoronCAM then tells you whether your present settings would notice it, and uses the picture to compare questions and models.
- **Reports:** one button puts an alert, an answer or a moment into a text with pictures, ready to paste into a chat with Claude. Addresses and keys are left out.
- **Filament tuning:** prints a small test, takes a sharp picture of every sample and suggests the best value, in OrcaSlicer's order: temperature, max volumetric speed, first layer height, pressure advance, flow, cooling (fan and layer time), retraction and bridging (fan, speed and flow). Then size and shrinkage with a caliper, and a fit test by hand.
- **Filament library:** every tuned value of every filament with its unit, date and pictures. A test starts from these values and saves its result to them. When an early value changes, the later ones are marked.
- **Printer tuning:** Voron's own steps in Voron's order, then max acceleration and speed, fine vertical lines (VFA) and skew, with targets, commands and a place for your results.
- **Print quality:** sharp close-ups through every print, a line evenness score, and two prints side by side with every OrcaSlicer setting that differs.
- **Print performance:** gantry leveling, probe repeatability, bed mesh, temperatures, motion, electronics and timing for every print, and trends across prints.
- **Your own graphs:** choose the pens, colors, scale and time in Settings, live and for recordings. Any number Klipper knows can be a pen.
- **Does it fit?** The whole G-code file is read as a print starts, with Klipper's skew correction added. A move past the end of an axis is reported then, not hours later when Klipper gets there.
- **Plain words:** common Klipper errors come with what they mean and what to check first.
- **Watches the watchers:** you are told when a camera, the detector or the recording stops working during a print. A pause that fails is tried again, and so is an urgent message that reached nobody.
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

## Tuning assistant

The **Tuning** tab needs a nozzle camera. Aim it once: VoronCAM prints a small cross, takes 25 pictures from around it, and you tap the cross in the sharpest one. After that, each test prints its samples, parks the toolhead over each one, takes a picture and compares them.

- **Stay at the printer.** A test heats, homes and moves right away. It can only be started from your home network, and only after you confirm that the bed is clear.
- **It is not AI.** The pictures are measured with plain image math. The vision AI only checks that the bed is empty before a test.
- **Help is on the page.** Every test shows drawings of good and bad samples, and the **?** at the top explains the rest.
- **Faster repeats.** Most of the time goes to heating, heat soak and leveling. If your start macro takes `SOAK=` (minutes), VoronCAM fills in a shorter soak while the printer is still hot.
- **Printer first, then filament.** The Printer tuning part lists Voron's steps. VoronCAM does not run those commands.
- **Choose a filament.** Its values are carried from test to test, and the sample you choose is saved to it. The first start makes entries from your earlier tests.
- **Size and fit need no camera.** The size test prints a plus sign of 120 mm. Your four caliper readings give OrcaSlicer's Shrinkage (XY) and X-Y compensation. The fit test prints holes with growing gaps and a peg.
- **The temperature test** changes the hotend temperature while it runs, from hot to cold, and waits for each step.
- **It suggests, you decide.** The measuring compares pictures, so light, a shiny bed or black filament can fool it. Look at the pictures before you choose.
- **It never changes the printer's configuration.** You enter the value in OrcaSlicer. Pressure advance can also be set until Klipper restarts.
- The test starts with `PRINT_START BED_TEMP={bed} EXTRUDER_TEMP={temp}` and ends with `PRINT_END`. If your macros use other names, change the lines on the same page. **Look at the G-code** shows the whole test before you run it.

**Blurry nozzle pictures?** Moving pictures blur when the camera's shutter is slow. If yours allows it, lower `exposure_time_absolute` in `crowsnest.conf` and raise `gain`.

## First layer scan

1. Copy [`klipper/voroncam_scan.cfg`](klipper/voroncam_scan.cfg) into your Klipper config folder, add `[include voroncam_scan.cfg]` to `printer.cfg` and restart Klipper.
2. In OrcaSlicer, under **Printer settings > Machine G-code > Before layer change G-code**, add `_VORONCAM_SCAN CURRENT_LAYER={layer_num + 1}`. If Obico's `_OBICO_LAYER_CHANGE` is there, only change its name.
3. Slice again. In VoronCAM, **Settings > Checks** has the switch, the speed and the distance between passes.

VoronCAM reads from the G-code where layer 1 has plastic, so a grid or a frame is scanned along its walls and not across its holes. With an older macro, or when the file cannot be read, the scan follows the outlines of the parts.

**Updating from before 2027.01?** Copy the macro file again and restart Klipper.

After layer 1 the nozzle lifts, cools to 150 °C with the part fan and the camera passes over the parts. Then it heats up again and prints on. If the printer has a `_BRUSH_WIPE` macro (with `start_x`, `brush_y` and `wipe_z`), the nozzle is scrubbed before the pictures and again before it prints on. The measuring keeps up with the camera and needs no AI. The AI looks at up to 24 odd places and a few ordinary ones, during the scan and after it. The scan alerts and never pauses the print. It needs object labels (**Label objects** in OrcaSlicer) to know where the parts are.

- **Pause and Cancel wait until the scan is over.** The emergency stop does not.
- After a Klipper restart the scan is off until VoronCAM has connected.
- With **May control the printer** off, there is no scan.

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
- **Space:** at the normal settings, expect very roughly 0.2 to 0.7 GB per hour for two cameras. The oldest videos go first; reports stay.

## Updates

Versions are year.major.minor, for example `2026.01.00`. VoronCAM shows when a new one is out; redeploy the app to get it.

## For developers

No npm packages. `npm test` runs everything against a pretend printer (about 6 minutes, needs ffmpeg; `node test/run.js --quick` for the short part). `npm run demo` opens a demo at port 8090.

The failure detection model comes from the [Obico project](https://github.com/TheSpaghettiDetective/obico-server) (AGPL-3.0). It is downloaded from there when first started and is not part of this repository.

© Jerod Ulicki
