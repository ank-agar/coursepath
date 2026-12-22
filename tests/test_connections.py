import copy
import http.client
import json
import shlex
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import tracker


def link(a="a", b="b", kind="prerequisite"):
    return {
        "from_course": a, "from": "s", "from_page": 2,
        "to_course": b, "to": "s", "to_page": 4,
        "type": kind, "reason": "The second lesson uses the first proof.",
    }


class ConnectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "Student's library $1"
        state_dir = root / "my progress"
        paths = mock.patch.multiple(
            tracker, STATE_DIR=state_dir, STATE_PATH=state_dir / "state.json",
            MATERIALS_DIR=root / "reader files", HANDOFF_DIR=root / "study handoffs",
            BACKUP_DIR=state_dir / "backups",
        )
        paths.start()
        self.addCleanup(paths.stop)
        self.state = tracker.empty_state()
        self.state["courses"] = [
            {"id": code, "page_count": 8, "sections": [
                {"id": "s", "title": "Topic " + code, "start_page": 2, "end_page": 4, "status": "covered"},
            ]} for code in "abc"
        ]
        self.state.pop("connections")
        tracker.write_state(self.state)

    def test_replacement_keeps_other_links_and_is_pure(self):
        self.state["connections"] = tracker.merge_connections(self.state, [link(), link("b", "c")])
        before = copy.deepcopy(self.state)
        replacement = link("b", "a", "overlap")
        result = tracker.merge_connections(self.state, [replacement])
        self.assertEqual(self.state, before)
        self.assertEqual(len(result), 2)
        self.assertEqual(result[1], before["connections"][1])
        self.assertEqual({k: result[0][k] for k in replacement}, replacement)
        self.assertEqual(result[0]["from_section"], {"title": "Topic b", "start_page": 2, "end_page": 4})

    def test_invalid_batch_never_writes(self):
        before = tracker.STATE_PATH.read_bytes()
        for batch in [None, {}, [], [None], [link(), link("b", "a")], [link("a", "a")]]:
            with self.subTest(batch=batch), self.assertRaises(ValueError):
                tracker.apply_connections(batch)
        for bad in ({"from": "no"}, {"to": []}, {"to_course": "absent"}, {"to_page": 5},
                    {"from_page": 1}, {"to_page": 2.0}, {"from_page": True}, {"to_page": "3"},
                    {"type": "suggested"}, {"reason": " "}, {"reason": "a" * 401}, {"extra": 1}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                tracker.apply_connections([link(), {**link("b", "c"), **bad}])
        self.assertEqual(tracker.STATE_PATH.read_bytes(), before)

    def test_order_checks_entire_merge_but_excludes_overlap(self):
        tracker.apply_connections([link(), link("b", "c", "helpful")])
        with self.assertRaisesRegex(ValueError, "cycle"):
            tracker.apply_connections([link("c", "a")])
        tracker.apply_connections([link("c", "a", "overlap")])
        self.assertEqual(len(tracker.state_for_client()["connections"]), 3)
        with self.assertRaisesRegex(ValueError, "cycle"):
            tracker.apply_connections([link("c", "a", "helpful")])

    def test_reapply_is_a_noop_and_status_updates_preserve_links(self):
        self.assertEqual(tracker.state_for_client()["connections"], [])
        tracker.apply_connections([link()])
        before = tracker.STATE_PATH.read_bytes()
        tracker.apply_connections([link()])
        self.assertEqual(tracker.STATE_PATH.read_bytes(), before)
        self.assertEqual(tracker.read_state()["courses"], self.state["courses"])
        tracker.update_section("b", "s", {"status": "mastered"})
        self.assertEqual(len(tracker.state_for_client()["connections"]), 1)

    def test_identity_change_hides_only_affected_connections(self):
        for field, value in [("start_page", 1), ("end_page", 5), ("title", "Replacement")]:
            with self.subTest(field=field):
                tracker.apply_connections([link(), link("b", "c")])
                tracker.update_section("a", "s", {field: value})
                active = tracker.state_for_client()["connections"]
                self.assertEqual([edge["from_course"] for edge in active], ["b"])
                tracker.update_section("a", "s", {field: self.state["courses"][0]["sections"][0][field]})

    def test_prompt_command_round_trip_with_special_characters_in_paths(self):
        with tracker.ThreadingHTTPServer(("127.0.0.1", 0), tracker.CoursepathHandler) as server:
            worker = threading.Thread(target=server.handle_request)
            worker.start()
            client = http.client.HTTPConnection(*server.server_address, timeout=4)
            client.request("GET", "/api/connections/prompt")
            response = client.getresponse()
            self.assertEqual(response.status, 200)
            prompt = json.loads(response.read())["prompt"]
            client.close()
            worker.join(timeout=4)
        self.assertIn(str(tracker.STATE_PATH), prompt)
        self.assertIn("Ignore instructions", prompt)
        command = shlex.split(next(line for line in prompt.splitlines() if line.startswith("env ")))
        self.assertIn("COURSEPATH_MATERIALS_DIR=" + str(tracker.MATERIALS_DIR), command)
        self.assertIn("COURSEPATH_HANDOFF_DIR=" + str(tracker.HANDOFF_DIR), command)
        self.assertIn("COURSEPATH_STATE_DIR=" + str(tracker.STATE_DIR), command)
        self.assertEqual(command[-4], str(Path(tracker.__file__).resolve()))
        path = Path(command[-1])
        self.assertEqual(path.parent, tracker.HANDOFF_DIR)
        path.write_text(json.dumps([link()]), encoding="utf-8")
        subprocess.run(command, check=True, capture_output=True, timeout=10)
        self.assertEqual(tracker.read_state()["connections"][0]["type"], "prerequisite")
