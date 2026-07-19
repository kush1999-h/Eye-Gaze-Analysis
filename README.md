# Eye Gaze Analysis

Local continuous gaze tracking for UI/UX analysis. This project trains one continuous gaze-coordinate model.

## What It Does

- `run_calibration.py` opens a fullscreen 9x7 near-edge calibration flow.
- Calibration collects exact target coordinates across five guided head states: center, slight left, slight right, slight up, and slight down.
- `point_calibration.py` trains multiple regressors and saves the best model payload.
- `test_gaze_point.py` opens a fullscreen tester, plots the smoothed gaze point, draws a trail, warns when head pose leaves the calibrated range, and logs a UI/UX gaze session CSV.

Generated local files:

- Dataset: `data/local_user/gaze_point.csv`
- Model payload: `models/local_user/model_point.pkl`
- Session logs: `data/local_user/gaze_session_<timestamp>.csv`

## Setup

```powershell
cd C:\Users\kushh\Desktop\eye_gaze_analysis
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
```

Verify imports:

```powershell
python -c "import cv2, mediapipe, sklearn, PIL, numpy; print('imports ok')"
```

Check the webcam:

```powershell
python check_camera.py
```

If the wrong camera opens:

```powershell
$env:EYE_GAZE_CAMERA_INDEX="0"
python check_camera.py
```

## Calibrate

```powershell
python run_calibration.py
```

The calibration screen starts paused:

- Press `S` to start or resume data collection.
- Press `P` to pause data collection.
- Press `Esc` to stop.

Follow the red target. Move your head only as instructed by the phase text. Calibration now uses near-edge targets from 3% to 97% of the screen, collecting 3780 valid samples before training and saving the best regressor. You must recalibrate after this change because older models did not include true edge samples.

## Test And Log

```powershell
python test_gaze_point.py
```

- Green point: head pose is inside the calibrated range.
- Yellow point: head pose or quality is outside the calibrated range.
- Press `Esc` to close.

Each test run writes a gaze session CSV under `data/local_user`.

python run_calibration.py

python test_gaze_point.py

## Chrome Extension UX Reporting Workflow

The Chrome extension records website attention using the hidden Python native runtime, not the fullscreen tester.

1. Load `chrome-extension/` as an unpacked Chrome extension.
2. Register the native host with `chrome-extension/native-host/install_host_windows.ps1`.
3. Open the target webpage in the final viewport layout you will use for recording.
4. Connect the native host from the extension UI.
5. Run page mapping calibration. Mapping uses 9 browser targets and is valid only for the same viewport/window layout.
6. Confirm mapping is `good` or `usable`. Poor or stale mappings block normal recording.
7. Start recording, then close the side panel if desired. A compact floating overlay remains on the page.
8. Scroll and inspect the page normally. Gaze collected during active scrolling is retained for diagnostics and exposure tracking but excluded from attention metrics.
9. Stop/export from the floating overlay or extension UI.

Mapping calibration collects at least 20 stable gaze samples at each target after a settling delay. A mapping is accepted only when its affine geometry is reasonable, median error is at most 75 px, p90 error is at most 130 px, and no target exceeds 200 px. Failed recalibration does not replace the last usable mapping.

The extension records three coordinate spaces for each valid gaze sample:

- `screen_x/screen_y`: absolute screen pixels from the Python model.
- `viewport_x/viewport_y`: coordinates inside the visible browser viewport, used for overlays/replay.
- `document_x/document_y`: full-page scroll coordinates, used for AOI matching and reporting.

Golden rule: render with viewport coordinates, analyze with document coordinates.

The report includes samples, viewport exposure, AOI snapshots, AOI hits, fixations, heatmap bins, vertical attention bands, AOI/section/CTA metrics, mapping quality, and privacy metadata. AOI visible time is based on intersection between each AOI document rectangle and recorded visible document rectangles over time.

Reports use schema version 2. Complete reports are stored locally in extension IndexedDB in 250-sample chunks, so the panel and floating controls export the same recoverable session. The panel supports full JSON, summary JSON, mapped-sample CSV, and fixation CSV. Session reports include separate model-valid, mapping-valid, in-viewport, scroll-excluded, AOI-matched, and analysis-eligible counts. Email addresses, phone numbers, URL fragments, and nonessential query parameters are redacted before persistence.

Known limitations: cross-origin iframes, canvas/WebGL-heavy UI, highly dynamic pages, multi-monitor layouts, browser/OS scaling edge cases, and poor lighting or calibration conditions.
