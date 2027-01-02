"""One private stdin/stdout channel per guest, no open network port."""
import json
import subprocess
import sys

for line in sys.stdin:
    try:
        p = subprocess.run(json.loads(line), stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
        text = p.stdout.decode(errors="replace")
        print(json.dumps(text if not p.returncode or text.startswith("{") else None), flush=True)
    except (ValueError, OSError, subprocess.TimeoutExpired):
        print("null", flush=True)
