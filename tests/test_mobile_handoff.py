import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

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
            "page_count": 5,
            "source_path": "courses/cs-test/source.pdf",
            "sections": [{
                "id": self.section_id,
                "title": "Lecture 1",
                "start_page": 1,
                "end_page": 5,
                "status": "studying",
            }],
        }]
        pages = tracker.MATERIALS_DIR / "courses" / "cs-test" / "pages"
        pages.mkdir(parents=True)
        for page in range(1, 6):
            (pages / f"{page:04d}.txt").write_text(
                f"Lecture source page {page}: invariants preserve a required property.",
                encoding="utf-8",
            )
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

    def test_concurrent_session_records_are_not_lost(self):
        workers = [
            threading.Thread(
                target=tracker.record_session,
                args=("cs-test", [self.section_id], [], f"Concurrent session {index}"),
            )
            for index in range(6)
        ]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=2)
        self.assertEqual(len(tracker.read_state()["sessions"]), 6)

    def test_handoff_is_portable(self):
        handoff = tracker.build_web_handoff(self.thread_id, "chatgpt")
        self.assertNotIn("/Users/", handoff["prompt"])
        self.assertNotIn("AGENTS.md", handoff["prompt"])
        self.assertIn("What does an invariant guarantee?", handoff["prompt"])
        self.assertLessEqual(handoff["char_count"], 11_500)
        self.assertLessEqual(len(handoff["open_url"]), 13_100)

    def test_initial_study_handoff_is_concise_and_contains_the_assignment(self):
        excerpt = tracker.HANDOFF_DIR / "lesson.pdf"
        with mock.patch.object(tracker, "splice_study_pdf", return_value=(excerpt, 1, 5)):
            result = tracker.prepare_study_handoff(
                "cs-test",
                target_pages=5,
                include_review=True,
                section_ids=[self.section_id],
            )
        portable = result["portable_prompt"]
        self.assertIn("attached PDF excerpt", portable)
        self.assertNotIn("Lecture source page", portable)
        self.assertIn("Goal: Learn every assigned concept at full course depth", portable)
        self.assertIn("status: In progress", portable)
        self.assertNotIn("Teaching depth:", portable)
        self.assertNotIn("Important limitations", portable)
        self.assertNotIn("No prior Coursepath session", portable)
        self.assertNotIn("/Users/", portable)
        self.assertNotIn("AGENTS.md", portable)
        self.assertEqual(result["excerpt_pdf_path"], str(excerpt.resolve()))
        self.assertEqual(result["excerpt_page_count"], 5)
        self.assertEqual(result["portable_char_count"], len(portable))

    def test_portable_handoff_does_not_let_a_downstream_goal_hijack_the_lesson(self):
        excerpt = tracker.HANDOFF_DIR / "lesson.pdf"
        with mock.patch.object(tracker, "splice_study_pdf", return_value=(excerpt, 1, 5)):
            result = tracker.prepare_study_handoff(
                "cs-test", target_pages=5, section_ids=[self.section_id]
            )
        portable = result["portable_prompt"]
        self.assertIn("First teach the subject on its own terms", portable)
        self.assertIn("do not front-load downstream jargon or applications", portable)

    def test_study_handoff_builds_on_nearby_covered_material(self):
        state = tracker.read_state()
        state["courses"][0]["sections"].insert(0, {
            "id": "cs-test-prior",
            "title": "Lecture 0 Foundations",
            "start_page": 1,
            "end_page": 1,
            "status": "covered",
        })
        tracker.write_state(state)
        excerpt = tracker.HANDOFF_DIR / "lesson.pdf"
        with mock.patch.object(tracker, "splice_study_pdf", return_value=(excerpt, 1, 5)):
            portable = tracker.prepare_study_handoff(
                "cs-test", target_pages=5, section_ids=[self.section_id]
            )["portable_prompt"]
        self.assertIn("# Prior course progress", portable)
        self.assertIn("Skimmed (encountered; understanding not yet confirmed): Lecture 0 Foundations", portable)
        self.assertIn("Treat Skimmed material as prior exposure", portable)
        self.assertNotIn("No prior Coursepath session", portable)

    def test_study_depth_uses_mastered_material_as_a_base(self):
        section = {"status": "mastered"}
        self.assertIn("established background", tracker.section_teaching_depth(section))

    def test_default_teaching_style_includes_depth_roadmap_and_python(self):
        style = tracker.default_teaching_style()
        self.assertEqual(style["depth"], "full-course")
        self.assertTrue(style["features"]["lesson_roadmap"])
        self.assertTrue(style["features"]["python_examples"])
        lines = tracker.portable_teaching_lines(style)
        self.assertIn("Learning depth:", lines[0])
        self.assertTrue(any("roadmap/list" in line for line in lines))
        self.assertTrue(any("Python example" in line for line in lines))

    def test_paper_study_handoff_preserves_priority_reason_and_concepts(self):
        with mock.patch.object(
            tracker,
            "splice_study_pdf",
            return_value=(tracker.HANDOFF_DIR / "paper-lesson.pdf", 1, 5),
        ):
            result = tracker.prepare_study_handoff(
                "cs-test",
                target_pages=5,
                section_ids=[self.section_id],
                study_context={
                    "paper_title": "A Test Paper",
                    "priority": "required",
                    "reason": "The method depends on loop invariants.",
                    "concepts": ["invariants", "correctness"],
                },
            )
        portable = result["portable_prompt"]
        self.assertIn("Target paper: A Test Paper", portable)
        self.assertIn("Priority: required", portable)
        self.assertIn("Priority: required", portable)
        self.assertIn("invariants, correctness", portable)

    def test_claude_handoff_opens_in_default_browser(self):
        handoff = tracker.build_web_handoff(self.thread_id, "claude")
        self.assertEqual(handoff["open_url"], "https://claude.ai/new")

    def test_portable_text_removes_common_local_path_forms(self):
        source = "Open '/Volumes/Drive Name/notes.md', file:///Users/test/notes.md, and C:\\Users\\test\\notes.md"
        portable = tracker.portable_message_text(source)
        self.assertNotIn("/Volumes/", portable)
        self.assertNotIn("/Users/", portable)
        self.assertNotIn("C:\\Users", portable)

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
            "skimmed_section_ids": [self.section_id],
            "done_section_ids": [],
            "understanding_evidence": {},
            "summary": "Reviewed the lecture carefully.",
        }
        checkpoint = tracker.parse_mobile_checkpoint(self.thread_id, json.dumps(payload))
        self.assertEqual(checkpoint["sections"][0]["current_status"], "studying")
        self.assertEqual(checkpoint["sections"][0]["next_status"], "covered")
        self.assertEqual(
            tracker.read_state()["courses"][0]["sections"][0]["status"],
            "studying",
        )

    def test_mobile_prompt_and_checkpoint_use_learner_facing_status_names(self):
        handoff = tracker.build_web_handoff(self.thread_id, "chatgpt")
        prompt = handoff["prompt"]
        self.assertIn('"skimmed_section_ids":[]', prompt)
        self.assertIn('"done_section_ids":[]', prompt)
        self.assertIn('"understanding_evidence":{}', prompt)
        self.assertNotIn('"covered_section_ids"', prompt)
        self.assertNotIn('"mastered_section_ids"', prompt)
        self.assertNotIn('"mastery_evidence"', prompt)

    def test_legacy_checkpoint_field_names_remain_importable(self):
        payload = {
            "course_id": "cs-test",
            "covered_section_ids": [self.section_id],
            "mastered_section_ids": [],
            "mastery_evidence": {},
            "summary": "Reviewed the lecture carefully.",
        }
        checkpoint = tracker.parse_mobile_checkpoint(self.thread_id, json.dumps(payload))
        self.assertEqual(checkpoint["sections"][0]["next_status"], "covered")

    def test_checkpoint_never_downgrades_mastery(self):
        state = tracker.read_state()
        state["courses"][0]["sections"][0]["status"] = "mastered"
        tracker.write_state(state)
        payload = {
            "course_id": "cs-test",
            "covered_section_ids": [self.section_id],
            "mastered_section_ids": [],
            "mastery_evidence": {},
            "summary": "Reviewed the mastered lecture again.",
        }
        checkpoint = tracker.parse_mobile_checkpoint(self.thread_id, json.dumps(payload))
        self.assertEqual(checkpoint["sections"][0]["next_status"], "mastered")
        tracker.apply_mobile_checkpoint(self.thread_id, json.dumps(payload))
        self.assertEqual(
            tracker.read_state()["courses"][0]["sections"][0]["status"],
            "mastered",
        )

    def test_mastery_evidence_is_saved_with_session(self):
        evidence = "Applied the invariant correctly to a new loop trace."
        payload = {
            "course_id": "cs-test",
            "covered_section_ids": [],
            "mastered_section_ids": [self.section_id],
            "mastery_evidence": {self.section_id: evidence},
            "summary": "Demonstrated the lecture concepts.",
        }
        tracker.apply_mobile_checkpoint(self.thread_id, json.dumps(payload))
        self.assertEqual(tracker.read_state()["sessions"][-1]["mastery_evidence"][self.section_id], evidence)

    def test_standalone_handoff_omits_checkpoint_contract(self):
        state = tracker.read_state()
        state["threads"].append({
            "id": "standalone-test",
            "title": "Standalone topic",
            "provider": "chatgpt",
            "status": "ready",
            "teaching_style": tracker.default_teaching_style(),
            "messages": [{"role": "assistant", "text": "Let us continue."}],
        })
        tracker.write_state(state)
        handoff = tracker.build_web_handoff("standalone-test", "chatgpt")
        self.assertFalse(handoff["checkpoint_available"])
        self.assertNotIn("[[COURSEPATH_CHECKPOINT]]", handoff["prompt"])

    def test_runtime_version_matches_app_bundle_version(self):
        import plistlib
        plist_path = Path(__file__).resolve().parents[1] / "macos" / "Info.plist"
        with plist_path.open("rb") as handle:
            bundle_version = plistlib.load(handle)["CFBundleVersion"]
        # The macOS app restarts a server whose runtime_version differs from its CFBundleVersion.
        self.assertEqual(str(tracker.RUNTIME_VERSION), bundle_version)

    def test_http_health_version_and_cross_site_rejection(self):
        server = tracker.ThreadingHTTPServer(("127.0.0.1", 0), tracker.CoursepathHandler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            with urllib.request.urlopen(f"{base}/api/health") as response:
                self.assertEqual(json.load(response)["runtime_version"], tracker.RUNTIME_VERSION)
            request = urllib.request.Request(
                f"{base}/api/not-a-route",
                data=b"{}",
                headers={"Content-Type": "application/json", "Origin": "https://malicious.example"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                urllib.request.urlopen(request)
            self.assertEqual(rejected.exception.code, 403)
            rejected.exception.close()
        finally:
            server.shutdown()
            server.server_close()
            worker.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
