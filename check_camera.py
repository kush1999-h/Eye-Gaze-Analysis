import sys
from pathlib import Path


PACKAGE_DIR = Path(__file__).resolve().parent
PROJECT_PARENT = PACKAGE_DIR.parent

if str(PROJECT_PARENT) not in sys.path:
    sys.path.insert(0, str(PROJECT_PARENT))

from eye_gaze_analysis.utils import capture_frame, init_camera  # noqa: E402


def main():
    cap = init_camera()
    try:
        frame = capture_frame(cap)
        if frame is None:
            raise RuntimeError("Camera opened, but no frame could be captured.")
        height, width = frame.shape[:2]
        print(f"Camera OK: captured {width}x{height} frame.")
    finally:
        cap.release()


if __name__ == "__main__":
    main()
