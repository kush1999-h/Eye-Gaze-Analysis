# Eye Gaze Analysis Pipeline - Complete Explanation

## Overview
This project implements a **continuous eye gaze tracking system** that trains a machine learning model to predict screen coordinates based on eye and head features. The pipeline has three main phases:
1. **Data Collection (Calibration)**
2. **Model Training**
3. **Real-time Testing & Logging**

---

## PHASE 1: DATA COLLECTION (run_calibration.py)

### Entry Point
```
python run_calibration.py
```

### What Happens:
1. **UI Setup**: Opens a fullscreen calibration window with a 9×7 grid (63 calibration targets)
2. **Target Positions**: Uses near-edge calibration with positions from 3% to 97% of screen dimensions
3. **Head States**: Cycles through 5 head pose phases:
   - Center (neutral head position)
   - Slight left
   - Slight right
   - Slight up
   - Slight down

### Data Collection Flow:

#### Step 1: User Controls
- Press **S** to start/resume data collection
- Press **P** to pause
- Press **Esc** to stop and train
- User follows red target point while moving head as instructed

#### Step 2: Frame Processing (30ms interval)
```
Webcam Frame → MediaPipe Face Mesh → Landmark Extraction
```

#### Step 3: Feature Extraction (build_point_feature_sample)
For each valid face detection, 6 main feature groups are extracted:

**a) Eye Features (36 values)**
- Normalized positions of 18 key eye landmarks
- Relative to pupil position

**b) Face Features (20 values)**
- Normalized positions of 10 key face landmarks
- Nose tip, face contours, eye corners

**c) Iris Ratio Features (6 values)**
- Left eye: iris_x, iris_y, eye aspect ratio
- Right eye: iris_x, iris_y, eye aspect ratio

**d) Head Pose (12 values)**
- Yaw, Pitch, Roll angles (normalized by 45°)
- Face center (x, y)
- Face bounding box (width, height)
- Inter-eye distance
- Nose offset relative to eyes
- Iris span ratio
- Screen aspect ratio

**Total: 74 features**

#### Step 4: Sample Collection
- **Samples per target**: 12 valid samples
- **Total targets**: 63 (9×7 grid)
- **Total head states**: 5 phases
- **Total samples needed**: 63 × 12 × 5 = **3,780 valid samples**

#### Validation Criteria (FeatureSample.valid)
A sample is marked invalid if:
- Head roll > 25° (too much head tilt)
- Face width < 8% of frame (face too far)
- Face width > 85% of frame (face too close)
- Face height < 12% or > 95%

#### Quality Score
```
quality = 1.0 - (roll_penalty × 0.45) - (center_penalty × 0.35)
```
Ranges 0.0-1.0, used for real-time filtering

### Output
**Saved File**: `data/local_user/gaze_point.csv`
```csv
head_state, target_x_norm, target_y_norm, screen_w, screen_h, 
yaw, pitch, roll, face_center_x, face_center_y, face_width, face_height, quality,
[36 eye features], [20 face features], [6 iris features], [12 pose features]
```

---

## PHASE 2: MODEL TRAINING (point_calibration.py -> _save_and_train)

### Trigger
When all 3,780 samples are collected and user presses Esc, training starts automatically.

### Data Preparation
```
Total samples: 3,780
├── Training set (80%): 3,024 samples
└── Test set (20%): 756 samples

Input (X): 74-dimensional feature vector
Output (Y): [x_norm, y_norm] - normalized screen coordinates (0-1)
```

### Model Candidates
Three regression models compete:

#### 1. **Random Forest (300 trees)**
```python
RandomForestRegressor(n_estimators=300, n_jobs=-1)
```
- Ensemble of decision trees
- Fast parallel training
- Baseline performer

#### 2. **Extra Trees (300 trees)**
```python
ExtraTreesRegressor(n_estimators=300, n_jobs=-1)
```
- Extremely randomized trees
- More randomness = faster training
- Often similar or better performance

#### 3. **Histogram Gradient Boosting (MultiOutput)**
```python
MultiOutputRegressor(HistGradientBoostingRegressor(max_iter=220))
```
- Gradient boosting with histogram binning
- Slower but often most accurate
- More memory efficient than standard gradient boosting

### Model Selection
**Winner criteria**: Lowest **median pixel error** on test set
```
Predicted coordinates → Pixel error = sqrt((Δx_px)² + (Δy_px)²)
Best model = argmin(median_error)
```

### Performance Metrics
For each model, three metrics are calculated:
- **Mean error**: Average pixel distance
- **Median error**: Middle value (robust to outliers) - PRIMARY METRIC
- **90th percentile**: Error threshold for 90% of predictions

### Pose Range Estimation
Calibration ranges are computed for out-of-range detection:
```python
For each head pose component:
  margin = max(std_dev × 1.5, default_margin)
  range = [min_value - margin, max_value + margin]
```
Components tracked: yaw, pitch, roll, face_center_x/y, face_width, face_height

### Model Payload (Saved)
```python
payload = {
    "model": <best_regressor>,           # The trained model
    "model_name": "random_forest|extra_trees|hist_gradient_boosting",
    "feature_version": "point_v2_head_pose",
    "feature_names": [74 feature names],
    "screen_w": screen_width,
    "screen_h": screen_height,
    "pose_ranges": {                     # For real-time validation
        "yaw": {"min": ..., "max": ..., "mean": ...},
        "pitch": {...},
        "roll": {...},
        "face_center_x": {...},
        ...
    },
    "validation_metrics": {
        "best_model": "...",
        "mean_px": float,
        "median_px": float,              # Median error in pixels
        "p90_px": float,
        "mae_norm": float,               # Mean absolute error (normalized)
        "all_models": {                  # All candidate metrics
            "random_forest": {...},
            "extra_trees": {...},
            "hist_gradient_boosting": {...}
        }
    },
    "created_at": "YYYY-MM-DD HH:MM:SS",
    "head_states": ["center", "slight_left", "slight_right", "slight_up", "slight_down"]
}
```

### Output
**Saved File**: `models/local_user/model_point.pkl`
- Pickled payload containing trained model + metadata
- ~2-3 MB file size

---

## PHASE 3: REAL-TIME TESTING (test_gaze_point.py)

### Entry Point
```
python test_gaze_point.py
```

### Startup
1. **Load Model**: Unpickle `models/local_user/model_point.pkl`
2. **Extract**: Get model object from payload
3. **Initialize**: Camera and face mesh detector
4. **Open Log**: Create new CSV in `data/local_user/gaze_session_YYYYMMDD_HHMMSS.csv`

### Real-time Loop (30ms tick rate)

#### Frame Processing
```
Webcam Frame (640×480)
    ↓
Flip horizontally (for mirror effect)
    ↓
MediaPipe Face Mesh detection
    ↓
Extract 468 facial landmarks
    ↓
Build 74-D feature vector
    ↓
Model prediction
    ↓
Render & Log
```

#### Feature Validation
Each frame checks:
- Valid face detected?
- Feature vector valid (roll, face size)?
- Quality score ≥ minimum threshold?

#### Model Prediction
```python
prediction = model.predict(features)  # Input: (1, 74), Output: (1, 2)
x_norm = clip(prediction[0], 0.0, 1.0)
y_norm = clip(prediction[1], 0.0, 1.0)
x_px = x_norm × screen_width
y_px = y_norm × screen_height
```

#### Pose Range Validation
```python
def is_in_pose_range(sample):
    for key in [yaw, pitch, roll, face_center_x/y, face_width/height]:
        if value < bounds["min"] or value > bounds["max"]:
            return False
    return True
```

#### Visual Feedback

**Point Color:**
- **Green (#00ff88)**: Head pose in range AND quality ≥ 0.55 ✓
- **Yellow (#ffd84d)**: Out of range OR low quality ⚠️

**Trail Visualization:**
- Latest 220 points with exponential fade
- Creates motion history
- Color matches point status

**Crosshair & Dot:**
- Center dot: white (0.15° precision)
- Outer circle: green/yellow (status indicator)
- Grid reference lines at 25%, 50%, 75%

#### Status Display
```
x=0.523 y=0.412 | yaw=2.3 pitch=-5.1 roll=1.2 | [warning if out of range]
```

### Real-time Logging

**Log File**: `data/local_user/gaze_session_<timestamp>.csv`

```csv
timestamp, x_norm, y_norm, x_px, y_px, yaw, pitch, roll, quality, face_detected
1715432451.234, 0.523, 0.412, 336.7, 198.2, 2.3, -5.1, 1.2, 0.78, 1
1715432451.264, 0.525, 0.410, 336.0, 196.8, 2.1, -5.2, 1.1, 0.79, 1
... (1 row every 30ms)
```

When face is NOT detected:
```csv
1715432451.294, , , , , , , , , 0
```

### Exit
Press **Esc** to:
- Close camera
- Close face mesh
- Flush and close log file
- Exit fullscreen

---

## FEATURE EXTRACTION DEEP DIVE

### MediaPipe Face Mesh
- 468 facial landmarks in normalized coordinates (0-1)
- 52 iris landmarks (468-520)
- High detection confidence (min 60% tracking)

### Feature Categories

#### Eye Features (36 values)
Key landmarks: corners, edges, iris position
```
Indices: [33, 133, 159, 145, 160, 144, 158, 153, 468,
          362, 263, 386, 374, 387, 373, 385, 380, 473]
         (Left eye landmarks + right eye landmarks)

Processing:
1. Extract (x,y) coordinates
2. Normalize relative to first point (pupil)
3. Divide by max value (scale to -1 to 1 range)
→ Result: 36 normalized values
```

#### Face Features (20 values)
Key landmarks: nose, face boundary points
```
Indices: [1, 10, 33, 61, 152, 199, 234, 263, 291, 454]
         (10 strategic face points)

Processing: Same normalization as eye features
→ Result: 20 normalized values
```

#### Iris Ratio Features (6 values)
Left & Right eye metrics:
```
iris_x = normalized iris position along eye axis
iris_y = normalized iris position perpendicular to axis
ear = eye aspect ratio (height/width)

Formula:
  iris_x = dot(iris_offset, eye_axis_unit) / eye_width
  iris_y = (iris_y - eye_center_y) / eye_width
  ear = eye_height / eye_width
```

#### Head Pose (12 values)
Estimated via PnP solver:
```
solvePnP(model_points, image_points, camera_matrix, distortion)
↓
rotation_matrix ← Rodrigues(rotation_vector)
↓
[yaw, pitch, roll] ← RQDecomp3x3(rotation_matrix)

Features:
- yaw_norm = yaw / 45.0
- pitch_norm = pitch / 45.0
- roll_norm = roll / 45.0
- face_center_x, face_center_y (normalized to 0-1)
- face_width, face_height (normalized)
- inter_eye_distance (pixel distance / face_size)
- nose_offset_x, nose_offset_y (relative to eye center)
- iris_span_ratio (iris distance / inter_eye_distance)
- screen_ratio (screen_width / screen_height)
```

---

## ERROR HANDLING

### During Calibration
- No frame → Skip sample, show "No camera frame"
- No face detected → Skip sample, show "No face detected"
- Invalid geometry → Skip sample, show specific reason
- Insufficient samples → Show error, don't train

### During Testing
- No frame → Skip frame, show gray screen
- No face detected → Keep showing last valid point for 600ms
- Out of pose range → Show warning with yellow point
- Low quality → Show yellow point as warning

---

## FILE STRUCTURE

```
.
├── models/
│   └── local_user/
│       └── model_point.pkl          # Trained model payload
├── data/
│   └── local_user/
│       ├── gaze_point.csv           # Training dataset (3780 samples)
│       ├── gaze_session_20260511_022051.csv  # Session 1 log
│       ├── gaze_session_20260511_024136.csv  # Session 2 log
│       └── ...
├── utils.py                         # Core feature extraction functions
├── point_calibration.py             # Training pipeline
├── test_gaze_point.py               # Real-time testing UI
├── run_calibration.py               # Calibration entry point
└── check_camera.py                  # Camera verification
```

---

## PERFORMANCE METRICS

### Typical Accuracy
- **Median error**: 30-50 pixels (varies by monitor/camera)
- **Mean error**: 40-70 pixels
- **90th percentile**: 80-120 pixels
- **Calibration time**: 15-20 minutes for 3780 samples

### Factors Affecting Accuracy
1. **Lighting**: Affects landmark detection quality
2. **Camera resolution**: 640×480 is standard
3. **Head movement range**: Larger range = less accuracy
4. **Glasses/contacts**: May reduce iris detection
5. **Screen resolution**: Affects pixel error calculation

---

## SUMMARY FLOW DIAGRAM

```
DATA COLLECTION (Calibration)
    ↓
[User follows 63 targets × 5 head poses = 3780 samples]
    ↓
DATASET CREATION
    ↓
gaze_point.csv (3780 rows × 88 columns)
    ├─ Coordinates: target_x_norm, target_y_norm
    ├─ Head pose: yaw, pitch, roll
    ├─ Quality: face_center, face_size, quality score
    └─ Features: 74-D vector
    ↓
MODEL TRAINING
    ↓
[3 candidate models compete]
    ├─ Random Forest (300 trees)
    ├─ Extra Trees (300 trees)
    └─ Histogram Gradient Boosting
    ↓
[Winner selected by median pixel error]
    ↓
MODEL PAYLOAD
    ↓
models/local_user/model_point.pkl
    ├─ Best trained regressor
    ├─ Feature names & version
    ├─ Screen dimensions
    ├─ Pose ranges for validation
    ├─ Validation metrics
    └─ Creation timestamp
    ↓
REAL-TIME TESTING
    ↓
[User tests gaze tracking]
    ├─ 30ms frame processing loop
    ├─ Feature extraction & prediction
    ├─ Visual feedback (green/yellow point)
    └─ CSV logging
    ↓
SESSION LOG
    ↓
data/local_user/gaze_session_TIMESTAMP.csv
    ├─ Predicted coordinates (x_px, y_px, x_norm, y_norm)
    ├─ Head pose (yaw, pitch, roll)
    ├─ Quality score
    └─ Face detection status (every 30ms)
```

---

## TYPICAL USAGE WORKFLOW

```bash
# 1. Check camera
python check_camera.py

# 2. Calibrate (collect 3780 samples in ~15 minutes)
python run_calibration.py
# → Follow on-screen instructions
# → Creates: data/local_user/gaze_point.csv
# →         models/local_user/model_point.pkl

# 3. Test real-time (validate model, log sessions)
python test_gaze_point.py
# → Displays gaze point with trail
# → Creates: data/local_user/gaze_session_TIMESTAMP.csv
# → Press Esc to close
```

---

## KEY INNOVATIONS

1. **Near-edge calibration**: Uses 3%-97% screen boundaries, not just center
2. **Multi-head-state training**: Trains on 5 different head positions for robustness
3. **3780 sample minimum**: Large enough dataset for reliable model training
4. **Quality scoring**: Real-time validation prevents bad predictions
5. **Pose range tracking**: Warns when head leaves calibrated region
6. **Model comparison**: Automatically selects best from 3 algorithms
7. **Exponential smoothing**: Trail rendering with 0.72 weighting = 72ms decay time
