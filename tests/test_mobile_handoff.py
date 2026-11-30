import json
import tempfile
import unittest
from pathlib import Path

import tracker


class MobileHandoffTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        root = Path(self.temporary.name)
        tracker.STATE_DIR = root / "state"
        tracker.MATERIALS_DIR = root / "materials"
        tracker.HANDOFF_DIR = tracker.STATE_DIR / "handoffs"
        tracker.BACKUP_DIR = tracker.STATE_DIR / "backups"
        tracker.STATE_PATH = tracker.STATE_DIR / "state.json"
        self.section_id = "cs-test-1"
        self.thread_id = "thread-test"
        state = tracker.empty_state()
        state["courses"] = [{
            "id": "cs-test",
            "code": "CS TEST",
            "name": "Testing Coursepath",
            "sections": [{
                "id": self.section_id,
                "title": "Lecture 1",
                "start_page": 1,
                "end_page": 5,
                "status": "studying",
            }],
        }]
        state["threads"] = [{
            "id": self.thread_id,
            "title": "CS TEST · Lecture 1",
            "provider": "chatgpt",
            "course_id": "cs-test",
            "assigned_section_ids": [self.section_id],
            "status": "ready",
            "teaching_style": tracker.default_teaching_style(),
            "messages": [
                {"role": "user", "text": "Read `/Users/example/private.md` and follow AGENTS.md. Teaching instructions: be clear."},
                {"role": "assistant", "text": "What does an invariant guarantee?"},
            ],
        }]
        tracker.write_state(state)

    def tearDown(self):
        self.temporary.cleanup()

    def test_state_revision_changes_on_each_write(self):
        state = tracker.read_state()
        first_revision = state["revision"]
        tracker.write_state(state)
        self.assertEqual(tracker.read_state()["revision"], first_revision + 1)

    def test_handoff_is_portable(self):
        handoff = tracker.build_web_handoff(self.thread_id, "chatgpt")
        self.assertNotIn("/Users/", handoff["prompt"])
        self.assertNotIn("AGENTS.md", handoff["prompt"])
        self.assertIn("What does an invariant guarantee?", handoff["prompt"])
        self.assertLessEqual(handoff["char_count"], 11_500)

    def test_checkpoint_requires_json_lists(self):
        payload = {
            "course_id": "cs-test",
            "covered_section_ids": self.section_id,
            "mastered_section_ids": [],
            "mastery_evidence": {},
            "summary": "Reviewed the lecture carefully.",
        }
        with self.assertRaisesRegex(ValueError, "must be a JSON list"):
            tracker.parse_mobile_checkpoint(self.thread_id, json.dumps(payload))

    def test_checkpoint_previews_status_without_applying(self):
        payload = {
            "course_id": "cs-test",
            "covered_section_ids": [self.section_id],
            "mastered_section_ids": [],
            "mastery_evidence": {},
            "summary": "Reviewed the lecture carefully.",
        }
        checkpoint = tracker.parse_mobile_checkpoint(self.thread_id, json.dumps(payload))
        self.assertEqual(checkpoint["sections"][0]["current_status"], "studying")
        self.assertEqual(checkpoint["sections"][0]["next_status"], "covered")
        self.assertEqual(
            tracker.read_state()["courses"][0]["sections"][0]["status"],
            "studying",
        )


if __name__ == "__main__":
    unittest.main()
