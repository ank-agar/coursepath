"""Separate Coursepath process for tests/test_state_races.py (not a test module).

    python race_child.py REPO_ROOT cli TRACKER_ARGS...   run the real tracker.py CLI
    python race_child.py REPO_ROOT hold PLAN_JSON        hold the state lock; on "go",
                                                         apply the plan and record a session
    python race_child.py REPO_ROOT many INDEX COUNT      record COUNT sessions in a row

It uses the COURSEPATH_* folders from its environment and reports progress on
stdout, one marker per line, so the parent test can order steps exactly:

    WAITING  about to request the cross-process state lock
    LOCKED   holding it (hold mode)
    READ     reading state.json
    DONE     finished
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(sys.argv[1]).resolve()))

import tracker  # noqa: E402


def say(marker: str) -> None:
    print(marker, flush=True)


class AnnouncingFcntl:
    """fcntl, but announces each request for the exclusive state lock."""

    def __init__(self, real):
        self._real = real

    def __getattr__(self, name):
        return getattr(self._real, name)

    def flock(self, descriptor, operation):
        if operation == self._real.LOCK_EX:
            say("WAITING")
        return self._real.flock(descriptor, operation)


real_read_state = tracker.read_state


def announcing_read_state():
    say("READ")
    return real_read_state()


tracker.fcntl = AnnouncingFcntl(tracker.fcntl)
tracker.read_state = announcing_read_state

mode = sys.argv[2]
if mode == "cli":
    sys.argv = ["tracker.py", *sys.argv[3:]]
    tracker.main()
elif mode == "hold":
    plan = json.loads(Path(sys.argv[3]).read_text(encoding="utf-8"))
    with tracker.state_file_lock():
        say("LOCKED")
        if sys.stdin.readline().strip() != "go":
            sys.exit("expected go")
        # Writes made while this process holds the lock, as the CLI makes them.
        tracker.apply_paper_plan("paper-1", plan)
        tracker.record_session("cs-test", ["cs-test-2"], [], "Child process session")
elif mode == "many":
    index, count = sys.argv[3], int(sys.argv[4])
    for number in range(count):
        tracker.record_session("cs-test", ["cs-test-2"], [], f"Child {index} session {number}")
else:
    sys.exit(f"unknown mode: {mode}")
say("DONE")
