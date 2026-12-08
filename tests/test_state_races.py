"""Race tests for Coursepath's state transactions.

Every state writer (course and paper import, paper-plan application,
record-session, mobile checkpoints, manual bridge links, and launch results)
must hold the in-process lock and the cross-process state.json.lock from its
re-read through its atomic write. These tests force the dangerous
interleavings deterministically instead of hoping a race happens:

- Same process: one writer is paused after reading and changing state but
  before writing it, a second writer is observed blocking on the state lock,
  and only then is the first released. Both changes must survive.
- Slow import phases: imports copy and extract PDFs outside the lock. Other
  writers commit while an import is paused there; the import must merge its
  result into fresh state, not save the copy it started from.
- Separate processes: a child process is observed requesting the file lock
  while this process holds it (and the reverse, with the real tracker.py CLI),
  so neither can read before the other's write and save after it.
"""

import fcntl
import json
import os
import queue
import subprocess
import sys
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import tracker  # noqa: E402
from test_bridge import CHATGPT_ID, CLAUDE_ID, BridgeTestBase  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
CHILD = Path(__file__).resolve().parent / "race_child.py"
TIMEOUT = 20
AUTO_URL = f"https://chatgpt.com/c/{CHATGPT_ID}"
MANUAL_URL = f"https://claude.ai/chat/{CLAUDE_ID}"
PLAN = {
    "paper_summary": "Relies on induction.",
    "recommendations": [{
        "course_id": "cs-test",
        "section_id": "cs-test-3",
        "start_page": 11,
        "end_page": 15,
        "priority": "required",
        "reason": "The main proof is by induction.",
        "concepts": ["induction"],
        "confidence": 0.9,
        "study_order": 1,
        "depends_on": [],
    }],
    "uncovered_prerequisites": [],
}
CHECKPOINT = json.dumps({
    "course_id": "cs-test",
    "covered_section_ids": ["cs-test-3"],
    "mastered_section_ids": [],
    "mastery_evidence": {},
    "summary": "Worked through induction on the phone.",
})


class ObservedLock:
    """A reentrant lock that records when some thread has to wait for it."""

    def __init__(self):
        self._lock = threading.RLock()
        self.contended = threading.Event()

    def acquire(self, blocking=True, timeout=-1):
        if self._lock.acquire(blocking=False):
            return True
        if not blocking:
            return False
        self.contended.set()
        return self._lock.acquire(True, timeout)

    def release(self):
        self._lock.release()

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, *exc_info):
        self.release()
        return False


class AnnouncingFcntl:
    """fcntl, but sets an event whenever this process requests the exclusive state lock."""

    def __init__(self, requested):
        self.requested = requested

    def __getattr__(self, name):
        return getattr(fcntl, name)

    def flock(self, descriptor, operation):
        if operation == fcntl.LOCK_EX:
            self.requested.set()
        return fcntl.flock(descriptor, operation)


class LineReader:
    """Collect a child's stdout lines on a background thread."""

    def __init__(self, stream):
        self.lines = queue.Queue()
        self.seen = []
        self.thread = threading.Thread(target=self._pump, args=(stream,), daemon=True)
        self.thread.start()

    def _pump(self, stream):
        for line in stream:
            self.lines.put(line.rstrip("\n"))
        self.lines.put(None)

    def wait_for(self, marker, timeout=TIMEOUT):
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            try:
                line = self.lines.get(timeout=remaining)
            except queue.Empty:
                return False
            if line is None:
                return False
            self.seen.append(line)
            if line == marker:
                return True

    def drain(self):
        drained = []
        while True:
            try:
                line = self.lines.get_nowait()
            except queue.Empty:
                return drained
            if line is not None:
                drained.append(line)
                self.seen.append(line)


class RaceTestBase(BridgeTestBase):
    """Shared scenario: one paper to analyze and one claimed launch to report."""

    def setUp(self):
        super().setUp()
        state = tracker.read_state()
        state["papers"] = [{
            "id": "paper-1",
            "title": "Synthetic Paper",
            "source_path": "papers/paper-1/source.pdf",
            "page_count": 3,
            "status": "awaiting_analysis",
            "paper_summary": "",
            "recommendations": [],
            "uncovered_prerequisites": [],
        }]
        tracker.write_state(state)
        self.launch_id = tracker.create_bridge_launch(
            {"provider": "chatgpt", "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]}},
            "extension",
        )["id"]
        self.claim = tracker.claim_bridge_launch(self.launch_id)["claim_token"]
        self.source_pdf = self.root / "upload.pdf"
        self.source_pdf.write_bytes(b"%PDF-1.4\n% synthetic upload\n")
        self.extract_gate = None  # (thread, entered, release) pauses that thread's PDF extraction.
        self.pdf_tools = [
            mock.patch.object(tracker, "pdf_page_count", return_value=4),
            mock.patch.object(tracker, "extract_pdf_pages", side_effect=self.fake_extract),
        ]
        for patcher in self.pdf_tools:
            patcher.start()

    def tearDown(self):
        for patcher in reversed(self.pdf_tools):
            patcher.stop()
        super().tearDown()

    def fake_extract(self, pdf_path, pages_dir, page_count):
        pages_dir.mkdir(parents=True, exist_ok=True)
        for index in range(page_count):
            (pages_dir / f"{index + 1:04d}.txt").write_text(f"Synthetic page {index + 1}", encoding="utf-8")
        gate = self.extract_gate
        if gate and threading.current_thread() is gate[0]:
            gate[1].set()
            if not gate[2].wait(TIMEOUT):
                raise RuntimeError("the slow import phase was never released")
        return {"text_pages": page_count, "page_count": page_count, "quality": "good"}

    # The writers, each leaving evidence that committed() can find.

    def import_course(self):
        tracker.import_course(self.source_pdf, "NEW 101", "New Course")

    def import_paper(self):
        tracker.import_paper(self.source_pdf.read_bytes(), "new.pdf", "New Paper")

    def apply_paper_plan(self):
        tracker.apply_paper_plan("paper-1", PLAN)

    def record_session(self):
        tracker.record_session("cs-test", ["cs-test-2"], [], "Race session")

    def apply_checkpoint(self):
        tracker.apply_mobile_checkpoint("thread-1", CHECKPOINT)

    def link_manually(self):
        tracker.add_bridge_conversation(
            {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-2"]}, MANUAL_URL
        )

    def report_launch(self):
        tracker.report_bridge_launch_result(self.launch_id, self.claim, {"ok": True, "url": AUTO_URL})

    WRITERS = (
        "import_course", "import_paper", "apply_paper_plan", "record_session",
        "apply_checkpoint", "link_manually", "report_launch",
    )

    def committed(self):
        state = tracker.read_state()
        summaries = [str(session.get("summary")) for session in state["sessions"]]
        links = {(item["url"], item["source"]) for item in state["bridge_conversations"]}
        course = next(item for item in state["courses"] if item["id"] == "cs-test")
        statuses = {section["id"]: section["status"] for section in course["sections"]}
        paper = next(item for item in state["papers"] if item["id"] == "paper-1")
        return {
            "import_course": any(item["id"] == "new-101" for item in state["courses"]),
            "import_paper": any(item["title"] == "New Paper" for item in state["papers"]),
            "apply_paper_plan": paper["status"] == "ready" and len(paper["recommendations"]) == 1,
            "record_session": "Race session" in summaries,
            "apply_checkpoint": statuses["cs-test-3"] == "covered"
            and any(summary.startswith("Mobile continuation:") for summary in summaries),
            "link_manually": (MANUAL_URL, "manual") in links,
            "report_launch": (AUTO_URL, "auto") in links and statuses["cs-test-4"] == "studying",
            "child_session": "Child process session" in summaries,
            "cli_session": "CLI session" in summaries,
        }

    def assert_committed(self, *names):
        committed = self.committed()
        self.assertEqual([name for name in names if not committed[name]], [], "writes were lost")


class SameProcessSerializationTests(RaceTestBase):
    def run_while_first_holds_unsaved_changes(self, first, second):
        """Start ``second`` while ``first`` holds state it changed but has not saved."""
        observed = ObservedLock()
        paused, release = threading.Event(), threading.Event()
        real_write_state = tracker.write_state
        threads = {}
        errors = []

        def pausing_write_state(state):
            if threading.current_thread() is threads.get("first") and not paused.is_set():
                paused.set()
                if not release.wait(TIMEOUT):
                    raise RuntimeError("the first writer was never released")
            return real_write_state(state)

        def run(name, writer):
            try:
                writer()
            except BaseException as error:  # A thread cannot fail the test itself.
                errors.append(f"{name}: {error!r}")

        with mock.patch.object(tracker, "LOCK", observed), \
                mock.patch.object(tracker, "write_state", pausing_write_state):
            threads["first"] = threading.Thread(target=run, args=("first", first))
            threads["first"].start()
            try:
                self.assertTrue(paused.wait(TIMEOUT), "the first writer never reached its write")
                threads["second"] = threading.Thread(target=run, args=("second", second))
                threads["second"].start()
                # Deterministic interleaving: the second writer is now waiting
                # to begin while the first still holds unsaved changes.
                self.assertTrue(observed.contended.wait(TIMEOUT), "the second writer was not held back")
                self.assertTrue(threads["second"].is_alive())
            finally:
                release.set()
                for thread in threads.values():
                    thread.join(TIMEOUT)
        self.assertFalse(any(thread.is_alive() for thread in threads.values()))
        self.assertEqual(errors, [])


# Each ordered pair gets its own test (and fresh state): (first holds, second waits).
# Every bridge write (manual link, launch result with its studying change) is
# paired both ways with every import, session, checkpoint, and paper write.
BRIDGE_WRITERS = ("link_manually", "report_launch")
OTHER_WRITERS = ("import_course", "import_paper", "apply_paper_plan", "record_session", "apply_checkpoint")
WRITER_PAIRS = [
    pair
    for bridge in BRIDGE_WRITERS
    for other in OTHER_WRITERS
    for pair in ((bridge, other), (other, bridge))
] + [
    ("link_manually", "report_launch"),
    ("report_launch", "link_manually"),
    ("import_course", "apply_checkpoint"),
    ("apply_paper_plan", "import_course"),
    ("record_session", "import_paper"),
]


def _pair_test(first, second):
    def test(self):
        self.run_while_first_holds_unsaved_changes(getattr(self, first), getattr(self, second))
        self.assert_committed(first, second)

    test.__doc__ = f"{second} waits for {first}'s transaction, and both changes survive."
    return test


for _first, _second in WRITER_PAIRS:
    setattr(SameProcessSerializationTests, f"test_{_second}_waits_for_{_first}", _pair_test(_first, _second))


class SlowImportPhaseTests(RaceTestBase):
    def run_during_slow_import(self, importer, writers):
        entered, release = threading.Event(), threading.Event()
        errors = []

        def run():
            try:
                importer()
            except BaseException as error:
                errors.append(repr(error))

        worker = threading.Thread(target=run)
        self.extract_gate = (worker, entered, release)
        worker.start()
        try:
            self.assertTrue(entered.wait(TIMEOUT), "the import never reached its PDF work")
            # The import has read state and is busy outside the lock: every
            # other kind of writer commits now.
            for writer in writers:
                writer()
        finally:
            release.set()
            worker.join(TIMEOUT)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])

    def test_course_import_merges_instead_of_overwriting(self):
        others = [name for name in self.WRITERS if name != "import_course"]
        self.run_during_slow_import(self.import_course, [getattr(self, name) for name in others])
        self.assert_committed(*self.WRITERS)

    def test_paper_import_merges_instead_of_overwriting(self):
        others = [name for name in self.WRITERS if name != "import_paper"]
        self.run_during_slow_import(self.import_paper, [getattr(self, name) for name in others])
        self.assert_committed(*self.WRITERS)


class SeparateProcessTests(RaceTestBase):
    def child_environment(self):
        environment = dict(os.environ)
        environment.update({
            "COURSEPATH_STATE_DIR": str(tracker.STATE_DIR),
            "COURSEPATH_MATERIALS_DIR": str(tracker.MATERIALS_DIR),
            "COURSEPATH_HANDOFF_DIR": str(tracker.HANDOFF_DIR),
            "PYTHONDONTWRITEBYTECODE": "1",
        })
        environment.pop("COURSEPATH_PROJECT_ROOT", None)
        return environment

    def spawn(self, *args):
        process = subprocess.Popen(
            [sys.executable, str(CHILD), str(ROOT), *args],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=self.child_environment(),
        )
        reader = LineReader(process.stdout)
        self.addCleanup(self.reap, process, reader)
        return process, reader

    def reap(self, process, reader):
        if process.poll() is None:
            process.kill()
        process.wait(TIMEOUT)
        reader.thread.join(TIMEOUT)
        for stream in (process.stdin, process.stdout, process.stderr):
            if stream:
                stream.close()

    def finish(self, process, reader):
        """Wait for a child and fail with its stderr if it did not succeed."""
        code = process.wait(TIMEOUT)
        reader.thread.join(TIMEOUT)
        reader.drain()
        self.assertEqual(code, 0, process.stderr.read())

    def run_cli(self, *args):
        completed = subprocess.run(
            [sys.executable, str(ROOT / "tracker.py"), *args],
            capture_output=True, text=True, timeout=TIMEOUT, env=self.child_environment(),
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return completed.stdout

    def test_cli_process_waits_for_this_process_and_keeps_its_changes(self):
        plan_path = self.root / "plan.json"
        plan_path.write_text(json.dumps(PLAN), encoding="utf-8")
        with tracker.state_file_lock():
            child, reader = self.spawn("cli", "apply-paper-plan", "--paper", "paper-1", "--json", str(plan_path))
            self.assertTrue(reader.wait_for("WAITING"), f"child output: {reader.seen}")
            # The tracker.py process has requested the lock before reading anything.
            self.assertNotIn("READ", reader.seen)
            # This process, still holding the lock, commits every other kind of write.
            self.report_launch()
            self.link_manually()
            self.record_session()
            self.apply_checkpoint()
            self.assertNotIn("READ", reader.drain())
            self.assertIsNone(child.poll())
        self.finish(child, reader)
        self.assertLess(reader.seen.index("WAITING"), reader.seen.index("READ"))
        self.assert_committed("apply_paper_plan", "report_launch", "link_manually", "record_session", "apply_checkpoint")

    def test_this_process_waits_for_a_child_holding_the_lock(self):
        plan_path = self.root / "plan.json"
        plan_path.write_text(json.dumps(PLAN), encoding="utf-8")
        child, reader = self.spawn("hold", str(plan_path))
        self.assertTrue(reader.wait_for("LOCKED"), f"child output: {reader.seen}")
        requested = threading.Event()
        errors = []

        def report():
            try:
                self.report_launch()  # The bridge write the review saw erased.
            except BaseException as error:
                errors.append(repr(error))

        with mock.patch.object(tracker, "fcntl", AnnouncingFcntl(requested)):
            worker = threading.Thread(target=report)
            worker.start()
            try:
                # This process has requested the lock the child holds, and so
                # cannot have read state yet; only now does the child write.
                self.assertTrue(requested.wait(TIMEOUT), "this process never requested the file lock")
                self.assertTrue(worker.is_alive())
                child.stdin.write("go\n")
                child.stdin.flush()
            finally:
                worker.join(TIMEOUT)
        self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        self.finish(child, reader)
        self.assert_committed("report_launch", "apply_paper_plan", "child_session")

    def test_import_merges_writes_from_other_tracker_processes(self):
        entered, release = threading.Event(), threading.Event()
        errors = []

        def run():
            try:
                self.import_course()
            except BaseException as error:
                errors.append(repr(error))

        worker = threading.Thread(target=run)
        self.extract_gate = (worker, entered, release)
        worker.start()
        plan_path = self.root / "plan.json"
        plan_path.write_text(json.dumps(PLAN), encoding="utf-8")
        try:
            self.assertTrue(entered.wait(TIMEOUT))
            # While the app's import works on its PDF, separate tracker.py
            # processes record a session, apply a plan, and set a status.
            self.run_cli("record-session", "--course", "cs-test", "--sections", "cs-test-2", "--summary", "CLI session")
            self.run_cli("apply-paper-plan", "--paper", "paper-1", "--json", str(plan_path))
            self.run_cli("set-section", "cs-test", "cs-test-1", "covered")
        finally:
            release.set()
            worker.join(TIMEOUT)
        self.assertEqual(errors, [])
        self.assert_committed("import_course", "apply_paper_plan", "cli_session")
        self.assertEqual(self.statuses()["cs-test-1"], "covered")

    def test_starting_processes_never_replace_a_new_state_file(self):
        fresh = self.root / "fresh"
        tracker.STATE_DIR = fresh
        tracker.STATE_PATH = fresh / "state.json"
        tracker.HANDOFF_DIR = fresh / "handoffs"
        state = tracker.empty_state()
        state["courses"] = [{"id": "kept", "code": "KEPT", "name": "Kept course", "page_count": 1,
                             "source_path": "courses/kept/source.pdf",
                             "sections": [{"id": "kept-1", "title": "One", "start_page": 1, "end_page": 1,
                                           "status": "covered"}]}]
        with tracker.state_file_lock():
            # A starting tracker.py sees no state file and waits to create one.
            child, reader = self.spawn("cli", "list-courses")
            self.assertTrue(reader.wait_for("WAITING"), f"child output: {reader.seen}")
            tracker.write_state(state)
        self.finish(child, reader)
        self.assertIn("kept: KEPT", "\n".join(reader.seen))
        self.assertEqual([course["id"] for course in tracker.read_state()["courses"]], ["kept"])

    def test_concurrent_processes_and_threads_lose_nothing(self):
        """Unforced interleavings across 3 processes and 2 threads; nothing may be lost."""
        children = [self.spawn("many", str(index), "8") for index in range(3)]
        urls = [[f"https://chatgpt.com/c/{uuid.uuid4()}" for _ in range(8)] for _ in range(2)]
        errors = []

        def link_all(batch):
            try:
                for url in batch:
                    tracker.add_bridge_conversation({"kind": "concept", "concept": "Bayes rule"}, url)
            except BaseException as error:
                errors.append(repr(error))

        workers = [threading.Thread(target=link_all, args=(batch,)) for batch in urls]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(TIMEOUT)
        for child, reader in children:
            self.finish(child, reader)
        self.assertEqual(errors, [])
        state = tracker.read_state()
        summaries = {session["summary"] for session in state["sessions"]}
        expected = {f"Child {index} session {number}" for index in range(3) for number in range(8)}
        self.assertEqual(expected - summaries, set())
        linked = {item["url"] for item in state["bridge_conversations"]}
        self.assertEqual({url for batch in urls for url in batch} - linked, set())


class TransactionContractTests(BridgeTestBase):
    def test_locks_are_reentrant_and_fully_released(self):
        with tracker.state_file_lock():
            with tracker.state_file_lock():
                with tracker.mutate_state() as mutation:
                    mutation.state["sessions"].append({"id": "nested", "course_id": "cs-test", "summary": "Nested"})
            self.assertEqual(tracker._STATE_FILE_LOCK["depth"], 1)
        self.assertEqual(tracker._STATE_FILE_LOCK, {"depth": 0, "descriptor": None})
        self.assertIn("Nested", [session["summary"] for session in tracker.read_state()["sessions"]])
        # A separate open of the lock file can take it at once: nothing leaked.
        descriptor = os.open(tracker.state_lock_path(), os.O_RDWR)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(descriptor, fcntl.LOCK_UN)
        finally:
            os.close(descriptor)

    def test_failed_or_unchanged_transactions_write_nothing(self):
        revision = tracker.read_state()["revision"]
        with self.assertRaises(KeyError):
            tracker.record_session("missing-course", [], [], "Never saved")
        with self.assertRaises(ValueError):
            with tracker.mutate_state() as mutation:
                mutation.state["courses"] = []
                raise ValueError("abandon this change")
        tracker.update_thread_teaching_style("thread-1", tracker.default_teaching_style())
        state = tracker.read_state()
        self.assertEqual(state["revision"], revision)
        self.assertEqual(len(state["courses"]), 1)
        self.assertEqual(tracker._STATE_FILE_LOCK["depth"], 0)

    def test_stale_snapshot_cannot_overwrite_newer_state(self):
        snapshot = tracker.read_state()
        tracker.add_bridge_conversation({"kind": "concept", "concept": "Bayes rule"}, MANUAL_URL)
        snapshot["sessions"] = []
        with self.assertRaises(tracker.StaleStateError):
            tracker.write_state(snapshot)
        state = tracker.read_state()
        self.assertEqual(len(state["bridge_conversations"]), 1)
        self.assertEqual(len(state["sessions"]), 1)

    def test_outer_block_cannot_save_over_a_nested_transaction(self):
        with self.assertRaises(tracker.StaleStateError):
            with tracker.mutate_state() as outer:
                outer.state["sessions"] = []
                tracker.record_session("cs-test", ["cs-test-2"], [], "Inner session")
        summaries = [session["summary"] for session in tracker.read_state()["sessions"]]
        self.assertEqual(len(summaries), 2)
        self.assertIn("Inner session", summaries)
        self.assertEqual(tracker._STATE_FILE_LOCK["depth"], 0)

    def test_lock_file_sits_beside_state_and_outlives_atomic_replaces(self):
        lock_path = tracker.state_lock_path()
        self.assertEqual(lock_path, tracker.STATE_PATH.with_name("state.json.lock"))
        lock_inode = lock_path.stat().st_ino
        state_inode = tracker.STATE_PATH.stat().st_ino
        tracker.record_session("cs-test", ["cs-test-2"], [], "Replace state.json")
        self.assertEqual(lock_path.stat().st_ino, lock_inode)
        self.assertNotEqual(tracker.STATE_PATH.stat().st_ino, state_inode)


if __name__ == "__main__":
    unittest.main()
