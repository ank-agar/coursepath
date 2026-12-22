import http.client
import json
import os
import stat
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import tracker

EXTENSION_ORIGIN = "chrome-extension://" + "a" * 32
OTHER_EXTENSION_ORIGIN = "chrome-extension://" + "b" * 32
CHATGPT_ID = "6751a2b3-1c2d-4e5f-8a9b-0c1d2e3f4a5b"
CLAUDE_ID = "0f1e2d3c-4b5a-4968-8776-655443322110"
TRANSCRIPT_MARKER = "PRIOR-PROVIDER-TRANSCRIPT-MARKER"
PAPER_CONTEXT = {
    "paper_title": "Neural Induction Proofs",
    "priority": "required",
    "reason": "The correctness proof is an induction over network layers.",
    "concepts": ["structural induction", "loop invariants"],
}


def fake_splice(course, selected, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(b"%PDF-1.4\n% synthetic test excerpt\n")
    start = min(int(section["start_page"]) for section in selected)
    end = max(int(section["end_page"]) for section in selected)
    return destination, start, end


class BridgeTestBase(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.environment = mock.patch.dict(os.environ, {}, clear=False)
        self.environment.start()
        os.environ.pop("COURSEPATH_BRIDGE_AUTH_PATH", None)
        tracker.STATE_DIR = self.root / "state"
        tracker.MATERIALS_DIR = self.root / "materials"
        tracker.HANDOFF_DIR = tracker.STATE_DIR / "handoffs"
        tracker.BACKUP_DIR = tracker.STATE_DIR / "backups"
        tracker.STATE_PATH = tracker.STATE_DIR / "state.json"
        self.reset_bridge_memory()
        self.clock = [1000.0]
        self.clock_patch = mock.patch.object(tracker, "bridge_clock", lambda: self.clock[0])
        self.clock_patch.start()
        self.splice_patch = mock.patch.object(tracker, "splice_study_pdf", side_effect=fake_splice)
        self.splice = self.splice_patch.start()
        # The real 15-minute expiry timer is covered by its own test.
        self.purge_timer_patch = mock.patch.object(tracker, "schedule_bridge_launch_purge")
        self.purge_timer = self.purge_timer_patch.start()

        state = tracker.empty_state()
        state["courses"] = [{
            "id": "cs-test",
            "code": "CS TEST",
            "name": "Synthetic Course",
            "page_count": 30,
            "source_path": "courses/cs-test/source.pdf",
            "sections": [
                {"id": "cs-test-1", "title": "Lecture 1 Invariants", "start_page": 1, "end_page": 5, "status": "mastered"},
                {"id": "cs-test-2", "title": "Lecture 2 Recursion", "start_page": 6, "end_page": 10, "status": "covered"},
                {"id": "cs-test-3", "title": "Lecture 3 Induction", "start_page": 11, "end_page": 15, "status": "unstarted"},
                {"id": "cs-test-4", "title": "Lecture 4 Graphs", "start_page": 16, "end_page": 20, "status": "unstarted"},
            ],
        }]
        state["sessions"] = [{
            "id": "s1",
            "course_id": "cs-test",
            "section_ids": ["cs-test-1"],
            "mastered_ids": ["cs-test-1"],
            "mastery_evidence": {"cs-test-1": "Traced a loop invariant on a new example correctly."},
            "summary": "Reviewed invariants in `/Users/example/private-notes.md` and practiced. " + "x" * 600,
            "completed_at": "2026-12-01T00:00:00+00:00",
        }]
        state["threads"] = [{
            "id": "thread-1",
            "title": "CS TEST · Lecture 3",
            "provider": "claude",
            "course_id": "cs-test",
            "assigned_section_ids": ["cs-test-3"],
            "status": "idle",
            "teaching_style": tracker.default_teaching_style(),
            "messages": [
                {"role": "user", "text": f"Read `/Users/example/handoff.md`. {TRANSCRIPT_MARKER}"},
                {"role": "assistant", "text": f"{TRANSCRIPT_MARKER} What is the base case?"},
            ],
        }]
        tracker.write_state(state)

    def tearDown(self):
        self.purge_timer_patch.stop()
        self.splice_patch.stop()
        self.clock_patch.stop()
        self.environment.stop()
        self.reset_bridge_memory()
        self.temporary.cleanup()

    @staticmethod
    def reset_bridge_memory():
        tracker.BRIDGE_PAIRING.clear()
        tracker.BRIDGE_LAUNCHES.clear()
        tracker.BRIDGE_RESERVED_LAUNCHES.clear()
        tracker.BRIDGE_ACTIVITY.clear()

    def bridge_pdfs(self):
        return sorted(path.name for path in tracker.HANDOFF_DIR.glob("bridge-*.pdf"))

    def statuses(self):
        return {
            section["id"]: section["status"]
            for section in tracker.read_state()["courses"][0]["sections"]
        }

    def pair(self, origin=EXTENSION_ORIGIN):
        code = tracker.create_bridge_pairing_code()["code"]
        return tracker.exchange_bridge_pairing_code(code, origin)["token"]


class StateCompatibilityTests(BridgeTestBase):
    def test_old_state_without_bridge_list_loads_and_round_trips(self):
        legacy = {
            "version": 1,
            "revision": 4,
            "courses": tracker.read_state()["courses"],
            "papers": [],
            "sessions": [],
            "updated_at": None,
        }
        tracker.STATE_PATH.write_text(json.dumps(legacy), encoding="utf-8")
        state = tracker.read_state()
        self.assertEqual(state["bridge_conversations"], [])
        self.assertEqual(state["threads"], [])
        tracker.add_bridge_conversation(
            {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]},
            f"https://chatgpt.com/c/{CHATGPT_ID}",
        )
        saved = json.loads(tracker.STATE_PATH.read_text(encoding="utf-8"))
        self.assertEqual(len(saved["bridge_conversations"]), 1)
        self.assertEqual(saved["courses"][0]["sections"][2]["status"], "unstarted")

    def test_partial_conversation_records_get_defaults(self):
        state = tracker.read_state()
        state["bridge_conversations"] = [
            {"id": "bc-000000000001", "topic_key": "concept::x", "url": f"https://claude.ai/chat/{CLAUDE_ID}"},
            "not-a-record",
        ]
        tracker.write_state(state)
        conversations = tracker.read_state()["bridge_conversations"]
        self.assertEqual(len(conversations), 1)
        self.assertFalse(conversations[0]["archived"])
        self.assertEqual(conversations[0]["source"], "manual")
        self.assertIsNone(conversations[0]["launch_id"])


class PairingTests(BridgeTestBase):
    def test_pairing_issues_256_bit_token_stored_hashed_outside_state(self):
        token = self.pair()
        self.assertGreaterEqual(len(token), 43)
        auth_path = tracker.bridge_auth_path()
        self.assertNotEqual(auth_path, tracker.STATE_PATH)
        self.assertNotIn(token, auth_path.read_text(encoding="utf-8"))
        self.assertNotIn(token, tracker.STATE_PATH.read_text(encoding="utf-8"))
        self.assertNotIn("token", json.dumps(tracker.read_state()))
        self.assertEqual(stat.S_IMODE(auth_path.stat().st_mode), 0o600)
        auth = tracker.authenticate_bridge_extension(EXTENSION_ORIGIN, f"Bearer {token}")
        self.assertEqual(auth["origin"], EXTENSION_ORIGIN)

    def test_pairing_code_is_one_time(self):
        code = tracker.create_bridge_pairing_code()["code"]
        tracker.exchange_bridge_pairing_code(code, EXTENSION_ORIGIN)
        with self.assertRaises(tracker.BridgeError) as reused:
            tracker.exchange_bridge_pairing_code(code, EXTENSION_ORIGIN)
        self.assertEqual(reused.exception.status, 410)

    def test_pairing_code_expires(self):
        code = tracker.create_bridge_pairing_code()["code"]
        self.clock[0] += tracker.BRIDGE_PAIRING_CODE_TTL_SECONDS + 1
        with self.assertRaises(tracker.BridgeError) as expired:
            tracker.exchange_bridge_pairing_code(code, EXTENSION_ORIGIN)
        self.assertEqual(expired.exception.status, 410)
        self.assertIsNone(tracker.read_bridge_auth())

    def test_repeated_wrong_codes_invalidate_pairing_code(self):
        code = tracker.create_bridge_pairing_code()["code"]
        for _ in range(tracker.BRIDGE_PAIRING_MAX_ATTEMPTS):
            with self.assertRaises(tracker.BridgeError):
                tracker.exchange_bridge_pairing_code("WRONG-CODE", EXTENSION_ORIGIN)
        with self.assertRaises(tracker.BridgeError) as locked:
            tracker.exchange_bridge_pairing_code(code, EXTENSION_ORIGIN)
        self.assertEqual(locked.exception.status, 410)

    def test_revoked_code_and_revoked_pairing(self):
        code = tracker.create_bridge_pairing_code()["code"]
        tracker.revoke_bridge_pairing_code()
        with self.assertRaises(tracker.BridgeError):
            tracker.exchange_bridge_pairing_code(code, EXTENSION_ORIGIN)
        token = self.pair()
        tracker.revoke_bridge_pairing()
        with self.assertRaises(tracker.BridgeError) as revoked:
            tracker.authenticate_bridge_extension(EXTENSION_ORIGIN, f"Bearer {token}")
        self.assertEqual(revoked.exception.status, 401)

    def test_non_extension_origin_cannot_pair(self):
        code = tracker.create_bridge_pairing_code()["code"]
        for origin in ("https://chatgpt.com", "chrome-extension://short", "http://127.0.0.1:8765"):
            with self.assertRaises(tracker.BridgeError) as rejected:
                tracker.exchange_bridge_pairing_code(code, origin)
            self.assertEqual(rejected.exception.status, 403)


class CanonicalUrlTests(unittest.TestCase):
    def test_accepts_exact_conversation_paths(self):
        cases = {
            f"https://chatgpt.com/c/{CHATGPT_ID}": ("chatgpt", f"https://chatgpt.com/c/{CHATGPT_ID}"),
            f"https://chatgpt.com/c/{CHATGPT_ID.upper()}/": ("chatgpt", f"https://chatgpt.com/c/{CHATGPT_ID}"),
            f"https://chatgpt.com/c/{CHATGPT_ID}?model=gpt#x": ("chatgpt", f"https://chatgpt.com/c/{CHATGPT_ID}"),
            f"https://chatgpt.com/g/g-p-67ab12-study/c/{CHATGPT_ID}": ("chatgpt", f"https://chatgpt.com/c/{CHATGPT_ID}"),
            f"  https://claude.ai/chat/{CLAUDE_ID}  ": ("claude", f"https://claude.ai/chat/{CLAUDE_ID}"),
            f"https://CLAUDE.ai/chat/{CLAUDE_ID}?utm=mobile": ("claude", f"https://claude.ai/chat/{CLAUDE_ID}"),
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(tracker.canonical_conversation_url(raw), expected)

    def test_rejects_everything_else(self):
        rejected = [
            "",
            f"http://chatgpt.com/c/{CHATGPT_ID}",
            f"https://www.chatgpt.com/c/{CHATGPT_ID}",
            f"https://chat.openai.com/c/{CHATGPT_ID}",
            f"https://chatgpt.com.evil.example/c/{CHATGPT_ID}",
            f"https://user@chatgpt.com/c/{CHATGPT_ID}",
            f"https://chatgpt.com:443/c/{CHATGPT_ID}",
            f"https://chatgpt.com/share/{CHATGPT_ID}",
            "https://chatgpt.com/c/not-a-conversation",
            f"https://chatgpt.com/c/{CHATGPT_ID}/extra",
            f"https://chatgpt.com//c/{CHATGPT_ID}",
            "https://chatgpt.com/",
            f"https://claude.ai/chat/{CLAUDE_ID}/extra",
            f"https://claude.ai/project/{CLAUDE_ID}",
            f"https://claude.ai/share/{CLAUDE_ID}",
            "https://claude.ai/new",
            f"https://claude.ai/chat/{CLAUDE_ID} x",
            f"https://claude.ai\\chat/{CLAUDE_ID}",
            f"javascript://claude.ai/chat/{CLAUDE_ID}",
        ]
        for raw in rejected:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    tracker.canonical_conversation_url(raw)

    def test_rejects_provider_mismatch(self):
        with self.assertRaises(ValueError):
            tracker.canonical_conversation_url(f"https://claude.ai/chat/{CLAUDE_ID}", "chatgpt")


class ConversationModelTests(BridgeTestBase):
    topic = {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4", "cs-test-3"]}

    def test_unlimited_urls_per_topic_with_dedupe_by_topic_and_url(self):
        ids = [
            "11111111-1111-4111-8111-111111111111",
            "22222222-2222-4222-8222-222222222222",
            "33333333-3333-4333-8333-333333333333",
        ]
        for conversation_id in ids:
            _, created = tracker.add_bridge_conversation(self.topic, f"https://chatgpt.com/c/{conversation_id}")
            self.assertTrue(created)
        tracker.add_bridge_conversation(self.topic, f"https://claude.ai/chat/{CLAUDE_ID}", purpose="Practice")
        duplicate, created = tracker.add_bridge_conversation(
            {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3", "cs-test-4"]},
            f"https://chatgpt.com/c/{ids[0].upper()}/?ref=mobile",
        )
        self.assertFalse(created)
        conversations = tracker.read_state()["bridge_conversations"]
        self.assertEqual(len(conversations), 4)
        self.assertEqual({item["topic_key"] for item in conversations}, {"sections:cs-test:cs-test-3,cs-test-4"})
        self.assertEqual(duplicate["url"], f"https://chatgpt.com/c/{ids[0]}")
        self.assertEqual(conversations[0]["topic"]["section_ids"], ["cs-test-3", "cs-test-4"])

        _, created_elsewhere = tracker.add_bridge_conversation(
            {"kind": "thread", "thread_id": "thread-1"}, f"https://chatgpt.com/c/{ids[0]}"
        )
        self.assertTrue(created_elsewhere)

    def test_conversation_fields(self):
        conversation, _ = tracker.add_bridge_conversation(
            {"kind": "concept", "concept": "  Lagrange   multipliers "},
            f"https://claude.ai/chat/{CLAUDE_ID}",
            purpose="Quick intuition",
        )
        for field in (
            "id", "topic_key", "topic", "provider", "url", "title", "purpose",
            "source", "launch_id", "created_at", "last_opened_at", "archived",
        ):
            self.assertIn(field, conversation)
        self.assertEqual(conversation["provider"], "claude")
        self.assertEqual(conversation["source"], "manual")
        self.assertEqual(conversation["topic"]["concept"], "Lagrange multipliers")
        self.assertEqual(conversation["title"], "Lagrange multipliers")

    def test_update_url_cannot_create_duplicate(self):
        first, _ = tracker.add_bridge_conversation(self.topic, f"https://chatgpt.com/c/{CHATGPT_ID}")
        second, _ = tracker.add_bridge_conversation(
            self.topic, "https://chatgpt.com/c/44444444-4444-4444-8444-444444444444"
        )
        with self.assertRaises(ValueError):
            tracker.update_bridge_conversation(second["id"], {"url": first["url"]})
        with self.assertRaises(ValueError):
            tracker.update_bridge_conversation(second["id"], {"url": f"https://claude.ai/chat/{CLAUDE_ID}"})

    def test_invalid_topics_are_rejected(self):
        url = f"https://chatgpt.com/c/{CHATGPT_ID}"
        for topic in (
            None,
            {"kind": "sections", "course_id": "cs-test", "section_ids": ["missing"]},
            {"kind": "sections", "course_id": "missing", "section_ids": ["cs-test-1"]},
            {"kind": "thread", "thread_id": "missing"},
            {"kind": "concept", "concept": " "},
            {"kind": "other"},
        ):
            with self.subTest(topic=topic):
                with self.assertRaises((ValueError, KeyError)):
                    tracker.add_bridge_conversation(topic, url)


class LaunchTests(BridgeTestBase):
    def launch(self, topic=None, provider="chatgpt"):
        topic = topic or {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3", "cs-test-2", "cs-test-1"]}
        launch = tracker.create_bridge_launch({"provider": provider, "topic": topic}, "extension")
        return launch["id"]

    def test_app_edited_prompt_is_the_prompt_handed_to_the_provider(self):
        launch = tracker.create_bridge_launch(
            {
                "provider": "chatgpt",
                "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]},
                "prompt": "Teach this in my preferred order and use an SVG diagram.",
            },
            "app",
        )
        claim = tracker.claim_bridge_launch(launch["id"])["claim_token"]
        self.assertEqual(
            tracker.bridge_launch_data(launch["id"], claim)["prompt"],
            "Teach this in my preferred order and use an SVG diagram.",
        )

    def test_only_successful_auto_link_marks_unstarted_targets_studying(self):
        before = self.statuses()
        revision = tracker.read_state()["revision"]
        launch_id = self.launch()  # Targets cs-test-3 (unstarted), cs-test-2 (covered), cs-test-1 (mastered).
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        tracker.bridge_launch_data(launch_id, claim)
        tracker.bridge_launch_pdf(launch_id, claim)
        # Creating, claiming, and preparing the launch change nothing at all.
        self.assertEqual(self.statuses(), before)
        self.assertEqual(tracker.read_state()["revision"], revision)

        result = tracker.report_bridge_launch_result(
            launch_id, claim, {"ok": True, "url": f"https://chatgpt.com/c/{CHATGPT_ID}"}
        )
        self.assertEqual(result["conversation"]["source"], "auto")
        self.assertEqual(result["conversation"]["launch_id"], launch_id)
        self.assertEqual(result["studying_section_ids"], ["cs-test-3"])
        after = self.statuses()
        self.assertEqual(after, {**before, "cs-test-3": "studying"})
        # Never covered or mastered; untargeted sections untouched.
        self.assertEqual(after["cs-test-2"], "covered")
        self.assertEqual(after["cs-test-1"], "mastered")
        self.assertEqual(after["cs-test-4"], "unstarted")

        # A repeated report (extension retry) is idempotent.
        again = tracker.report_bridge_launch_result(
            launch_id, claim, {"ok": True, "url": f"https://chatgpt.com/c/{CHATGPT_ID}"}
        )
        self.assertFalse(again["created"])
        self.assertEqual(again["studying_section_ids"], [])
        tracker.unlink_bridge_conversation(result["conversation"]["id"])
        self.assertEqual(self.statuses(), after)
        self.assertEqual(len(tracker.read_state()["sessions"]), 1)

    def test_failed_then_retried_launch_changes_progress_only_on_success(self):
        launch_id = self.launch({"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]})
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        failed = tracker.report_bridge_launch_result(launch_id, claim, {"ok": False, "error": "Tab closed"})
        self.assertEqual(failed["studying_section_ids"], [])
        self.assertEqual(self.statuses()["cs-test-4"], "unstarted")
        # The extension may retry a failed claimed launch; success then counts.
        retried = tracker.report_bridge_launch_result(
            launch_id, claim, {"ok": True, "url": f"https://chatgpt.com/c/{CHATGPT_ID}"}
        )
        self.assertEqual(retried["studying_section_ids"], ["cs-test-4"])
        self.assertEqual(self.statuses()["cs-test-4"], "studying")

    def test_rejected_success_url_changes_nothing(self):
        before = self.statuses()
        revision = tracker.read_state()["revision"]
        launch_id = self.launch({"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]})
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        for url in ("https://chatgpt.com/", f"https://claude.ai/chat/{CLAUDE_ID}", "not a url"):
            with self.subTest(url=url):
                with self.assertRaises(ValueError):
                    tracker.report_bridge_launch_result(launch_id, claim, {"ok": True, "url": url})
        # A failure report that still carries a URL is not an automatic link.
        failed = tracker.report_bridge_launch_result(
            launch_id, claim, {"ok": False, "url": f"https://chatgpt.com/c/{CHATGPT_ID}", "error": "x"}
        )
        self.assertIsNone(failed["conversation"])
        self.assertEqual(self.statuses(), before)
        self.assertEqual(tracker.read_state()["revision"], revision)
        self.assertEqual(tracker.read_state()["bridge_conversations"], [])

    def test_success_without_url_links_nothing_and_changes_nothing(self):
        before = self.statuses()
        launch_id = self.launch()
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        result = tracker.report_bridge_launch_result(launch_id, claim, {"ok": True})
        self.assertIsNone(result["conversation"])
        self.assertEqual(result["studying_section_ids"], [])
        self.assertEqual(self.statuses(), before)

    def test_expired_and_revoked_launches_change_nothing(self):
        before = self.statuses()
        url = f"https://chatgpt.com/c/{CHATGPT_ID}"
        expired_id = self.launch()
        expired_claim = tracker.claim_bridge_launch(expired_id)["claim_token"]
        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS
        with self.assertRaises(tracker.BridgeError) as expired:
            tracker.report_bridge_launch_result(expired_id, expired_claim, {"ok": True, "url": url})
        self.assertEqual(expired.exception.status, 410)

        self.pair()
        canceled_id = self.launch()
        canceled_claim = tracker.claim_bridge_launch(canceled_id)["claim_token"]
        tracker.revoke_bridge_pairing()
        with self.assertRaises(tracker.BridgeError) as canceled:
            tracker.report_bridge_launch_result(canceled_id, canceled_claim, {"ok": True, "url": url})
        self.assertEqual(canceled.exception.status, 404)

        # The extension saves an expired launch's chat as a manual link: still no change.
        tracker.add_bridge_conversation(
            {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3", "cs-test-2", "cs-test-1"]}, url
        )
        self.assertEqual(self.statuses(), before)
        self.assertEqual(
            [item["source"] for item in tracker.read_state()["bridge_conversations"]], ["manual"]
        )

    def test_manual_and_mobile_links_never_change_progress(self):
        before = self.statuses()
        for topic in (
            {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]},
            {"kind": "thread", "thread_id": "thread-1"},
        ):
            tracker.add_bridge_conversation(topic, f"https://claude.ai/chat/{CLAUDE_ID}?from=ios")
        self.assertEqual(self.statuses(), before)

    def test_thread_and_concept_launches_follow_the_same_rule(self):
        thread_launch = self.launch({"kind": "thread", "thread_id": "thread-1"}, provider="claude")
        thread_claim = tracker.claim_bridge_launch(thread_launch)["claim_token"]
        self.assertEqual(self.statuses()["cs-test-3"], "unstarted")
        result = tracker.report_bridge_launch_result(
            thread_launch, thread_claim, {"ok": True, "url": f"https://claude.ai/chat/{CLAUDE_ID}"}
        )
        self.assertEqual(result["studying_section_ids"], ["cs-test-3"])

        before = self.statuses()
        concept_launch = self.launch({"kind": "concept", "concept": "Bayes rule"})
        concept_claim = tracker.claim_bridge_launch(concept_launch)["claim_token"]
        result = tracker.report_bridge_launch_result(
            concept_launch, concept_claim, {"ok": True, "url": f"https://chatgpt.com/c/{CHATGPT_ID}"}
        )
        self.assertTrue(result["created"])
        self.assertEqual(result["studying_section_ids"], [])
        self.assertEqual(self.statuses(), before)

    def test_fresh_prompt_has_pages_verified_progress_and_short_summaries_only(self):
        launch_id = self.launch({"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]})
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        data = tracker.bridge_launch_data(launch_id, claim)
        prompt = data["prompt"]
        self.assertIn("PDF pages 11–15", prompt)
        self.assertIn("status: Not started", prompt)
        # "Demonstrated" only where Coursepath holds understanding evidence; otherwise "recorded".
        self.assertIn("Done (understanding demonstrated in Coursepath): Lecture 1 Invariants", prompt)
        self.assertIn("Traced a loop invariant", prompt)
        self.assertIn("Skimmed (encountered; understanding not yet confirmed): Lecture 2 Recursion", prompt)
        recursion_line = next(line for line in prompt.splitlines() if "Lecture 2 Recursion" in line)
        self.assertNotIn("demonstrated", recursion_line)
        self.assertIn("Reviewed invariants", prompt)
        self.assertNotIn("x" * 400, prompt)
        self.assertNotIn("/Users/", prompt)
        self.assertNotIn(str(tracker.STATE_DIR), prompt)
        self.assertNotIn(str(tracker.HANDOFF_DIR), prompt)
        self.assertNotIn("AGENTS.md", prompt)
        self.assertNotIn(TRANSCRIPT_MARKER, prompt)
        self.assertEqual(data["open_url"], "https://chatgpt.com/")
        self.assertEqual(data["pdf_name"], "coursepath-cs-test-pages-11-15.pdf")

    def test_mastery_without_evidence_is_described_as_recorded_not_demonstrated(self):
        state = tracker.read_state()
        sections = state["courses"][0]["sections"]
        sections[1]["status"] = "mastered"  # Set by hand: no session holds evidence for it.
        sections[3]["status"] = "mastered"
        state["sessions"].append({
            "id": "s2", "course_id": "cs-test", "section_ids": ["cs-test-4"], "mastered_ids": ["cs-test-4"],
            "mastery_evidence": {"cs-test-4": "   "}, "summary": "Blank evidence", "completed_at": "2026-12-02T00:00:00+00:00",
        })
        tracker.write_state(state)
        launch_id = self.launch({"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]})
        prompt = tracker.BRIDGE_LAUNCHES[launch_id]["prompt"]
        lines = {
            title: next(line for line in prompt.splitlines() if title in line and line.startswith("- "))
            for title in ("Lecture 1 Invariants", "Lecture 2 Recursion", "Lecture 4 Graphs")
        }
        self.assertTrue(lines["Lecture 1 Invariants"].startswith("- Done (understanding demonstrated in Coursepath)"))
        for title in ("Lecture 2 Recursion", "Lecture 4 Graphs"):
            with self.subTest(title=title):
                self.assertTrue(lines[title].startswith("- Done (recorded in Coursepath)"))
                self.assertNotIn("demonstrated", lines[title])
                self.assertNotIn("evidence:", lines[title])

    def test_thread_topic_prompt_excludes_prior_chat_content(self):
        launch_id = self.launch({"kind": "thread", "thread_id": "thread-1"}, provider="claude")
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        data = tracker.bridge_launch_data(launch_id, claim)
        self.assertNotIn(TRANSCRIPT_MARKER, data["prompt"])
        self.assertNotIn("/Users/", data["prompt"])
        self.assertIn("Lecture 3 Induction", data["prompt"])
        self.assertEqual(data["open_url"], "https://claude.ai/new")
        self.assertEqual(self.statuses()["cs-test-3"], "unstarted")

    def test_concept_launch_has_no_pdf_and_no_progress_change(self):
        before = self.statuses()
        launch_id = self.launch({"kind": "concept", "concept": "Bayes rule"})
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        data = tracker.bridge_launch_data(launch_id, claim)
        self.assertFalse(data["has_pdf"])
        self.assertIn("Bayes rule", data["prompt"])
        self.assertEqual(self.statuses(), before)

    def test_launch_expires_and_claim_is_one_time(self):
        launch_id = self.launch()
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        with self.assertRaises(tracker.BridgeError) as again:
            tracker.claim_bridge_launch(launch_id)
        self.assertEqual(again.exception.status, 409)
        with self.assertRaises(tracker.BridgeError) as wrong_claim:
            tracker.bridge_launch_data(launch_id, "z" * 43)
        self.assertEqual(wrong_claim.exception.status, 403)
        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS + 1
        with self.assertRaises(tracker.BridgeError) as expired:
            tracker.bridge_launch_data(launch_id, claim)
        self.assertEqual(expired.exception.status, 410)
        with self.assertRaises(tracker.BridgeError) as gone:
            tracker.bridge_launch_data(launch_id, claim)
        self.assertEqual(gone.exception.status, 404)

    def test_unclaimed_launch_expires_out_of_pending_list(self):
        token_auth = {"origin": EXTENSION_ORIGIN}
        self.launch()
        self.assertEqual(len(tracker.bridge_status(token_auth)["pending_launches"]), 1)
        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS
        self.assertEqual(tracker.bridge_status(token_auth)["pending_launches"], [])
        self.assertEqual(tracker.BRIDGE_LAUNCHES, {})

    def test_failed_result_records_no_conversation(self):
        launch_id = self.launch()
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        result = tracker.report_bridge_launch_result(launch_id, claim, {"ok": False, "error": "Composer not found"})
        self.assertIsNone(result["conversation"])
        self.assertEqual(result["launch"]["status"], "failed")
        self.assertEqual(tracker.read_state()["bridge_conversations"], [])

    def test_result_url_must_match_launch_provider(self):
        launch_id = self.launch(provider="chatgpt")
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        with self.assertRaises(ValueError):
            tracker.report_bridge_launch_result(
                launch_id, claim, {"ok": True, "url": f"https://claude.ai/chat/{CLAUDE_ID}"}
            )


class PdfAndRevealSafetyTests(BridgeTestBase):
    def test_confinement_rejects_escapes(self):
        tracker.HANDOFF_DIR.mkdir(parents=True, exist_ok=True)
        outside = self.root / "outside.pdf"
        outside.write_bytes(b"%PDF-1.4\n")
        (tracker.HANDOFF_DIR / "notes.txt").write_text("not a pdf", encoding="utf-8")
        (tracker.HANDOFF_DIR / "link.pdf").symlink_to(outside)
        nested = tracker.HANDOFF_DIR / "nested"
        nested.mkdir()
        (nested / "inner.pdf").write_bytes(b"%PDF-1.4\n")
        for value in ("../../outside.pdf", str(outside), "notes.txt", "link.pdf", "nested/inner.pdf"):
            with self.subTest(value=value):
                with self.assertRaises(PermissionError):
                    tracker.confined_handoff_pdf(value)
        with self.assertRaises(FileNotFoundError):
            tracker.confined_handoff_pdf("missing.pdf")
        inside = tracker.HANDOFF_DIR / "ok.pdf"
        inside.write_bytes(b"%PDF-1.4\n")
        self.assertEqual(tracker.confined_handoff_pdf("ok.pdf"), inside.resolve())

    def test_tampered_launch_pdf_path_is_refused(self):
        launch_id = tracker.create_bridge_launch(
            {"provider": "chatgpt", "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]}},
            "app",
        )["id"]
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        outside = self.root / "secret.pdf"
        outside.write_bytes(b"%PDF-1.4\n")
        tracker.BRIDGE_LAUNCHES[launch_id]["pdf_path"] = str(outside)
        with self.assertRaises(PermissionError):
            tracker.bridge_launch_pdf(launch_id, claim)
        with mock.patch.object(tracker.subprocess, "run") as run:
            with self.assertRaises(PermissionError):
                tracker.reveal_bridge_launch_pdf(launch_id, claim)
            run.assert_not_called()

    def test_reveal_opens_only_the_confined_launch_pdf(self):
        launch_id = tracker.create_bridge_launch(
            {"provider": "claude", "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]}},
            "extension",
        )["id"]
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        with mock.patch.object(tracker.sys, "platform", "darwin"), \
                mock.patch.object(tracker.subprocess, "run") as run:
            tracker.reveal_bridge_launch_pdf(launch_id, claim)
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["/usr/bin/open", "-R"])
        self.assertEqual(Path(command[2]).parent, tracker.HANDOFF_DIR.resolve())
        self.assertFalse(run.call_args.kwargs.get("shell", False))


class StudyContextTests(BridgeTestBase):
    """Paper-node launches carry why the material was assigned into the fresh chat."""

    topic = {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]}

    def launch_prompt(self, context):
        launch = tracker.create_bridge_launch(
            {"provider": "chatgpt", "topic": self.topic, "study_context": context}, "app"
        )
        return tracker.BRIDGE_LAUNCHES[launch["id"]]["prompt"]

    def test_paper_context_reaches_the_portable_packet(self):
        prompt = self.launch_prompt(PAPER_CONTEXT)
        self.assertIn("# Paper context", prompt)
        self.assertIn("- Target paper: Neural Induction Proofs", prompt)
        self.assertIn("- Priority: required", prompt)
        self.assertIn("reason: The correctness proof is an induction over network layers.", prompt)
        self.assertIn("- Emphasize: structural induction, loop invariants", prompt)
        # Paper context is concise and does not duplicate the selected learning depth.
        self.assertNotIn("Teaching depth:", prompt)
        self.assertNotIn("Progress-aware handling:", prompt)
        # The rest of the fresh-chat packet is intact.
        self.assertIn("# Prior course progress", prompt)
        self.assertNotIn("# Important limitations", prompt)
        self.assertNotIn(str(tracker.STATE_DIR), prompt)

    def test_context_is_normalized_and_optional(self):
        prompt = self.launch_prompt({
            "paper_title": "  Spaced \n Title ",
            "priority": "helpful",
            "reason": "See https://arxiv.org/abs/2401.00001 for the proof.",
            "concepts": ["  induction ", "induction", ""],
        })
        self.assertIn("- Target paper: Spaced Title", prompt)
        self.assertIn("Priority: helpful", prompt)
        self.assertIn("https://arxiv.org/abs/2401.00001", prompt)
        self.assertIn("- Emphasize: induction\n", prompt)
        minimal = self.launch_prompt({"paper_title": "Minimal", "priority": "optional"})
        self.assertIn("Priority: optional", minimal)
        self.assertNotIn("Paper context", self.launch_prompt(None))
        no_context = tracker.create_bridge_launch({"provider": "chatgpt", "topic": self.topic}, "app")
        self.assertNotIn("Paper context", tracker.BRIDGE_LAUNCHES[no_context["id"]]["prompt"])

    def test_invalid_context_is_rejected_before_any_slot_or_pdf(self):
        too_many = [f"concept {index}" for index in range(tracker.BRIDGE_STUDY_CONTEXT_MAX_CONCEPTS + 1)]
        cases = {
            "not an object": "Neural Induction Proofs",
            "unknown field": {**PAPER_CONTEXT, "confidence": 0.9},
            "path-like field": {**PAPER_CONTEXT, "pdf_path": "notes.pdf"},
            "missing title": {"priority": "required"},
            "blank title": {**PAPER_CONTEXT, "paper_title": "   "},
            "title not text": {**PAPER_CONTEXT, "paper_title": 7},
            "missing priority": {"paper_title": "Neural Induction Proofs"},
            "unknown priority": {**PAPER_CONTEXT, "priority": "critical"},
            "priority not text": {**PAPER_CONTEXT, "priority": ["required"]},
            "reason not text": {**PAPER_CONTEXT, "reason": {"text": "x"}},
            "concepts not a list": {**PAPER_CONTEXT, "concepts": "induction"},
            "concept not text": {**PAPER_CONTEXT, "concepts": ["induction", 3]},
            "concept is a flag": {**PAPER_CONTEXT, "concepts": [True]},
            "too many concepts": {**PAPER_CONTEXT, "concepts": too_many},
            "title too long": {**PAPER_CONTEXT, "paper_title": "t" * 301},
            "reason too long": {**PAPER_CONTEXT, "reason": "r" * 1501},
            "concept too long": {**PAPER_CONTEXT, "concepts": ["c" * 121]},
            "control character": {**PAPER_CONTEXT, "reason": "see \x1b[31m red"},
            "unix path": {**PAPER_CONTEXT, "reason": "Notes are in /Users/me/notes/paper.md"},
            "volume path": {**PAPER_CONTEXT, "paper_title": "Draft on /Volumes/Drive/paper"},
            "file url": {**PAPER_CONTEXT, "concepts": ["file:///tmp/x.pdf"]},
            "home path": {**PAPER_CONTEXT, "paper_title": "See ~/papers/draft"},
            "windows path": {**PAPER_CONTEXT, "reason": "Saved at C:\\Users\\me\\paper.pdf"},
            "unc path": {**PAPER_CONTEXT, "reason": "Saved at \\\\server\\share\\paper.pdf"},
        }
        for name, context in cases.items():
            with self.subTest(case=name):
                with self.assertRaises(ValueError):
                    tracker.create_bridge_launch(
                        {"provider": "chatgpt", "topic": self.topic, "study_context": context}, "app"
                    )
        self.splice.assert_not_called()
        self.assertEqual(tracker.BRIDGE_LAUNCHES, {})
        self.assertEqual(tracker.BRIDGE_RESERVED_LAUNCHES, set())
        self.assertEqual(self.bridge_pdfs(), [])

    def test_limits_are_inclusive(self):
        prompt = self.launch_prompt({
            "paper_title": "t" * 300,
            "priority": "required",
            "reason": "r" * 1500,
            "concepts": ["c" * 118 + f"{index:02d}" for index in range(tracker.BRIDGE_STUDY_CONTEXT_MAX_CONCEPTS)],
        })
        self.assertIn("r" * 1500, prompt)
        self.assertIn("c" * 118 + "11", prompt)

    def test_context_is_only_for_course_section_launches(self):
        for topic in ({"kind": "concept", "concept": "Bayes rule"}, {"kind": "thread", "thread_id": "thread-1"}):
            with self.subTest(kind=topic["kind"]):
                with self.assertRaises(ValueError):
                    tracker.create_bridge_launch(
                        {"provider": "claude", "topic": topic, "study_context": PAPER_CONTEXT}, "extension"
                    )
        self.splice.assert_not_called()
        self.assertEqual(tracker.BRIDGE_LAUNCHES, {})


    def test_in_app_handoff_context_is_sanitized_and_included(self):
        # The app sends display-only recommendation fields too; they are dropped.
        sent = {**PAPER_CONTEXT, "confidence": 0.9, "study_order": 2, "reason": "  Layer \n induction. "}
        cleaned = tracker.paper_study_context(sent)
        self.assertEqual(set(cleaned), tracker.BRIDGE_STUDY_CONTEXT_FIELDS)
        self.assertEqual(cleaned["reason"], "Layer induction.")
        result = tracker.prepare_study_handoff("cs-test", 5, section_ids=["cs-test-3"], study_context=cleaned)
        prompt = result["portable_prompt"]
        self.assertIn("- Target paper: Neural Induction Proofs", prompt)
        self.assertIn("reason: Layer induction.", prompt)
        self.assertIn("Priority: required", prompt)
        self.assertNotIn("0.9", prompt)
        self.assertIsNone(tracker.paper_study_context(None))
        self.assertIsNone(tracker.paper_study_context({"confidence": 0.9}))
        for bad in (
            "not an object",
            {**PAPER_CONTEXT, "reason": "Notes at /Users/me/notes.md"},
            {**PAPER_CONTEXT, "priority": "critical"},
            {**PAPER_CONTEXT, "paper_title": "t" * 301},
            {**PAPER_CONTEXT, "concepts": ["see \x07 bell"]},
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    tracker.paper_study_context(bad)

    def test_assignment_has_one_depth_goal_and_no_redundant_section_depth(self):
        plain = tracker.prepare_study_handoff("cs-test", 5, section_ids=["cs-test-3"])["portable_prompt"]
        self.assertEqual(plain.count("- Goal:"), 1)
        self.assertNotIn("Teaching depth:", plain)
        self.assertNotIn("Progress-aware handling", plain)
        self.assertNotIn("Paper context", plain)

class LaunchPdfLifecycleTests(BridgeTestBase):
    """Only launch-generated PDFs are ever deleted, and none is made over the limit."""

    sections = {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-3"]}

    def launch(self):
        return tracker.create_bridge_launch({"provider": "chatgpt", "topic": self.sections}, "extension")["id"]

    def launch_pdfs(self):
        return [name for name in self.bridge_pdfs() if name != self.protected["referenced"].name]

    def setUp(self):
        super().setUp()
        # Material the bridge must never delete, all far older than any launch.
        tracker.HANDOFF_DIR.mkdir(parents=True, exist_ok=True)
        imported = tracker.MATERIALS_DIR / "courses" / "cs-test" / "source.pdf"
        imported.parent.mkdir(parents=True, exist_ok=True)
        self.protected = {
            "legacy": tracker.HANDOFF_DIR / "20261201-120000-cs-test-pages-11-15.pdf",
            "referenced": tracker.HANDOFF_DIR / "bridge-0123456789ab-from-an-old-handoff.pdf",
            "imported": imported,
        }
        handoff = tracker.HANDOFF_DIR / "20261201-120000-cs-test-study.md"
        handoff.write_text(f"Excerpt: {self.protected['referenced'].name}\n", encoding="utf-8")
        old = time.time() - 10 * tracker.BRIDGE_PDF_ORPHAN_AGE_SECONDS
        for path in self.protected.values():
            path.write_bytes(b"%PDF-1.4\n% keep\n")
            os.utime(path, (old, old))
        self.protected["handoff"] = handoff

    def assert_protected_kept(self):
        for name, path in self.protected.items():
            with self.subTest(kept=name):
                self.assertTrue(path.exists())

    def test_limit_is_checked_before_any_pdf_is_made(self):
        with mock.patch.object(tracker, "BRIDGE_MAX_LIVE_LAUNCHES", 2):
            self.launch()
            self.launch()
            with self.assertRaises(tracker.BridgeError) as limited:
                self.launch()
            self.assertEqual(limited.exception.status, 429)
            self.assertEqual(self.splice.call_count, 2)
            self.assertEqual(len(self.launch_pdfs()), 2)
            self.assertEqual(tracker.BRIDGE_RESERVED_LAUNCHES, set())
            # Expired launches give back their slots (and PDFs) before the check.
            self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS
            self.launch()
        self.assertEqual(len(self.launch_pdfs()), 1)
        self.assert_protected_kept()

    def test_launches_still_being_prepared_count_toward_the_limit(self):
        entered, release = threading.Event(), threading.Event()

        def slow_splice(course, selected, destination):
            entered.set()
            release.wait(10)
            return fake_splice(course, selected, destination)

        self.splice.side_effect = slow_splice
        created = []
        with mock.patch.object(tracker, "BRIDGE_MAX_LIVE_LAUNCHES", 1):
            worker = threading.Thread(target=lambda: created.append(self.launch()))
            worker.start()
            try:
                self.assertTrue(entered.wait(10))
                with self.assertRaises(tracker.BridgeError) as limited:
                    self.launch()
                self.assertEqual(limited.exception.status, 429)
            finally:
                release.set()
                worker.join(10)
        self.assertEqual(self.splice.call_count, 1)
        self.assertEqual(list(tracker.BRIDGE_LAUNCHES), created)
        self.assertEqual(tracker.BRIDGE_RESERVED_LAUNCHES, set())

    def test_revoking_during_preparation_deletes_only_the_new_pdf(self):
        self.pair()
        made, release = threading.Event(), threading.Event()

        def slow_splice(course, selected, destination):
            result = fake_splice(course, selected, destination)
            made.set()
            release.wait(10)
            return result

        self.splice.side_effect = slow_splice
        errors = []

        def run():
            try:
                self.launch()
            except tracker.BridgeError as error:
                errors.append(error.status)

        worker = threading.Thread(target=run)
        worker.start()
        try:
            self.assertTrue(made.wait(10))
            self.assertEqual(len(self.launch_pdfs()), 1)
            tracker.revoke_bridge_pairing()
        finally:
            release.set()
            worker.join(10)
        self.assertEqual(errors, [409])
        self.assertEqual(tracker.BRIDGE_LAUNCHES, {})
        self.assertEqual(tracker.BRIDGE_RESERVED_LAUNCHES, set())
        self.assertEqual(self.launch_pdfs(), [])
        self.assert_protected_kept()

    def test_unexpected_failure_after_the_pdf_deletes_it_and_frees_the_slot(self):
        with mock.patch.object(tracker, "register_bridge_launch", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                self.launch()
        self.assertEqual(self.splice.call_count, 1)
        self.assertEqual(self.launch_pdfs(), [])
        self.assertEqual(tracker.BRIDGE_RESERVED_LAUNCHES, set())
        self.assert_protected_kept()

    def test_expiry_deletes_launch_pdfs_on_lookup_and_purge(self):
        looked_up = self.launch()
        self.launch()
        self.assertEqual(len(self.launch_pdfs()), 2)
        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS
        with self.assertRaises(tracker.BridgeError) as expired:
            tracker.claim_bridge_launch(looked_up)
        self.assertEqual(expired.exception.status, 410)
        self.assertEqual(len(self.launch_pdfs()), 1)
        tracker.purge_bridge_launches()  # What the expiry timer and status polls run.
        self.assertEqual(self.launch_pdfs(), [])
        self.assertEqual(tracker.BRIDGE_LAUNCHES, {})
        self.assert_protected_kept()

    def test_revoking_and_repairing_delete_launch_pdfs(self):
        self.pair()
        self.launch()
        self.launch()
        tracker.revoke_bridge_pairing()
        self.assertEqual(self.launch_pdfs(), [])
        self.launch()
        self.pair()  # Pairing again drops existing launches too.
        self.assertEqual(self.launch_pdfs(), [])
        self.assert_protected_kept()

    def test_failed_report_keeps_the_pdf_for_a_retry_until_expiry(self):
        launch_id = self.launch()
        claim = tracker.claim_bridge_launch(launch_id)["claim_token"]
        tracker.report_bridge_launch_result(launch_id, claim, {"ok": False, "error": "Composer not found"})
        path, _ = tracker.bridge_launch_pdf(launch_id, claim)
        self.assertTrue(path.exists())
        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS
        tracker.purge_bridge_launches()
        self.assertFalse(path.exists())

    def test_tampered_pdf_paths_are_never_deleted(self):
        first, second, third, fourth = (self.launch() for _ in range(4))
        first_pdf = tracker.BRIDGE_LAUNCHES[first]["pdf_path"]
        tracker.BRIDGE_LAUNCHES[first]["pdf_path"] = str(self.protected["legacy"])
        tracker.BRIDGE_LAUNCHES[second]["pdf_path"] = first_pdf  # Another launch's PDF.
        tracker.BRIDGE_LAUNCHES[third]["pdf_path"] = str(self.protected["imported"])
        tracker.BRIDGE_LAUNCHES[fourth]["pdf_path"] = str(self.protected["referenced"])
        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS
        tracker.purge_bridge_launches()
        self.assertTrue(Path(first_pdf).exists())
        self.assert_protected_kept()
        self.assertFalse(tracker.remove_bridge_pdf_file(self.protected["referenced"]))

    def test_startup_sweep_removes_only_old_orphaned_launch_pdfs(self):
        old = time.time() - tracker.BRIDGE_PDF_ORPHAN_AGE_SECONDS - 5
        orphan = tracker.HANDOFF_DIR / "bridge-aaaaaaaaaaaa-cs-test-pages-1-5.pdf"
        partial = tracker.HANDOFF_DIR / "bridge-bbbbbbbbbbbb-cs-test-pages-1-5.partial.pdf"
        young = tracker.HANDOFF_DIR / "bridge-cccccccccccc-cs-test-pages-6-10.pdf"
        for path in (orphan, partial, young):
            path.write_bytes(b"%PDF-1.4\n")
        for path in (orphan, partial):
            os.utime(path, (old, old))
        link = tracker.HANDOFF_DIR / "bridge-dddddddddddd-link.pdf"
        link.symlink_to(self.protected["imported"])
        os.utime(link, (old, old), follow_symlinks=False)
        self.assertEqual(tracker.sweep_orphaned_bridge_pdfs(), 2)
        self.assertFalse(orphan.exists())
        self.assertFalse(partial.exists())
        self.assertTrue(young.exists())
        self.assertTrue(link.is_symlink())
        self.assert_protected_kept()

    def test_every_launch_schedules_its_expiry(self):
        self.launch()
        tracker.create_bridge_launch({"provider": "claude", "topic": {"kind": "concept", "concept": "Bayes rule"}}, "app")
        self.assertEqual(self.purge_timer.call_count, 2)


class ExpiryTimerTests(unittest.TestCase):
    def test_expiry_timer_is_a_daemon_running_the_purge(self):
        with mock.patch.object(tracker.threading, "Timer") as timer:
            tracker.schedule_bridge_launch_purge()
        timer.assert_called_once_with(tracker.BRIDGE_LAUNCH_TTL_SECONDS + 1, tracker.purge_bridge_launches)
        self.assertTrue(timer.return_value.daemon)
        timer.return_value.start.assert_called_once_with()


class ServeStartupTests(BridgeTestBase):
    def test_serve_sweeps_orphaned_launch_pdfs_now_and_later(self):
        server = mock.MagicMock()
        server.server_address = ("127.0.0.1", 8765)
        server.serve_forever.side_effect = KeyboardInterrupt
        with mock.patch.object(tracker, "ThreadingHTTPServer", return_value=server), \
                mock.patch.object(tracker, "sweep_orphaned_bridge_pdfs") as sweep, \
                mock.patch.object(tracker.threading, "Timer") as timer, \
                mock.patch("builtins.print"):
            tracker.serve("127.0.0.1", 8765, False)
        sweep.assert_called_once_with()
        timer.assert_called_once_with(tracker.BRIDGE_PDF_ORPHAN_AGE_SECONDS + 1, sweep)
        timer.return_value.start.assert_called_once_with()
        server.server_close.assert_called_once_with()


class BridgeHttpTests(BridgeTestBase):
    def setUp(self):
        super().setUp()
        self.server = tracker.ThreadingHTTPServer(("127.0.0.1", 0), tracker.CoursepathHandler)
        self.port = self.server.server_address[1]
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join(timeout=2)
        super().tearDown()

    def request(self, method, path, body=None, headers=None, host=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        merged = {"Host": host or f"127.0.0.1:{self.port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            merged["Content-Type"] = "application/json"
        connection.request(method, path, body=data, headers=merged)
        response = connection.getresponse()
        raw = response.read()
        result_headers = {key.lower(): value for key, value in response.getheaders()}
        connection.close()
        parsed = None
        if result_headers.get("content-type", "").startswith("application/json"):
            parsed = json.loads(raw.decode("utf-8"))
        return response.status, result_headers, parsed if parsed is not None else raw

    def extension_headers(self, token, origin=EXTENSION_ORIGIN, **extra):
        return {"Origin": origin, "Authorization": f"Bearer {token}", **extra}

    def http_pair(self):
        status, _, created = self.request("POST", "/api/bridge/pairing/code", body={})
        self.assertEqual(status, 201)
        status, headers, paired = self.request(
            "POST", "/api/bridge/pair", body={"code": created["code"]}, headers={"Origin": EXTENSION_ORIGIN}
        )
        self.assertEqual(status, 201)
        self.assertEqual(headers.get("access-control-allow-origin"), EXTENSION_ORIGIN)
        return paired["token"]

    def test_progress_undo_respects_other_writes(self):
        path = "/api/courses/cs-test/sections/cs-test-3"
        undo = {"status": "unstarted", "expected_status": "studying"}
        self.request("POST", path, body={"status": "studying"})
        status, _, result = self.request("POST", path, body=undo)
        self.assertEqual(status, 200)
        self.assertEqual(result["section"]["status"], "unstarted")
        self.request("POST", path, body={"status": "covered"})
        status, _, _ = self.request("POST", path, body=undo)
        self.assertEqual(status, 409)
        self.assertEqual(tracker.read_state()["courses"][0]["sections"][2]["status"], "covered")

    def test_state_poll_skips_unchanged_library(self):
        _, _, state = self.request("GET", "/api/state")
        token = state["file_token"]
        self.assertTrue(token)
        _, _, response = self.request("GET", "/api/state?since=" + token)
        self.assertEqual(response, {"unchanged": True})
        _, _, response = self.request("GET", "/api/state?since=stale")
        self.assertEqual(response["courses"], state["courses"])
        self.assertEqual(response["file_token"], token)

    def test_existing_get_endpoints_reject_bad_host_but_serve_app(self):
        status, _, state = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertIn("bridge_conversations", state)
        status, _, _ = self.request("GET", "/api/state", host=f"localhost:{self.port}")
        self.assertEqual(status, 200)
        for host in (f"evil.example:{self.port}", "127.0.0.1:1", f"127.0.0.1.evil.example:{self.port}",
                     f"evil@127.0.0.1:{self.port}", "127.0.0.1"):
            with self.subTest(host=host):
                status, _, _ = self.request("GET", "/api/state", host=host)
                self.assertEqual(status, 403)
        status, _, _ = self.request("GET", "/", host=f"rebind.example:{self.port}")
        self.assertEqual(status, 403)
        status, _, _ = self.request("GET", "/api/state", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 403)

    def test_handoff_route_traversal_is_forbidden(self):
        (self.root / "outside.pdf").write_bytes(b"%PDF-1.4\n")
        status, _, _ = self.request("GET", "/api/handoffs/..%2F..%2Foutside.pdf")
        self.assertEqual(status, 403)

    def test_pairing_code_routes_are_app_only(self):
        token = self.http_pair()
        for headers in (
            {"Origin": EXTENSION_ORIGIN},
            self.extension_headers(token),
            {"Origin": "https://malicious.example"},
            {"Sec-Fetch-Site": "cross-site"},
        ):
            with self.subTest(headers=headers):
                status, _, _ = self.request("POST", "/api/bridge/pairing/code", body={}, headers=headers)
                self.assertEqual(status, 403)
        status, _, _ = self.request("POST", "/api/bridge/pairing/code", body={}, host=f"evil.example:{self.port}")
        self.assertEqual(status, 403)
        status, _, _ = self.request("POST", "/api/bridge/pairing/revoke", body={}, headers=self.extension_headers(token))
        self.assertEqual(status, 403)
        status, _, pairing = self.request("GET", "/api/bridge/pairing")
        self.assertTrue(pairing["paired"])
        self.assertEqual(pairing["origin"], EXTENSION_ORIGIN)

    def test_extension_auth_rejects_wrong_token_origin_and_host(self):
        token = self.http_pair()
        status, headers, payload = self.request("GET", "/api/bridge/status", headers=self.extension_headers(token))
        self.assertEqual(status, 200)
        self.assertTrue(payload["paired"])
        self.assertEqual(headers.get("access-control-allow-origin"), EXTENSION_ORIGIN)
        cases = [
            (self.extension_headers("A" * 43), None, 401),
            ({"Origin": EXTENSION_ORIGIN}, None, 401),
            (self.extension_headers(token, origin=OTHER_EXTENSION_ORIGIN), None, 403),
            ({"Authorization": f"Bearer {token}"}, None, 403),
            (self.extension_headers(token, origin="https://chatgpt.com"), None, 403),
            (self.extension_headers(token), f"evil.example:{self.port}", 403),
            (self.extension_headers(token), f"localhost:{self.port + 1}", 403),
        ]
        for headers_case, host, expected in cases:
            with self.subTest(headers=headers_case, host=host):
                status, response_headers, _ = self.request("GET", "/api/bridge/status", headers=headers_case, host=host)
                self.assertEqual(status, expected)
                self.assertNotEqual(response_headers.get("access-control-allow-origin"), "*")

    def test_preflight_only_for_paired_origin(self):
        token = self.http_pair()
        self.assertTrue(token)
        status, headers, _ = self.request("OPTIONS", "/api/bridge/status", headers={"Origin": EXTENSION_ORIGIN})
        self.assertEqual(status, 204)
        self.assertEqual(headers.get("access-control-allow-origin"), EXTENSION_ORIGIN)
        status, headers, _ = self.request("OPTIONS", "/api/bridge/status", headers={"Origin": OTHER_EXTENSION_ORIGIN})
        self.assertEqual(status, 403)
        self.assertNotIn("access-control-allow-origin", headers)

    def test_revoked_token_stops_working(self):
        token = self.http_pair()
        status, _, _ = self.request("POST", "/api/bridge/pairing/revoke", body={})
        self.assertEqual(status, 200)
        status, _, _ = self.request("GET", "/api/bridge/status", headers=self.extension_headers(token))
        self.assertEqual(status, 401)

    def test_mobile_url_added_manually_from_app(self):
        status, _, payload = self.request(
            "POST",
            "/api/bridge/conversations",
            body={
                "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-2"]},
                "url": f"https://claude.ai/chat/{CLAUDE_ID}?from=ios",
                "purpose": "Started on my phone",
            },
        )
        self.assertEqual(status, 201)
        conversation = payload["conversation"]
        self.assertEqual(conversation["source"], "manual")
        self.assertEqual(conversation["url"], f"https://claude.ai/chat/{CLAUDE_ID}")
        status, _, again = self.request(
            "POST",
            "/api/bridge/conversations",
            body={
                "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-2"]},
                "url": f"https://claude.ai/chat/{CLAUDE_ID}",
            },
        )
        self.assertEqual(status, 200)
        self.assertFalse(again["created"])
        status, _, updated = self.request(
            "POST", f"/api/bridge/conversations/{conversation['id']}",
            body={"title": "Phone recursion chat", "archived": True, "opened": True},
        )
        self.assertEqual(status, 200)
        self.assertTrue(updated["conversation"]["archived"])
        status, _, _ = self.request(
            "POST", "/api/bridge/conversations",
            body={"topic": {"kind": "concept", "concept": "x y"}, "url": "https://evil.example/c/1"},
        )
        self.assertEqual(status, 400)
        status, _, _ = self.request("POST", f"/api/bridge/conversations/{conversation['id']}/unlink", body={})
        self.assertEqual(status, 200)
        self.assertEqual(tracker.read_state()["bridge_conversations"], [])
        self.assertEqual(self.statuses()["cs-test-2"], "covered")

    def test_cross_site_page_cannot_add_conversation(self):
        status, _, _ = self.request(
            "POST", "/api/bridge/conversations",
            body={"topic": {"kind": "concept", "concept": "x y"}, "url": f"https://claude.ai/chat/{CLAUDE_ID}"},
            headers={"Origin": "https://malicious.example"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(tracker.read_state()["bridge_conversations"], [])

    def test_full_extension_launch_flow(self):
        token = self.http_pair()
        status, _, created = self.request(
            "POST", "/api/bridge/launches",
            body={"provider": "chatgpt", "topic": {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]}},
        )
        self.assertEqual(status, 201)
        self.assertEqual(created["launch"]["created_by"], "app")
        launch_id = created["launch"]["id"]
        status, _, topics = self.request("GET", "/api/bridge/topics", headers=self.extension_headers(token))
        self.assertEqual(status, 200)
        self.assertIn("sections:cs-test:cs-test-4", {item["topic_key"] for item in topics["topics"]})
        self.assertNotIn(TRANSCRIPT_MARKER, json.dumps(topics))
        status, _, pending = self.request("GET", "/api/bridge/status", headers=self.extension_headers(token))
        self.assertEqual([item["id"] for item in pending["pending_launches"]], [launch_id])

        status, _, _ = self.request("GET", f"/api/bridge/launches/{launch_id}/data", headers=self.extension_headers(token))
        self.assertEqual(status, 403)
        status, _, claimed = self.request(
            "POST", f"/api/bridge/launches/{launch_id}/claim", body={}, headers=self.extension_headers(token)
        )
        self.assertEqual(status, 201)
        claim_headers = self.extension_headers(token, **{tracker.BRIDGE_CLAIM_HEADER: claimed["claim_token"]})
        status, _, _ = self.request(
            "POST", f"/api/bridge/launches/{launch_id}/claim", body={}, headers=self.extension_headers(token)
        )
        self.assertEqual(status, 409)
        status, _, data = self.request("GET", f"/api/bridge/launches/{launch_id}/data", headers=claim_headers)
        self.assertEqual(status, 200)
        self.assertIn("PDF pages 16–20", data["prompt"])
        status, headers, pdf = self.request("GET", f"/api/bridge/launches/{launch_id}/pdf", headers=claim_headers)
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "application/pdf")
        self.assertTrue(pdf.startswith(b"%PDF-"))
        status, _, _ = self.request(
            "GET", f"/api/bridge/launches/{launch_id}/pdf",
            headers=self.extension_headers(token, origin=OTHER_EXTENSION_ORIGIN,
                                           **{tracker.BRIDGE_CLAIM_HEADER: claimed["claim_token"]}),
        )
        self.assertEqual(status, 403)
        # Claiming and preparing the launch left progress alone.
        self.assertEqual(self.statuses()["cs-test-4"], "unstarted")
        status, _, result = self.request(
            "POST", f"/api/bridge/launches/{launch_id}/result",
            body={"ok": True, "url": f"https://chatgpt.com/c/{CHATGPT_ID}"}, headers=claim_headers,
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["conversation"]["source"], "auto")
        self.assertEqual(result["studying_section_ids"], ["cs-test-4"])
        self.assertEqual(self.statuses()["cs-test-4"], "studying")
        self.assertEqual(self.statuses()["cs-test-1"], "mastered")

        self.clock[0] += tracker.BRIDGE_LAUNCH_TTL_SECONDS + 1
        status, _, _ = self.request("GET", f"/api/bridge/launches/{launch_id}/data", headers=claim_headers)
        self.assertEqual(status, 410)

    def test_app_launch_with_paper_context_reaches_the_extension_prompt(self):
        token = self.http_pair()
        topic = {"kind": "sections", "course_id": "cs-test", "section_ids": ["cs-test-4"]}
        status, _, created = self.request(
            "POST", "/api/bridge/launches",
            body={"provider": "claude", "topic": topic, "study_context": PAPER_CONTEXT},
        )
        self.assertEqual(status, 201)
        launch_id = created["launch"]["id"]
        status, _, claimed = self.request(
            "POST", f"/api/bridge/launches/{launch_id}/claim", body={}, headers=self.extension_headers(token)
        )
        self.assertEqual(status, 201)
        claim_headers = self.extension_headers(token, **{tracker.BRIDGE_CLAIM_HEADER: claimed["claim_token"]})
        status, _, data = self.request("GET", f"/api/bridge/launches/{launch_id}/data", headers=claim_headers)
        self.assertEqual(status, 200)
        self.assertIn("- Target paper: Neural Induction Proofs", data["prompt"])
        self.assertIn("Priority: required", data["prompt"])
        for context, message in (
            ({**PAPER_CONTEXT, "reason": "Notes at /Users/me/x.md"}, "local file paths"),
            ({**PAPER_CONTEXT, "paper_title": "t" * 301}, "too long"),
            ({**PAPER_CONTEXT, "concepts": [1]}, "must be text"),
            ({**PAPER_CONTEXT, "extra": "x"}, "Unsupported study_context field"),
        ):
            with self.subTest(message=message):
                status, _, rejected = self.request(
                    "POST", "/api/bridge/launches",
                    body={"provider": "claude", "topic": topic, "study_context": context},
                )
                self.assertEqual(status, 400)
                self.assertIn(message, rejected["error"])
        self.assertEqual(len(tracker.BRIDGE_LAUNCHES), 1)

    def test_in_app_handoff_route_sanitizes_paper_context(self):
        body = {"course_id": "cs-test", "pages": 5, "section_ids": ["cs-test-3"],
                "study_context": {**PAPER_CONTEXT, "confidence": 0.8, "study_order": 1}}
        status, _, result = self.request("POST", "/api/sessions/prepare", body=body)
        self.assertEqual(status, 201)
        self.assertIn("- Target paper: Neural Induction Proofs", result["portable_prompt"])
        body["study_context"] = {**PAPER_CONTEXT, "reason": "Saved in /Users/me/notes.md"}
        status, _, rejected = self.request("POST", "/api/sessions/prepare", body=body)
        self.assertEqual(status, 400)
        self.assertIn("local file paths", rejected["error"])

    def test_authenticated_extension_requests_are_its_heartbeat(self):
        status, _, pairing = self.request("GET", "/api/bridge/pairing")
        self.assertFalse(pairing["active"])
        self.assertIsNone(pairing["last_seen_at"])
        token = self.http_pair()
        status, _, pairing = self.request("GET", "/api/bridge/pairing")
        self.assertTrue(pairing["active"])  # Pairing itself is contact.
        self.clock[0] += tracker.BRIDGE_ACTIVE_WINDOW_SECONDS + 1
        status, _, pairing = self.request("GET", "/api/bridge/pairing")
        self.assertTrue(pairing["paired"])
        self.assertFalse(pairing["active"])
        self.assertEqual(pairing["last_seen_seconds"], tracker.BRIDGE_ACTIVE_WINDOW_SECONDS + 1)
        # A request that fails authentication is not a heartbeat.
        status, _, _ = self.request("GET", "/api/bridge/status", headers=self.extension_headers("A" * 43))
        self.assertEqual(status, 401)
        status, _, pairing = self.request("GET", "/api/bridge/pairing")
        self.assertFalse(pairing["active"])
        # The extension's regular status poll is.
        status, _, _ = self.request("GET", "/api/bridge/status", headers=self.extension_headers(token))
        self.assertEqual(status, 200)
        status, _, pairing = self.request("GET", "/api/bridge/pairing")
        self.assertTrue(pairing["active"])
        self.assertEqual(pairing["last_seen_seconds"], 0)
        self.assertIsNotNone(pairing["last_seen_at"])
        self.assertEqual(pairing["active_window_seconds"], tracker.BRIDGE_ACTIVE_WINDOW_SECONDS)
        # Revoking forgets it.
        status, _, pairing = self.request("POST", "/api/bridge/pairing/revoke", body={})
        self.assertFalse(pairing["active"])
        self.assertIsNone(pairing["last_seen_at"])

    def test_oversized_bridge_body_is_rejected(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        connection.putrequest("POST", "/api/bridge/conversations", skip_host=True)
        connection.putheader("Host", f"127.0.0.1:{self.port}")
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", str(tracker.BRIDGE_MAX_BODY_BYTES + 1))
        connection.endheaders()
        response = connection.getresponse()
        self.assertEqual(response.status, 413)
        response.read()
        connection.close()


if __name__ == "__main__":
    unittest.main()
