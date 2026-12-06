# Showcase draft: smooth ESP32-S3 expressions
Private case study draft — December 6, 2026. Physical motion was confirmed by the project owner. This is one project’s experience, not a toolkit requirement or general compatibility guarantee. Publication requires explicit opt-in.
## Working reference
- Board: Waveshare ESP32-S3-Touch-LCD-1.85B, SKU 34554, 360 × 360 round display, QSPI.
- ESP-IDF 5.5.6, LVGL 8.4.0. Do not upgrade merely to improve animation.
- Board support source: https://github.com/jpowen898/lvgl_hello_world/tree/0f2b74c466defbee69310d4bc5b9d4451a7a0c79
- Firmware reference: https://github.com/BuilderBench/esp32-expression/tree/c71df9cb3f9e911e43e54dca5d901209a70e7511
- Active source: firmware/idf/ExpressionFace.cpp; scripts/prepare_idf.py pins the BSP. Do not mistake the older Arduino code for the active build.
- Inspiration: https://github.com/jeremy-prt/bloub (simple morphing geometry and time-based animation; not an embedded driver).
## What worked in this project
- Retain verified display initialization, RGB565/display transport and LVGL version.
- Preallocate a small number of primitives; cache integer geometry and color, change only when needed; hide inactive objects; avoid expensive dynamic shadows, opacity layers and transforms. Use elapsed-time exponential easing rather than frame-dependent steps.
- Configure animation and display refresh timers at 16 ms; this is a target, not a measured display FPS.
- Stress test: 12-second repeating demo, typical mood holds 800 ms, easing time constant 42 ms, eye travel ±35 px, 120 ms saccades, 130 ms blinks and double-blink bursts. Touch selects a mood and exits automatic demo.
- Keep strict compiler warnings; separate loops and remove unused declarations. Mouth geometry made from overlapping primitives has scalloped edges; aesthetics can be refined separately.
## Physical validation
- GitHub Actions build 9 passed: https://github.com/BuilderBench/esp32-expression/actions/runs/47615288348
- App binary 492800 bytes, 8 MiB application partition, about 5.9% used.
- Main{Create} imported immutable firmware + SHA-256 manifest and wrote/readback-verified bootloader, partition table and app.
- OAK-D Lite 1280×720 hardware MJPEG, 30-second post-flash capture: 898 frames, 29.95 FPS, zero native sequence gaps, maximum host frame interval 34.33 ms; sampled images showed expressions changing. Luis directly confirmed fast and smooth motion. Actual display FPS was not instrumented; continuous playable video export was not implemented.
## Builder and platform lessons
- Raspberry Pi 5: insufficient USB power caused simultaneous camera/device disconnects. Known-good 5.1 V/5 A supply and usb_max_current_enable=1 restored 1600 mA shared USB limit; confirm power flags and stable capture. Only enable override with appropriate supply.
- Arm timestamped recording before flash, with adequate duration for queueing and flash; use a separate post-flash recording when necessary. Inspect actual images, verify readback, and ask the operator to confirm visual quality.
- Main{Create} 0.8.113 replaced hard asset admission failures with rolling eviction of old eligible bundles, protecting active jobs and latest verified source/security artifacts. R2 retention remains unverified.
- Self-hosted cached CI is preferred; runner assignment and cache speed gains remain unverified. Do not claim successful acceleration yet.
## Outcome and lessons
When the user confirms the physical behavior meets the goal, stop optimizing the example. Treat subsequent platform improvements as separate work. Reuse this validated reference when developing related hardware rather than starting from scratch.
