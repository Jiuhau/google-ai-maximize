"""Run only the synthetic research fixture across the worker process boundary."""
import asyncio
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from notebook_research_test import Research
    import notebook_worker as worker

    home = os.environ["GAM_HOME"]
    worker.output = sys.stdout.buffer
    fixture = Research()
    try:
        fixture.setUp()
        with patch.dict(os.environ, GAM_HOME=home):
            request = json.loads(sys.stdin.buffer.readline())
            worker.emit(asyncio.run(worker.run(request)))
    finally:
        fixture.doCleanups()
