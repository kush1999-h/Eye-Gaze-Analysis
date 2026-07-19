# Eye Gaze Analysis - Quick Reference Guide

## Three-Phase Pipeline Summary

| Phase             | Script                 | Input                           | Output                               | Key Action                                |
| ----------------- | ---------------------- | ------------------------------- | ------------------------------------ | ----------------------------------------- |
| **1. Collection** | `run_calibration.py`   | Webcam + User following targets | `data/local_user/gaze_point.csv`     | Collect 3780 labeled gaze samples         |
| **2. Training**   | `point_calibration.py` | CSV dataset                     | `models/local_user/model_point.pkl`  | Train 3 models, pick best by median error |
| **3. Testing**    | `test_gaze_point.py`   | Loaded model + webcam           | `data/local_user/gaze_session_*.csv` | Real-time prediction + logging            |

---

## Data Structures

### 1. Feature Vector (74 dimensions)

```
[36 eye features] + [20 face features] + [6 iris ratios] + [12 head pose features]

Eye Features (36D):
  - 18 eye landmarks (x,y pairs)
  - Normalized relative to iris position
  - Scaled by maximum value

Face Features (20D):
  - 10 face landmarks (x,y pairs)
  - Same normalization as eyes
  - Points: nose, corners, contours

Iris Ratios (6D):
  - Left eye: iris_x, iris_y, eye_aspect_ratio (3 values)
  - Right eye: iris_x, iris_y, eye_aspect_ratio (3 values)

Head Pose (12D):
  - [yaw/45, pitch/45, roll/45]              (3D - normalized rotations)
  - [face_center_x, face_center_y]           (2D - normalized position)
  - [face_width, face_height]                (2D - normalized size)
  - [inter_eye_distance]                     (1D - normalized)
  - [nose_offset_x, nose_offset_y]           (2D - relative to eyes)
  - [iris_span_ratio]                        (1D - iris distance / inter-eye-distance)
  - [screen_width / screen_height]           (1D - aspect ratio)
```

### 2. Training Dataset (gaze_point.csv)

```
COLUMNS (88 total):
  - head_state: "center" | "slight_left" | "slight_right" | "slight_up" | "slight_down"
  - target_x_norm: 0.0 to 1.0 (true gaze location)
  - target_y_norm: 0.0 to 1.0
  - screen_w: width in pixels (e.g., 1920)
  - screen_h: height in pixels (e.g., 1080)
  - yaw: rotation angle in degrees
  - pitch: rotation angle in degrees
  - roll: rotation angle in degrees
  - face_center_x: 0.0-1.0
  - face_center_y: 0.0-1.0
  - face_width: 0.0-1.0
  - face_height: 0.0-1.0
  - quality: 0.0-1.0 (confidence score)
  - [74 feature values]

ROWS: 3780 samples
  - 63 targets (9 cols × 7 rows)
  - 5 head states
  - 12 samples per target
  - = 63 × 5 × 12 = 3780
```

### 3. Model Payload (model_point.pkl)

```python
{
    "model": <scikit-learn regressor>,
    "model_name": "random_forest" | "extra_trees" | "hist_gradient_boosting",
    "feature_version": "point_v2_head_pose",
    "feature_names": ["eye_0_x", "eye_0_y", ..., "screen_ratio"],
    "screen_w": 1920,
    "screen_h": 1080,
    "pose_ranges": {
        "yaw": {"min": -25.3, "max": 15.7, "mean": -5.1},
        "pitch": {"min": -20.4, "max": 22.1, "mean": 1.3},
        "roll": {"min": -12.0, "max": 14.5, "mean": 0.2},
        "face_center_x": {"min": 0.35, "max": 0.65, "mean": 0.50},
        "face_center_y": {"min": 0.25, "max": 0.75, "mean": 0.50},
        "face_width": {"min": 0.15, "max": 0.55, "mean": 0.35},
        "face_height": {"min": 0.20, "max": 0.70, "mean": 0.45}
    },
    "validation_metrics": {
        "best_model": "extra_trees",
        "mean_px": 45.2,          # pixels
        "median_px": 38.7,        # pixels (primary metric)
        "p90_px": 92.3,           # pixels
        "mae_norm": 0.025,        # normalized coords
        "all_models": {
            "random_forest": {...},
            "extra_trees": {...},
            "hist_gradient_boosting": {...}
        }
    },
    "created_at": "2026-05-11 02:20:51",
    "head_states": ["center", "slight_left", "slight_right", "slight_up", "slight_down"]
}
```

### 4. Session Log (gaze_session_TIMESTAMP.csv)

```
COLUMNS:
  - timestamp: Unix timestamp (float)
  - x_norm: predicted x (0.0-1.0)
  - y_norm: predicted y (0.0-1.0)
  - x_px: x in pixels
  - y_px: y in pixels
  - yaw: head rotation
  - pitch: head rotation
  - roll: head rotation
  - quality: quality score (0.0-1.0)
  - face_detected: 1 if detected, 0 if not

ROWS: ~1 per 30ms
  - 10 minute session ≈ 20,000 rows
```

---

## Feature Extraction Landmarks

### MediaPipe 468 Face Landmarks

- **Indices 0-467**: Main face landmarks (eyes, nose, mouth, cheeks, etc.)
- **Indices 468-473**: Iris landmarks (4 corners + 2 for distance measurement)

### Key Landmark Indices Used

```
Eye Points:
  Left:  [33, 133, 159, 145, 160, 144, 158, 153, 468]
  Right: [362, 263, 386, 374, 387, 373, 385, 380, 473]

Face Points:
  [1, 10, 33, 61, 152, 199, 234, 263, 291, 454]

Head Pose (PnP Solver):
  [1, 152, 33, 263, 61, 291]
  (tip, chin, left cheek, right cheek, left mouth, right mouth)
```

---

## Model Training Details

### Train/Test Split

```
Total: 3780 samples
├─ Training: 3024 (80%)
└─ Testing: 756 (20%)

Random seed: 42 (reproducible)
```

### Three Candidate Models

#### 1. Random Forest (Baseline)

```python
RandomForestRegressor(
    n_estimators=300,      # 300 decision trees
    random_state=42,       # Reproducible
    n_jobs=-1              # Parallel (all cores)
)
```

- **Pros**: Fast, stable, good baseline
- **Cons**: May underfit on complex patterns

#### 2. Extra Trees (Faster RF variant)

```python
ExtraTreesRegressor(
    n_estimators=300,
    random_state=42,
    n_jobs=-1
)
```

- **Pros**: Faster, more random = better generalization sometimes
- **Cons**: Still may miss fine patterns

#### 3. Histogram Gradient Boosting (Most accurate)

```python
MultiOutputRegressor(
    HistGradientBoostingRegressor(
        max_iter=220,       # 220 boosting iterations
        random_state=42
    )
)
```

- **Pros**: Usually most accurate, histogram binning is memory efficient
- **Cons**: Slower training, more prone to overfitting if tuned poorly

### Model Selection Criteria

```
For each model:
  1. Train on 3024 samples
  2. Predict on 756 test samples
  3. Calculate pixel distances:
     error_px = sqrt((x_pred_px - x_true_px)² + (y_pred_px - y_true_px)²)
  4. Compute metrics:
     - mean_px = average error
     - median_px = middle value (PRIMARY)
     - p90_px = 90th percentile

Winner = model with minimum(median_px)
```

---

## Real-Time Processing

### Frame Processing Pipeline (30ms/frame)

```
1. Capture (30ms)
2. Flip horizontally
3. Face detection (1-5ms)
4. Landmark extraction (2-5ms)
5. Feature computation (1-3ms)
6. Model prediction (<1ms)
7. Rendering (5-10ms)
8. Logging (<1ms)
─────────────────
Total: ~30-35ms per frame
Target: 30ms/frame = 33 FPS
```

### Gaze Point Smoothing

```
Exponential Moving Average:
  new_point = old_point × 0.72 + prediction × 0.28

Time constant: 72ms decay
Effect: 220-point trail = ~7-8 seconds of history
```

### Visual Feedback Colors

```
GREEN (#00ff88):     ✓ Head in range + Quality ≥ 0.55
YELLOW (#ffd84d):    ⚠️ Head out of range OR Quality < 0.55
GRAY (no point):     ✗ No face detected
```

### Quality Calculation

```
quality = 1.0 - (roll_penalty × 0.45) - (center_penalty × 0.35)

Where:
  roll_penalty = min(abs(roll) / 25.0, 1.0)
  center_penalty = min(abs(center_x - 0.5) + abs(center_y - 0.5), 1.0)

Range: 0.0 (worst) to 1.0 (best)
Threshold for green: ≥ 0.55
```

---

## File I/O

### Reading Model

```python
import pickle
from utils import load_model

payload = load_model("models/local_user/model_point.pkl")
model = payload["model"]
feature_names = payload["feature_names"]
```

### Reading Dataset

```python
import pandas as pd

df = pd.read_csv("data/local_user/gaze_point.csv")
# 3780 rows × 88 columns
X = df.iloc[:, 13:].values  # 74 features (columns 13-86)
y = df[["target_x_norm", "target_y_norm"]].values
```

### Reading Session Log

```python
df = pd.read_csv("data/local_user/gaze_session_TIMESTAMP.csv")
# ~20,000 rows for 10-minute session
# Columns: timestamp, x_norm, y_norm, x_px, y_px, yaw, pitch, roll, quality, face_detected
```

---

## Performance Benchmarks

### Typical Accuracy (1920×1080 monitor)

- **Median error**: 35-45 pixels
- **Mean error**: 45-60 pixels
- **90th percentile**: 85-115 pixels
- **Best case**: 25-30 pixels (good lighting, centered face)
- **Worst case**: 100-150 pixels (poor lighting, off-center)

### Calibration Time

```
Collection: 15-20 minutes (user dependent)
  - 3780 samples at 33 FPS
  - ~2 minutes per head state

Training: 1-2 minutes
  - Random Forest: 30-45 seconds
  - Extra Trees: 20-30 seconds
  - Gradient Boosting: 30-60 seconds
```

### Runtime Performance

```
Per frame (30ms budget):
  - Face detection: 1-5ms (MediaPipe)
  - Feature extraction: 3-5ms
  - Prediction: <1ms (sklearn)
  - Rendering: 5-10ms
  - Logging: <1ms
  ─────────────────
  Total: 15-25ms (comfortable headroom)
```

---

## Common Issues & Solutions

| Issue                             | Cause                            | Solution                                           |
| --------------------------------- | -------------------------------- | -------------------------------------------------- |
| Wrong camera opens                | Camera index mismatch            | Set `EYE_GAZE_CAMERA_INDEX=0` environment variable |
| "Face too far" during calibration | Distance increased               | Move closer to camera                              |
| "Head roll too high"              | Head tilted                      | Keep head straight                                 |
| Yellow point during testing       | Low quality or out of pose range | Move head back within calibrated range             |
| High prediction error (>100px)    | Poor calibration data quality    | Recalibrate with better lighting                   |
| Model file not found              | Calibration not completed        | Run `python run_calibration.py` first              |
| No face detected                  | Bad lighting or camera obscured  | Improve lighting, check camera lens                |

---

## Environment Variables

```bash
# Set camera index (default: 1)
EYE_GAZE_CAMERA_INDEX=0

# Example usage:
$env:EYE_GAZE_CAMERA_INDEX="0"  # PowerShell
export EYE_GAZE_CAMERA_INDEX=0   # Bash
```

---

## Dependencies

```
opencv-python           # Camera capture
mediapipe==0.10.14     # Face landmark detection
numpy                   # Numerical operations
pandas                  # Data handling
scikit-learn            # Model training
tensorflow==2.15.1      # Optional (not used in current version)
pygame                  # Not currently used
pillow                  # Image processing
pyautogui==0.9.53      # Not currently used
```

---

## Key Constants

```python
# Calibration grid
COLS = 9
ROWS = 7
PADDING = 0.03          # 3% margin from edges (near-edge calibration)
SAMPLES_PER_TARGET = 12
STABILIZE_DELAY_MS = 380
SAMPLE_INTERVAL_MS = 30

# Camera
FRAME_WIDTH = 640
FRAME_HEIGHT = 480
BUFFER_SIZE = 1         # Single buffer (no lag)

# Face validation
MAX_ROLL = 25           # degrees
MIN_FACE_WIDTH = 0.08   # normalized
MAX_FACE_WIDTH = 0.85
MIN_FACE_HEIGHT = 0.12
MAX_FACE_HEIGHT = 0.95

# Testing
QUALITY_THRESHOLD = 0.55
TRAIL_LENGTH = 220
SMOOTH_WEIGHT = 0.28    # (1-0.28 = 0.72 for old point)
TICK_RATE_MS = 30
FACE_TIMEOUT_MS = 600   # Keep showing last point for 600ms
```
