import sys
from pathlib import Path


PACKAGE_DIR = Path(__file__).resolve().parent
PROJECT_PARENT = PACKAGE_DIR.parent

if str(PROJECT_PARENT) not in sys.path:
    sys.path.insert(0, str(PROJECT_PARENT))

from run_calibration import main  # noqa: E402


if __name__ == "__main__":
    main()
