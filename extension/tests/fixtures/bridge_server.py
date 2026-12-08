"""Start the real Coursepath bridge on a random port with synthetic state.

Used only by extension/tests/bridge.integration.test.js. Usage:

    python3 bridge_server.py REPO_ROOT STATE_DIR

Prints the port on the first line of stdout, then serves until killed. PDF
splicing is replaced with a tiny synthetic PDF so no PDF tools are needed.
"""

import os
import sys
from pathlib import Path

repo_root = Path(sys.argv[1]).resolve()
state_dir = Path(sys.argv[2]).resolve()
os.environ["COURSEPATH_STATE_DIR"] = str(state_dir)
os.environ["COURSEPATH_MATERIALS_DIR"] = str(state_dir / "materials")
os.environ["COURSEPATH_HANDOFF_DIR"] = str(state_dir / "handoffs")
os.environ.pop("COURSEPATH_BRIDGE_AUTH_PATH", None)
sys.path.insert(0, str(repo_root))

import tracker  # noqa: E402


def fake_splice(course, selected, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(b"%PDF-1.4\n% synthetic extension test excerpt\n")
    start = min(int(section["start_page"]) for section in selected)
    end = max(int(section["end_page"]) for section in selected)
    return destination, start, end


tracker.splice_study_pdf = fake_splice

state = tracker.empty_state()
state["courses"] = [{
    "id": "cs-test",
    "code": "CS TEST",
    "name": "Synthetic Course",
    "page_count": 20,
    "source_path": "courses/cs-test/source.pdf",
    "sections": [
        {"id": "cs-test-1", "title": "Lecture 1 Invariants", "start_page": 1, "end_page": 10, "status": "mastered"},
        {"id": "cs-test-2", "title": "Lecture 2 Induction", "start_page": 11, "end_page": 20, "status": "unstarted"},
    ],
}]
tracker.write_state(state)

server = tracker.ThreadingHTTPServer(("127.0.0.1", 0), tracker.CoursepathHandler)
print(server.server_address[1], flush=True)
try:
    server.serve_forever()
except KeyboardInterrupt:
    pass
finally:
    server.server_close()
