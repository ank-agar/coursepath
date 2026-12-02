#!/usr/bin/env python3
"""Local course-progress service and CLI for Coursepath."""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import signal
import shutil
import statistics
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
import webbrowser
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


ROOT = Path(
    os.environ.get(
        "COURSEPATH_PROJECT_ROOT",
        Path(__file__).resolve().parent if "__file__" in globals() else Path.cwd(),
    )
).resolve()
DATA_DIR = ROOT / "data"
STATE_DIR = Path(os.environ.get("COURSEPATH_STATE_DIR", DATA_DIR)).expanduser().resolve()
MATERIALS_DIR = Path(os.environ.get("COURSEPATH_MATERIALS_DIR", DATA_DIR)).expanduser().resolve()
STATE_PATH = STATE_DIR / "state.json"
STATIC_DIR = ROOT / "static"
HANDOFF_DIR = Path(
    os.environ.get(
        "COURSEPATH_HANDOFF_DIR",
        STATE_DIR / "handoffs" if "COURSEPATH_STATE_DIR" in os.environ else ROOT / "handoffs",
    )
).expanduser().resolve()
BACKUP_DIR = STATE_DIR / "backups"
LOCK = threading.RLock()
PROCESS_LOCK = threading.RLock()
ACTIVE_PROCESSES: dict[str, subprocess.Popen[str]] = {}
CANCELLED_TURNS: set[str] = set()
VALID_STATUSES = {"unstarted", "studying", "covered", "mastered"}
RUNTIME_VERSION = 34

TEACHING_FEATURES = {
    "foundations": "Teach from the conceptual basics upward so nothing feels like a leap. Briefly review relevant material Coursepath shows the learner has already covered or mastered, then use it as the base for what comes next.",
    "interactive_mcq": "Use interactive multiple-choice checks that Coursepath can render as clickable choices.",
    "frequent_checks": "Insert comprehension checks frequently, using multiple-choice unless the learner explicitly requests open-ended questions.",
    "diagrams": "Create diagrams (e.g. Mermaid) to explain things that would benefit from a diagram or visual.",
    "analogies": "Use analogies sometimes to explain concepts.",
    "section_checks": "End each substantial section with a few questions that test the learner's level of understanding.",
}


def default_teaching_style() -> dict[str, Any]:
    return {
        "preset": "my-learning-style",
        "features": {feature: True for feature in TEACHING_FEATURES},
        "custom": "",
    }


def normalize_teaching_style(value: Any) -> dict[str, Any]:
    raw = value if isinstance(value, dict) else {}
    raw_features = raw.get("features") if isinstance(raw.get("features"), dict) else {}
    return {
        "preset": str(raw.get("preset") or "custom")[:80],
        "features": {
            feature: bool(raw_features.get(feature, False)) for feature in TEACHING_FEATURES
        },
        "custom": str(raw.get("custom") or "").strip()[:4000],
    }


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def empty_state() -> dict[str, Any]:
    return {
        "version": 1,
        "revision": 0,
        "courses": [],
        "papers": [],
        "sessions": [],
        "threads": [],
        "updated_at": None,
    }


def inferred_study_thread_title(state: dict[str, Any], chat_thread: dict[str, Any]) -> str | None:
    course_id = chat_thread.get("course_id")
    section_ids = [str(item) for item in chat_thread.get("assigned_section_ids", [])]
    if not course_id or not section_ids:
        return None
    course = next((item for item in state.get("courses", []) if item.get("id") == course_id), None)
    if not course:
        return None
    code = str(course.get("code") or course_id)
    if chat_thread.get("title") not in {"Study chat", f"{code} study"}:
        return None
    sections_by_id = {str(section.get("id")): section for section in course.get("sections", [])}
    sections = [sections_by_id[section_id] for section_id in section_ids if section_id in sections_by_id]
    if len(sections) != len(section_ids):
        return None
    lecture_numbers: list[int] = []
    for section in sections:
        match = re.match(r"\s*(?:lecture|lec\.?)\s*[#-]?\s*(\d+)", str(section.get("title", "")), re.IGNORECASE)
        if not match:
            lecture_numbers = []
            break
        lecture_numbers.append(int(match.group(1)))
    if lecture_numbers:
        ordered = sorted(lecture_numbers)
        if len(ordered) == 1:
            return f"{code} · Lecture {ordered[0]}"
        if all(value == ordered[index - 1] + 1 for index, value in enumerate(ordered[1:], start=1)):
            return f"{code} · Lectures {ordered[0]}–{ordered[-1]}"
    starts = [int(section["start_page"]) for section in sections if section.get("start_page") is not None]
    ends = [int(section["end_page"]) for section in sections if section.get("end_page") is not None]
    if len(starts) != len(sections) or len(ends) != len(sections):
        return None
    start, end = min(starts), max(ends)
    return f"{code} · p{start}" if start == end else f"{code} · p{start}–{end}"


def ensure_layout() -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    MATERIALS_DIR.mkdir(parents=True, exist_ok=True)
    (MATERIALS_DIR / "courses").mkdir(exist_ok=True)
    (MATERIALS_DIR / "papers").mkdir(exist_ok=True)
    HANDOFF_DIR.mkdir(exist_ok=True)
    if not STATE_PATH.exists():
        write_state(empty_state())


def read_state() -> dict[str, Any]:
    ensure_layout_without_state_recursion()
    with LOCK:
        if not STATE_PATH.exists():
            return empty_state()
        state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        rebase_handoff_references(state)
        state.setdefault("revision", 0)
        state.setdefault("threads", [])
        for chat_thread in state["threads"]:
            chat_thread.setdefault("teaching_style", default_teaching_style())
            chat_thread.setdefault("teaching_style_revision", 1)
            chat_thread.setdefault("applied_teaching_style_revision", 1)
            chat_thread.setdefault("active_turn_id", None)
            chat_thread.setdefault("archived", False)
            chat_thread.setdefault("assigned_section_ids", [])
            chat_thread.setdefault("streaming_response", None)
            chat_thread.setdefault("activity", None)
            chat_thread.setdefault("turn_started_at", None)
            inferred_title = inferred_study_thread_title(state, chat_thread)
            if inferred_title:
                chat_thread["title"] = inferred_title
        return state


def rebase_handoff_text(value: Any) -> Any:
    if not isinstance(value, str) or "/handoffs/" not in value:
        return value

    def replacement(match: re.Match[str]) -> str:
        destination = HANDOFF_DIR / match.group("name")
        return str(destination) if destination.exists() else match.group("path")

    return re.sub(
        r"(?P<path>/[^`\n]*?/handoffs/(?P<name>[^/`\n]+\.md))",
        replacement,
        value,
    )


def rebase_handoff_references(state: dict[str, Any]) -> None:
    """Make saved handoff links portable when the progress folder moves."""
    for paper in state.get("papers", []):
        for field in ("handoff_path", "prompt"):
            if field in paper:
                paper[field] = rebase_handoff_text(paper[field])
    for chat_thread in state.get("threads", []):
        for message in chat_thread.get("messages", []):
            if "text" in message:
                message["text"] = rebase_handoff_text(message["text"])


def ensure_layout_without_state_recursion() -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    MATERIALS_DIR.mkdir(parents=True, exist_ok=True)
    (MATERIALS_DIR / "courses").mkdir(exist_ok=True)
    (MATERIALS_DIR / "papers").mkdir(exist_ok=True)
    HANDOFF_DIR.mkdir(exist_ok=True)


def write_state(state: dict[str, Any]) -> None:
    ensure_layout_without_state_recursion()
    with LOCK:
        disk_revision = 0
        if STATE_PATH.exists():
            try:
                disk_revision = int(json.loads(STATE_PATH.read_text(encoding="utf-8")).get("revision", 0))
            except (OSError, ValueError, json.JSONDecodeError):
                disk_revision = 0
        state["revision"] = max(int(state.get("revision", 0)), disk_revision) + 1
        state["updated_at"] = now_iso()
        temporary = STATE_PATH.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(state, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(temporary, STATE_PATH)


def create_daily_state_backup() -> None:
    if not STATE_PATH.exists():
        return
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    destination = BACKUP_DIR / f"state-{datetime.now().strftime('%Y-%m-%d')}.json"
    if not destination.exists():
        shutil.copy2(STATE_PATH, destination)


def resolve_material_path(source_path: str) -> Path:
    """Resolve new material-relative paths and legacy project-relative paths."""
    path = Path(source_path).expanduser()
    if path.is_absolute():
        return path.resolve()
    material_relative = Path(*path.parts[1:]) if path.parts and path.parts[0] == "data" else path
    material_candidate = (MATERIALS_DIR / material_relative).resolve()
    if material_candidate.exists():
        return material_candidate
    legacy_candidate = (ROOT / path).resolve()
    return legacy_candidate if legacy_candidate.exists() else material_candidate


def storage_summary() -> dict[str, str]:
    return {
        "state_directory": str(STATE_DIR),
        "materials_directory": str(MATERIALS_DIR),
        "handoff_directory": str(HANDOFF_DIR),
    }


def slugify(value: str, fallback: str = "course") -> str:
    value = value.strip().lower()
    value = re.sub(r"[^a-z0-9]+", "-", value).strip("-")
    return value or fallback


def unique_id(base: str, existing: set[str]) -> str:
    if base not in existing:
        return base
    counter = 2
    while f"{base}-{counter}" in existing:
        counter += 1
    return f"{base}-{counter}"


def run_pdf_tool(command: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def pdf_page_count(pdf_path: Path) -> int:
    if not shutil.which("pdfinfo"):
        raise RuntimeError("pdfinfo is required. Install Poppler with: brew install poppler")
    result = run_pdf_tool(["pdfinfo", str(pdf_path)])
    match = re.search(r"^Pages:\s+(\d+)\s*$", result.stdout, flags=re.MULTILINE)
    if not match:
        raise RuntimeError("Could not determine the PDF page count")
    return int(match.group(1))


def validate_pdf_bytes(body: bytes) -> None:
    if not body.lstrip().startswith(b"%PDF-"):
        raise ValueError("That file is not an actual PDF. Download the PDF itself, then try again.")


def pdf_title(pdf_path: Path) -> str:
    try:
        result = run_pdf_tool(["pdfinfo", str(pdf_path)])
    except (RuntimeError, subprocess.CalledProcessError):
        return ""
    match = re.search(r"^Title:\s*(.+?)\s*$", result.stdout, flags=re.MULTILINE)
    return match.group(1).strip() if match else ""


def extract_pdf_pages(pdf_path: Path, pages_dir: Path, page_count: int) -> dict[str, Any]:
    if not shutil.which("pdftotext"):
        raise RuntimeError("pdftotext is required. Install Poppler with: brew install poppler")
    result = run_pdf_tool(["pdftotext", "-layout", str(pdf_path), "-"])
    extracted = result.stdout.split("\f")
    if extracted and not extracted[-1].strip():
        extracted.pop()
    pages_dir.mkdir(parents=True, exist_ok=True)
    nonempty = 0
    for index in range(page_count):
        text = extracted[index] if index < len(extracted) else ""
        if text.strip():
            nonempty += 1
        (pages_dir / f"{index + 1:04d}.txt").write_text(text, encoding="utf-8")
    return {
        "text_pages": nonempty,
        "page_count": page_count,
        "quality": "good" if nonempty >= max(1, int(page_count * 0.75)) else "limited",
    }


def build_rough_sections(course_id: str, page_count: int, chunk_size: int) -> list[dict[str, Any]]:
    chunk_size = max(1, min(chunk_size, 50))
    sections: list[dict[str, Any]] = []
    for start_page in range(1, page_count + 1, chunk_size):
        end_page = min(page_count, start_page + chunk_size - 1)
        section_id = f"{course_id}-{start_page:04d}"
        sections.append(
            {
                "id": section_id,
                "title": f"Pages {start_page}–{end_page}",
                "start_page": start_page,
                "end_page": end_page,
                "status": "unstarted",
                "updated_at": now_iso(),
            }
        )
    return sections


def normalize_heading(value: str) -> str:
    value = value.lower().replace("’", "'")
    return re.sub(r"[^a-z0-9]+", " ", value).strip()


def infer_topic_sections(
    course_id: str,
    pages_dir: Path,
    page_count: int,
    chunk_size: int,
) -> tuple[list[dict[str, Any]], str]:
    """Build page ranges from a conventional table of contents when one is present."""
    scan_pages = min(page_count, 15)
    toc_entries: list[dict[str, Any]] = []
    pattern = re.compile(r"^\s*(\d+(?:\.\d+)?)\s+(.+?)\s+(\d{1,4})\s*$")
    named_pattern = re.compile(r"^\s*([A-Za-zÀ-ž][A-Za-zÀ-ž'’ &:-]{2,}?)\s+(\d{1,4})\s*$")
    toc_started = False
    for page in range(1, scan_pages + 1):
        text_path = pages_dir / f"{page:04d}.txt"
        if not text_path.exists():
            continue
        page_text = text_path.read_text(encoding="utf-8", errors="replace")
        lines = page_text.splitlines()
        if not toc_started:
            toc_started = any(line.strip() == "Contents" for line in lines[:12])
            if not toc_started:
                continue
        page_matches = [pattern.match(line) for line in lines]
        page_matches = [match for match in page_matches if match]
        if page > 1 and len(page_matches) < 2:
            break
        for line in lines:
            named_match = named_pattern.match(line)
            if not named_match:
                continue
            raw_title, printed_page = named_match.groups()
            title = raw_title.strip(" .")
            listed_page = int(printed_page)
            if len(normalize_heading(title)) >= 3 and 1 <= listed_page <= page_count + 10:
                toc_entries.append({"label": "", "title": title, "listed_page": listed_page})
        for match in page_matches:
            label, raw_title, printed_page = match.groups()
            if label.count(".") > 1:
                continue
            title = re.sub(r"\s*\.{2,}\s*", " ", raw_title).replace("`", "").strip(" .")
            listed_page = int(printed_page)
            if len(normalize_heading(title)) < 3 or not 1 <= listed_page <= page_count + 10:
                continue
            toc_entries.append({"label": label, "title": title, "listed_page": listed_page})

    unique_entries: list[dict[str, Any]] = []
    seen = set()
    for entry in toc_entries:
        key = (entry["label"], normalize_heading(entry["title"]), entry["listed_page"])
        if key not in seen:
            seen.add(key)
            unique_entries.append(entry)
    toc_entries = unique_entries
    if len(toc_entries) < 6:
        return build_rough_sections(course_id, page_count, chunk_size), "page_chunks"

    offsets: list[int] = []
    for entry in toc_entries:
        listed_page = entry["listed_page"]
        if listed_page <= scan_pages:
            continue
        wanted = normalize_heading(entry["title"])
        if len(wanted) < 5:
            continue
        for candidate in range(max(scan_pages + 1, listed_page - 4), min(page_count, listed_page + 5) + 1):
            text_path = pages_dir / f"{candidate:04d}.txt"
            if not text_path.exists():
                continue
            top = normalize_heading(text_path.read_text(encoding="utf-8", errors="replace")[:3000])
            if wanted in top:
                offsets.append(candidate - listed_page)
                break
    offset = round(statistics.median(offsets)) if offsets else 0
    if abs(offset) > 5:
        offset = 0

    by_start: dict[int, dict[str, Any]] = {}
    for entry in toc_entries:
        start = max(1, min(page_count, entry["listed_page"] + offset))
        current = by_start.get(start)
        if (
            current is None
            or entry["label"].count(".") > current["label"].count(".")
            or (
                entry["label"].count(".") == current["label"].count(".")
                and len(entry["title"]) > len(current["title"])
            )
        ):
            by_start[start] = {**entry, "start_page": start}
    points = sorted(by_start.values(), key=lambda item: item["start_page"])
    if len(points) < 6:
        return build_rough_sections(course_id, page_count, chunk_size), "page_chunks"

    sections: list[dict[str, Any]] = []
    first_start = points[0]["start_page"]
    if first_start > 1:
        sections.append(
            {
                "id": f"{course_id}-0001",
                "title": "Introduction and reference",
                "start_page": 1,
                "end_page": first_start - 1,
                "status": "unstarted",
                "updated_at": now_iso(),
            }
        )
    for index, point in enumerate(points):
        start_page = point["start_page"]
        end_page = points[index + 1]["start_page"] - 1 if index + 1 < len(points) else page_count
        if end_page < start_page:
            continue
        sections.append(
            {
                "id": f"{course_id}-{start_page:04d}",
                "title": f"{point['label']} · {point['title']}" if point["label"] else point["title"],
                "start_page": start_page,
                "end_page": end_page,
                "status": "unstarted",
                "updated_at": now_iso(),
            }
        )
    return sections, "table_of_contents"


def import_course(pdf_path: Path, code: str, name: str, chunk_size: int = 10) -> dict[str, Any]:
    state = read_state()
    existing = {course["id"] for course in state["courses"]}
    course_id = unique_id(slugify(code or name), existing)
    course_dir = MATERIALS_DIR / "courses" / course_id
    course_dir.mkdir(parents=True, exist_ok=False)
    destination = course_dir / "source.pdf"
    shutil.copy2(pdf_path, destination)
    page_count = pdf_page_count(destination)
    extraction = extract_pdf_pages(destination, course_dir / "pages", page_count)
    sections, structure_source = infer_topic_sections(
        course_id, course_dir / "pages", page_count, chunk_size
    )
    course = {
        "id": course_id,
        "code": code.strip() or course_id.upper(),
        "name": name.strip() or code.strip() or "Untitled course",
        "source_path": str(destination.relative_to(MATERIALS_DIR)),
        "page_count": page_count,
        "extraction": extraction,
        "sections": sections,
        "structure_source": structure_source,
        "created_at": now_iso(),
    }
    state["courses"].append(course)
    write_state(state)
    return course


def import_uploaded_course(body: bytes, filename: str, code: str, name: str, chunk_size: int) -> dict[str, Any]:
    ensure_layout()
    validate_pdf_bytes(body)
    staging = MATERIALS_DIR / f".upload-{uuid.uuid4().hex}.pdf"
    staging.write_bytes(body)
    try:
        return import_course(staging, code=code, name=name, chunk_size=chunk_size)
    finally:
        staging.unlink(missing_ok=True)


def find_course(state: dict[str, Any], course_id: str) -> dict[str, Any]:
    for course in state["courses"]:
        if course["id"] == course_id:
            return course
    raise KeyError(f"Unknown course: {course_id}")


def find_paper(state: dict[str, Any], paper_id: str) -> dict[str, Any]:
    for paper in state["papers"]:
        if paper["id"] == paper_id:
            return paper
    raise KeyError(f"Unknown paper: {paper_id}")


def find_thread(state: dict[str, Any], thread_id: str) -> dict[str, Any]:
    for chat_thread in state.get("threads", []):
        if chat_thread["id"] == thread_id:
            return chat_thread
    raise KeyError(f"Unknown chat: {thread_id}")


def provider_name(provider: str) -> str:
    return {"chatgpt": "Codex", "claude": "Claude Code"}.get(provider, provider.title())


def find_provider_cli(provider: str) -> str | None:
    executable = {"chatgpt": "codex", "claude": "claude"}.get(provider)
    if not executable:
        return None
    candidates = [
        shutil.which(executable),
        str(Path.home() / ".local" / "bin" / executable),
        f"/opt/homebrew/bin/{executable}",
        f"/usr/local/bin/{executable}",
    ]
    return next((candidate for candidate in candidates if candidate and Path(candidate).is_file()), None)


def provider_status() -> dict[str, Any]:
    providers: dict[str, Any] = {}
    codex = find_provider_cli("chatgpt")
    codex_connected = False
    if codex:
        try:
            result = subprocess.run(
                [codex, "login", "status"],
                cwd=ROOT,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=5,
                check=False,
            )
            codex_connected = result.returncode == 0 and "logged in" in result.stdout.lower()
        except (OSError, subprocess.TimeoutExpired):
            pass
    providers["chatgpt"] = {
        "available": bool(codex),
        "connected": codex_connected,
        "label": "Codex",
        "detail": "Uses your ChatGPT account through the Codex CLI",
    }

    claude = find_provider_cli("claude")
    claude_connected = False
    if claude:
        try:
            result = subprocess.run(
                [claude, "auth", "status"],
                cwd=ROOT,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                timeout=5,
                check=False,
            )
            if result.returncode == 0:
                status = json.loads(result.stdout)
                claude_connected = bool(status.get("loggedIn"))
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
            pass
    providers["claude"] = {
        "available": bool(claude),
        "connected": claude_connected,
        "label": "Claude Code",
        "detail": "Uses your Claude account through Claude Code",
    }
    return providers


def connect_provider(provider: str) -> None:
    cli = find_provider_cli(provider)
    if not cli:
        raise ValueError(f"{provider_name(provider)} is not installed on this Mac")
    command = [cli, "login"] if provider == "chatgpt" else [cli, "auth", "login", "--claudeai"]
    log_path = STATE_DIR / f"{provider}-login.log"
    log_handle = log_path.open("a", encoding="utf-8")
    subprocess.Popen(
        command,
        cwd=ROOT,
        stdin=subprocess.DEVNULL,
        stdout=log_handle,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    log_handle.close()


def recover_interrupted_threads() -> None:
    state = read_state()
    changed = False
    for chat_thread in state.get("threads", []):
        if chat_thread.get("status") == "running":
            chat_thread["status"] = "failed"
            chat_thread["error"] = "This response was interrupted when Coursepath closed. Send your message again to continue."
            chat_thread["active_turn_id"] = None
            chat_thread["streaming_response"] = None
            chat_thread["activity"] = None
            chat_thread["turn_started_at"] = None
            chat_thread["updated_at"] = now_iso()
            changed = True
    if changed:
        write_state(state)


def create_chat_thread(
    provider: str,
    title: str,
    prompt: str,
    course_id: str | None = None,
    paper_id: str | None = None,
    teaching_style: dict[str, Any] | None = None,
    section_ids: list[str] | None = None,
) -> dict[str, Any]:
    status = provider_status().get(provider)
    if not status or not status["available"]:
        raise ValueError(f"{provider_name(provider)} is not installed on this Mac")
    if not status["connected"]:
        raise ValueError(f"Connect {status['label']} before starting a chat")
    if not prompt.strip():
        raise ValueError("The chat prompt is empty")
    local_id = uuid.uuid4().hex[:12]
    turn_id = uuid.uuid4().hex
    style = normalize_teaching_style(teaching_style or default_teaching_style())
    assigned_section_ids = [str(item) for item in (section_ids or [])]
    provider_prompt = prompt.strip()
    chat_thread = {
        "id": local_id,
        "provider": provider,
        "provider_session_id": None,
        "title": title.strip() or "Study chat",
        "course_id": course_id,
        "paper_id": paper_id,
        "assigned_section_ids": assigned_section_ids,
        "archived": False,
        "status": "running",
        "active_turn_id": turn_id,
        "streaming_response": None,
        "activity": f"Starting {provider_name(provider)}…",
        "turn_started_at": now_iso(),
        "error": None,
        "teaching_style": style,
        "teaching_style_revision": 1,
        "applied_teaching_style_revision": 1,
        "messages": [
            {"role": "user", "text": prompt.strip(), "created_at": now_iso()}
        ],
        "created_at": now_iso(),
        "updated_at": now_iso(),
    }
    with LOCK:
        state = read_state()
        if course_id and assigned_section_ids:
            course = find_course(state, course_id)
            sections_by_id = {section["id"]: section for section in course["sections"]}
            if any(section_id not in sections_by_id for section_id in assigned_section_ids):
                raise ValueError("One or more assigned sections do not exist")
            for section_id in assigned_section_ids:
                section = sections_by_id[section_id]
                if section["status"] == "unstarted":
                    section["status"] = "studying"
                    section["updated_at"] = now_iso()
        state["threads"].append(chat_thread)
        write_state(state)
    threading.Thread(
        target=run_provider_turn,
        args=(local_id, provider_prompt, True, turn_id),
        daemon=True,
    ).start()
    return chat_thread


def send_chat_message(
    thread_id: str,
    message: str,
    teaching_style: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if not message.strip():
        raise ValueError("Write a message first")
    with LOCK:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        if chat_thread["status"] == "running":
            raise ValueError("Wait for the current response to finish")
        if teaching_style is not None:
            updated_style = normalize_teaching_style(teaching_style)
            if updated_style != chat_thread.get("teaching_style"):
                chat_thread["teaching_style"] = updated_style
                chat_thread["teaching_style_revision"] = int(
                    chat_thread.get("teaching_style_revision", 1)
                ) + 1
        first_turn = not bool(chat_thread.get("provider_session_id"))
        provider_prompt = message.strip()
        if first_turn and chat_thread.get("messages"):
            provider_prompt = (
                str(chat_thread["messages"][0].get("text", "")).strip()
                + "\n\nLearner follow-up:\n"
                + provider_prompt
            )
        revision = int(chat_thread.get("teaching_style_revision", 1))
        chat_thread["applied_teaching_style_revision"] = revision
        chat_thread["messages"].append(
            {"role": "user", "text": message.strip(), "created_at": now_iso()}
        )
        turn_id = uuid.uuid4().hex
        chat_thread["status"] = "running"
        chat_thread["active_turn_id"] = turn_id
        chat_thread["streaming_response"] = None
        chat_thread["activity"] = f"Starting {provider_name(chat_thread['provider'])}…"
        chat_thread["turn_started_at"] = now_iso()
        chat_thread["error"] = None
        chat_thread["updated_at"] = now_iso()
        write_state(state)
    threading.Thread(
        target=run_provider_turn,
        args=(thread_id, provider_prompt, first_turn, turn_id),
        daemon=True,
    ).start()
    return chat_thread


def update_thread_teaching_style(thread_id: str, value: Any) -> dict[str, Any]:
    with LOCK:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        style = normalize_teaching_style(value)
        if style != chat_thread.get("teaching_style"):
            chat_thread["teaching_style"] = style
            chat_thread["teaching_style_revision"] = int(
                chat_thread.get("teaching_style_revision", 1)
            ) + 1
            chat_thread["updated_at"] = now_iso()
            write_state(state)
        return chat_thread


def rename_chat_thread(thread_id: str, title: str) -> dict[str, Any]:
    cleaned = title.strip()
    if not cleaned:
        raise ValueError("The chat title cannot be empty")
    if len(cleaned) > 120:
        raise ValueError("The chat title is too long")
    with LOCK:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        chat_thread["title"] = cleaned
        chat_thread["updated_at"] = now_iso()
        write_state(state)
        return chat_thread


def archive_chat_thread(thread_id: str, archived: bool) -> dict[str, Any]:
    with LOCK:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        if chat_thread.get("status") == "running":
            raise ValueError("Stop the active response before archiving this chat")
        chat_thread["archived"] = archived
        chat_thread["updated_at"] = now_iso()
        write_state(state)
        return chat_thread


def portable_message_text(value: Any) -> str:
    text = str(value or "").strip()
    text = re.sub(
        r"^Start the prepared Coursepath[\s\S]*?(?=Teaching instructions:)",
        "",
        text,
        count=1,
    )
    text = re.sub(r"`(?:file://)?/(?:Users|Volumes|private|var|tmp)/[^`\n]+`", "[local Coursepath file omitted]", text)
    text = re.sub(r"([\"'])(?:file://)?/(?:Users|Volumes|private|var|tmp)/[^\n\"']+\1", "[local Coursepath file omitted]", text)
    text = re.sub(r"(?:file://)?/(?:Users|Volumes|private|var|tmp)/\S+", "[local Coursepath file omitted]", text)
    text = re.sub(r"\b[A-Za-z]:\\(?:Users\\)?[^\n`]+", "[local Coursepath file omitted]", text)
    text = re.sub(r"[^.\n]*\bAGENTS\.md\b[^.\n]*\.?", "", text, flags=re.IGNORECASE)
    return text


def build_web_handoff(thread_id: str, target: str) -> dict[str, Any]:
    if target not in {"chatgpt", "claude"}:
        raise ValueError("Choose ChatGPT or Claude")
    state = read_state()
    chat_thread = find_thread(state, thread_id)
    if chat_thread.get("status") == "running":
        raise ValueError("Wait for the current response to finish or stop it before continuing on mobile")

    course = None
    if chat_thread.get("course_id"):
        course = next(
            (item for item in state.get("courses", []) if item.get("id") == chat_thread.get("course_id")),
            None,
        )
    section_ids = [str(item) for item in chat_thread.get("assigned_section_ids", [])]
    sections_by_id = {
        str(section.get("id")): section for section in (course or {}).get("sections", [])
    }
    sections = [sections_by_id[item] for item in section_ids if item in sections_by_id]
    section_lines = [
        f"- {portable_message_text(section['title'])} (PDF pages {section['start_page']}–{section['end_page']}; section `{section['id']}`)"
        for section in sections
    ]
    if not section_lines:
        section_lines = ["- No course section is attached to this chat."]

    recent_sessions = []
    if course:
        recent_sessions = [
            session for session in state.get("sessions", [])
            if session.get("course_id") == course.get("id")
        ][-3:]
    session_lines = [
        f"- {portable_message_text(session.get('summary') or 'Prior Coursepath session')}"
        for session in recent_sessions
    ] or ["- No prior Coursepath session summaries are recorded."]

    style = normalize_teaching_style(chat_thread.get("teaching_style"))
    portable_teaching_features = {
        **TEACHING_FEATURES,
        "interactive_mcq": "Use clickable multiple-choice checks that reveal whether my answer is correct and explain why.",
    }
    teaching_lines = [
        f"- {portable_teaching_features[feature]}"
        for feature, enabled in style["features"].items()
        if enabled
    ]
    if style.get("custom"):
        teaching_lines.append(f"- {portable_message_text(style['custom'])}")
    if not teaching_lines:
        teaching_lines = ["- Use a clear, interactive teaching style and check my understanding."]

    messages = [
        ("Learner" if message.get("role") == "user" else "Tutor", portable_message_text(message.get("text")))
        for message in chat_thread.get("messages", [])
        if message.get("role") in {"user", "assistant"} and portable_message_text(message.get("text"))
    ]
    transcript_parts = [f"{role}:\n{text}" for role, text in messages]

    course_line = (
        f"{portable_message_text(course.get('code') or course.get('id'))} — {portable_message_text(course.get('name'))}"
        if course else "Standalone Coursepath lesson"
    )
    checkpoint_available = bool(chat_thread.get("course_id"))
    if checkpoint_available:
        checkpoint_guidance = f"""- When I ask to sync progress, return exactly one checkpoint block in this form:

  [[COURSEPATH_CHECKPOINT]]
  {{"course_id":"{chat_thread.get('course_id')}","covered_section_ids":[],"mastered_section_ids":[],"mastery_evidence":{{}},"summary":""}}
  [[/COURSEPATH_CHECKPOINT]]

- Use only assigned section IDs listed above. Put a section in `mastered_section_ids` only if I answered substantive retrieval or application questions correctly, and describe that demonstration in `mastery_evidence` under the section ID. Exposure alone is not mastery.
- Coursepath will show me a review screen before applying this checkpoint."""
    else:
        checkpoint_guidance = "- This standalone lesson does not change tracked course progress, so do not return a Coursepath checkpoint."
    prefix = f"""Continue this Coursepath lesson in a real web chat.

This lesson began in a local {provider_name(str(chat_thread.get('provider') or 'chatgpt'))} session. Continue from the last unresolved question. Briefly establish what I already understand before adding new material; do not restart or repeat the entire lesson.

## Learning context

- Chat title: {portable_message_text(chat_thread.get('title') or 'Study chat')}
- Course: {course_line}
- Assigned material:
{chr(10).join(section_lines)}

## Recent Coursepath progress

{chr(10).join(session_lines)}

## Teaching preferences

{chr(10).join(teaching_lines)}

## Important limitations

- You cannot access the local Coursepath files or update Coursepath directly.
- Use the transcript below as the source of truth for where we stopped.
- If exact wording from an unquoted course page becomes necessary, ask me to attach the reader instead of inventing it.
{checkpoint_guidance}

## Coursepath transcript

"""
    suffix = "\n\nContinue from the last unresolved question now."
    max_prompt_chars = 11_500
    max_encoded_chars = 13_000

    def handoff_fits(candidate: str) -> bool:
        return (
            len(candidate) <= max_prompt_chars
            and len(urllib.parse.quote(candidate, safe="")) <= max_encoded_chars
        )

    full_transcript = "\n\n".join(transcript_parts)
    prompt = prefix + full_transcript + suffix
    truncated = not handoff_fits(prompt)
    if truncated:
        notice = "[Earlier transcript omitted to fit the provider handoff.]\n\n"
        retained_parts: list[str] = []
        for part in reversed(transcript_parts):
            candidate_parts = [part, *retained_parts]
            candidate_transcript = notice + "\n\n".join(candidate_parts)
            if not handoff_fits(prefix + candidate_transcript + suffix):
                break
            retained_parts = candidate_parts
        if retained_parts:
            transcript = notice + "\n\n".join(retained_parts)
        else:
            newest = transcript_parts[-1] if transcript_parts else ""
            low, high = 0, len(newest)
            while low < high:
                midpoint = (low + high + 1) // 2
                candidate = prefix + notice + newest[-midpoint:] + suffix
                if handoff_fits(candidate):
                    low = midpoint
                else:
                    high = midpoint - 1
            transcript = notice + (newest[-low:] if low else "")
        prompt = prefix + transcript + suffix
    encoded = urllib.parse.quote(prompt, safe="")
    if target == "chatgpt":
        open_url = f"https://chatgpt.com/?prompt={encoded}"
        target_label = "ChatGPT"
    else:
        open_url = "https://claude.ai/new"
        target_label = "Claude"
    return {
        "prompt": prompt,
        "target": target,
        "target_label": target_label,
        "open_url": open_url,
        "char_count": len(prompt),
        "truncated": truncated,
        "checkpoint_available": checkpoint_available,
    }


def checkpoint_section_ids(payload: dict[str, Any], field: str) -> list[str]:
    values = payload.get(field, [])
    if not isinstance(values, list) or not all(isinstance(item, str) for item in values):
        raise ValueError(f"`{field}` must be a JSON list of section IDs")
    return list(dict.fromkeys(item.strip() for item in values if item.strip()))


def parse_mobile_checkpoint(thread_id: str, raw_text: str) -> dict[str, Any]:
    state = read_state()
    chat_thread = find_thread(state, thread_id)
    course_id = str(chat_thread.get("course_id") or "")
    if not course_id:
        raise ValueError("This chat is not tied to a tracked course")
    text = raw_text.strip()
    match = re.search(
        r"\[\[COURSEPATH_CHECKPOINT\]\]\s*([\s\S]*?)\s*\[\[/COURSEPATH_CHECKPOINT\]\]",
        text,
    )
    if match:
        text = match.group(1).strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError("Paste the complete Coursepath checkpoint JSON block") from error
    if not isinstance(payload, dict):
        raise ValueError("The Coursepath checkpoint must be a JSON object")
    if str(payload.get("course_id") or "") != course_id:
        raise ValueError(f"This checkpoint must use course_id `{course_id}`")

    assigned_list = [str(item) for item in chat_thread.get("assigned_section_ids", [])]
    assigned = set(assigned_list)
    if not assigned:
        raise ValueError("This chat has no assigned course sections to update")
    covered = checkpoint_section_ids(payload, "covered_section_ids")
    mastered = checkpoint_section_ids(payload, "mastered_section_ids")
    unknown = (set(covered) | set(mastered)) - assigned
    if unknown:
        raise ValueError(f"The checkpoint includes unassigned sections: {', '.join(sorted(unknown))}")
    evidence_raw = payload.get("mastery_evidence")
    evidence = evidence_raw if isinstance(evidence_raw, dict) else {}
    missing_evidence = [
        section_id for section_id in mastered
        if len(str(evidence.get(section_id) or "").strip()) < 12
    ]
    if missing_evidence:
        raise ValueError(
            "Mastery needs evidence of correct retrieval or application for: "
            + ", ".join(missing_evidence)
        )
    summary = str(payload.get("summary") or "").strip()
    if len(summary) < 8:
        raise ValueError("The checkpoint needs a short session summary")

    course = find_course(state, course_id)
    sections_by_id = {str(section["id"]): section for section in course["sections"]}
    section_rows = []
    assigned_order = {section_id: index for index, section_id in enumerate(assigned_list)}
    for section_id in sorted(set(covered) | set(mastered), key=lambda item: assigned_order.get(item, 0)):
        section = sections_by_id[section_id]
        next_status = "mastered" if section_id in mastered or section["status"] == "mastered" else "covered"
        section_rows.append({
            "id": section_id,
            "title": section["title"],
            "current_status": section["status"],
            "next_status": next_status,
            "mastery_evidence": str(evidence.get(section_id) or "").strip(),
        })
    return {
        "course_id": course_id,
        "course_code": course.get("code") or course_id,
        "covered_section_ids": covered,
        "mastered_section_ids": mastered,
        "mastery_evidence": {
            section_id: str(evidence.get(section_id) or "").strip() for section_id in mastered
        },
        "summary": summary,
        "sections": section_rows,
    }


def apply_mobile_checkpoint(thread_id: str, raw_text: str) -> dict[str, Any]:
    checkpoint = parse_mobile_checkpoint(thread_id, raw_text)
    covered = list(dict.fromkeys(
        checkpoint["covered_section_ids"] + checkpoint["mastered_section_ids"]
    ))
    session = record_session(
        checkpoint["course_id"],
        covered,
        checkpoint["mastered_section_ids"],
        f"Mobile continuation: {checkpoint['summary']}",
        checkpoint["mastery_evidence"],
    )
    return {"checkpoint": checkpoint, "session": session}


def terminate_process(process: subprocess.Popen[str]) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGTERM)
    except (ProcessLookupError, PermissionError, OSError):
        process.terminate()


def stop_chat_thread(thread_id: str) -> dict[str, Any]:
    with LOCK:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        turn_id = str(chat_thread.get("active_turn_id") or "")
        if chat_thread.get("status") != "running" or not turn_id:
            return chat_thread
        with PROCESS_LOCK:
            CANCELLED_TURNS.add(turn_id)
            process = ACTIVE_PROCESSES.get(turn_id)
        if process is not None:
            terminate_process(process)
        partial_response = str(chat_thread.get("streaming_response") or "").strip()
        chat_thread["status"] = "idle"
        chat_thread["active_turn_id"] = None
        chat_thread["streaming_response"] = None
        chat_thread["activity"] = None
        chat_thread["turn_started_at"] = None
        chat_thread["error"] = None
        if partial_response:
            chat_thread["messages"].append({
                "role": "assistant",
                "text": partial_response + "\n\n_Response stopped before completion._",
                "created_at": now_iso(),
                "incomplete": True,
            })
        else:
            chat_thread["messages"].append(
                {"role": "system", "text": "Response stopped.", "created_at": now_iso()}
            )
        chat_thread["updated_at"] = now_iso()
        write_state(state)
        return chat_thread


def update_live_thread(
    thread_id: str,
    turn_id: str,
    *,
    activity: str | None = None,
    streaming_response: str | None = None,
    provider_session_id: str | None = None,
) -> bool:
    """Publish provider progress without allowing an obsolete turn to overwrite state."""
    with LOCK:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        if chat_thread.get("status") != "running" or chat_thread.get("active_turn_id") != turn_id:
            return False
        changed = False
        updates = {
            "activity": activity,
            "streaming_response": streaming_response,
            "provider_session_id": provider_session_id,
        }
        for key, value in updates.items():
            if value is not None and chat_thread.get(key) != value:
                chat_thread[key] = value
                changed = True
        if changed:
            chat_thread["updated_at"] = now_iso()
            write_state(state)
        return True


def run_provider_turn(thread_id: str, prompt: str, first_turn: bool, turn_id: str) -> None:
    try:
        state = read_state()
        chat_thread = find_thread(state, thread_id)
        if chat_thread.get("status") != "running" or chat_thread.get("active_turn_id") != turn_id:
            return
        if chat_thread["provider"] == "chatgpt":
            session_id, response = run_codex_turn(chat_thread, prompt, first_turn, turn_id)
        else:
            session_id, response = run_claude_turn(chat_thread, prompt, first_turn, turn_id)
        if not response.strip():
            raise RuntimeError("The provider returned an empty response")
        with LOCK:
            state = read_state()
            current = find_thread(state, thread_id)
            if current.get("active_turn_id") != turn_id or current.get("status") != "running":
                return
            current["provider_session_id"] = session_id
            current["messages"].append(
                {"role": "assistant", "text": response.strip(), "created_at": now_iso()}
            )
            current["status"] = "idle"
            current["active_turn_id"] = None
            current["streaming_response"] = None
            current["activity"] = None
            current["turn_started_at"] = None
            current["error"] = None
            current["updated_at"] = now_iso()
            write_state(state)
    except Exception as error:
        with LOCK:
            state = read_state()
            current = find_thread(state, thread_id)
            if current.get("active_turn_id") != turn_id or current.get("status") != "running":
                return
            partial_response = str(current.get("streaming_response") or "").strip()
            if partial_response:
                current["messages"].append({
                    "role": "assistant",
                    "text": partial_response + "\n\n_Response interrupted before completion._",
                    "created_at": now_iso(),
                    "incomplete": True,
                })
            current["status"] = "failed"
            current["active_turn_id"] = None
            current["streaming_response"] = None
            current["activity"] = None
            current["turn_started_at"] = None
            current["error"] = str(error) or error.__class__.__name__
            current["updated_at"] = now_iso()
            write_state(state)


def run_active_process(
    command: list[str],
    turn_id: str,
    input_text: str | None = None,
) -> tuple[int, str, str]:
    process = subprocess.Popen(
        command,
        cwd=ROOT,
        stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    with PROCESS_LOCK:
        ACTIVE_PROCESSES[turn_id] = process
        cancelled = turn_id in CANCELLED_TURNS
    if cancelled:
        terminate_process(process)
    try:
        stdout, stderr = process.communicate(input=input_text, timeout=900)
    except subprocess.TimeoutExpired as error:
        terminate_process(process)
        stdout, stderr = process.communicate()
        raise RuntimeError("The provider response timed out") from error
    finally:
        with PROCESS_LOCK:
            ACTIVE_PROCESSES.pop(turn_id, None)
            CANCELLED_TURNS.discard(turn_id)
    return process.returncode, stdout, stderr


def run_codex_turn(
    chat_thread: dict[str, Any],
    prompt: str,
    first_turn: bool,
    turn_id: str,
) -> tuple[str, str]:
    cli = find_provider_cli("chatgpt")
    if not cli:
        raise RuntimeError("Codex CLI is unavailable")
    if first_turn:
        command = [
            cli,
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--approve-for-me",
            "-C",
            str(ROOT),
            "-",
        ]
    else:
        session_id = chat_thread.get("provider_session_id")
        if not session_id:
            raise RuntimeError("This Codex chat has no resumable session")
        command = [cli, "exec", "resume", "--json", "--skip-git-repo-check", session_id, "-"]
    session_id = str(chat_thread.get("provider_session_id") or "")
    responses: list[str] = []
    diagnostics: list[str] = []

    process = subprocess.Popen(
        command,
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        start_new_session=True,
    )
    with PROCESS_LOCK:
        ACTIVE_PROCESSES[turn_id] = process
        cancelled = turn_id in CANCELLED_TURNS
    if cancelled:
        terminate_process(process)

    timed_out = threading.Event()

    def stop_after_timeout() -> None:
        if process.poll() is None:
            timed_out.set()
            terminate_process(process)

    timer = threading.Timer(900, stop_after_timeout)
    timer.daemon = True
    timer.start()
    try:
        if process.stdin is not None:
            try:
                process.stdin.write(prompt)
                process.stdin.close()
            except (BrokenPipeError, OSError):
                pass
        update_live_thread(thread_id=chat_thread["id"], turn_id=turn_id, activity="Opening the study session…")
        if process.stdout is not None:
            for raw_line in process.stdout:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    diagnostics.append(line)
                    continue
                event_type = str(event.get("type") or "")
                if event_type == "thread.started":
                    session_id = str(event.get("thread_id") or session_id)
                    update_live_thread(
                        thread_id=chat_thread["id"],
                        turn_id=turn_id,
                        provider_session_id=session_id,
                        activity="Reading the assigned course material…",
                    )
                elif event_type == "turn.started":
                    update_live_thread(thread_id=chat_thread["id"], turn_id=turn_id, activity="Reading the assigned course material…")

                item = event.get("item")
                if not isinstance(item, dict):
                    continue
                item_type = str(item.get("type") or "")
                if event_type == "item.completed" and item_type == "agent_message":
                    text = item.get("text")
                    if isinstance(text, str) and text.strip():
                        response = text.strip()
                        responses.append(response)
                        update_live_thread(
                            thread_id=chat_thread["id"],
                            turn_id=turn_id,
                            streaming_response=response,
                            activity="Continuing the lesson…",
                        )
                elif item_type in {"command_execution", "mcp_tool_call", "web_search"}:
                    update_live_thread(thread_id=chat_thread["id"], turn_id=turn_id, activity="Loading the material needed for this lesson…")
                elif item_type == "reasoning" and not responses:
                    update_live_thread(thread_id=chat_thread["id"], turn_id=turn_id, activity="Planning the explanation…")
        returncode = process.wait()
    finally:
        timer.cancel()
        with PROCESS_LOCK:
            ACTIVE_PROCESSES.pop(turn_id, None)
            CANCELLED_TURNS.discard(turn_id)
    if timed_out.is_set():
        raise RuntimeError("The provider response timed out")
    if returncode != 0:
        detail = "\n".join(diagnostics[-20:]).strip()
        raise RuntimeError(detail or "Codex could not complete this turn")
    return session_id, responses[-1] if responses else ""


def run_claude_turn(
    chat_thread: dict[str, Any],
    prompt: str,
    first_turn: bool,
    turn_id: str,
) -> tuple[str, str]:
    cli = find_provider_cli("claude")
    if not cli:
        raise RuntimeError("Claude Code is unavailable")
    session_id = str(chat_thread.get("provider_session_id") or uuid.uuid4())
    command = [
        cli,
        "-p",
        "--output-format",
        "json",
        "--permission-mode",
        "acceptEdits",
        "--permission-prompts",
        "none",
        "--allowedTools",
        "Read,Glob,Grep,Bash",
    ]
    if first_turn:
        command.extend(["--session-id", session_id, "--name", chat_thread["title"]])
    else:
        command.extend(["--resume", session_id])
    command.append(prompt)
    returncode, stdout, stderr = run_active_process(command, turn_id)
    if returncode != 0:
        raise RuntimeError(stderr.strip() or "Claude Code could not complete this turn")
    try:
        payload = json.loads(stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError("Claude Code returned an unreadable response") from error
    actual_session = str(payload.get("session_id") or session_id)
    response = payload.get("result")
    return actual_session, response if isinstance(response, str) else ""


def page_weight(section: dict[str, Any]) -> int:
    return max(0, int(section["end_page"]) - int(section["start_page"]) + 1)


def course_metrics(course: dict[str, Any]) -> dict[str, int]:
    total = sum(page_weight(section) for section in course["sections"]) or 1
    covered = sum(
        page_weight(section)
        for section in course["sections"]
        if section["status"] in {"covered", "mastered"}
    )
    mastered = sum(
        page_weight(section) for section in course["sections"] if section["status"] == "mastered"
    )
    return {
        "coverage": round(100 * covered / total),
        "mastery": round(100 * mastered / total),
    }


def state_for_client() -> dict[str, Any]:
    state = read_state()
    for course in state["courses"]:
        course["metrics"] = course_metrics(course)
    return state


def update_section(course_id: str, section_id: str, updates: dict[str, Any]) -> dict[str, Any]:
    state = read_state()
    course = find_course(state, course_id)
    section = next((item for item in course["sections"] if item["id"] == section_id), None)
    if not section:
        raise KeyError(f"Unknown section: {section_id}")
    if "status" in updates:
        status = str(updates["status"])
        if status not in VALID_STATUSES:
            raise ValueError(f"Invalid status: {status}")
        section["status"] = status
    if "title" in updates:
        section["title"] = str(updates["title"]).strip() or section["title"]
    if "start_page" in updates:
        section["start_page"] = max(1, int(updates["start_page"]))
    if "end_page" in updates:
        section["end_page"] = min(course["page_count"], int(updates["end_page"]))
    if section["end_page"] < section["start_page"]:
        raise ValueError("The end page must not precede the start page")
    section["updated_at"] = now_iso()
    write_state(state)
    return section


def choose_next_sections(course: dict[str, Any], target_pages: int) -> list[dict[str, Any]]:
    candidates = [section for section in course["sections"] if section["status"] == "unstarted"]
    if not candidates:
        candidates = [section for section in course["sections"] if section["status"] != "mastered"]
    selected: list[dict[str, Any]] = []
    page_total = 0
    for section in candidates:
        selected.append(section)
        page_total += page_weight(section)
        if page_total >= target_pages:
            break
    return selected


def section_teaching_depth(section: dict[str, Any]) -> str:
    """Describe how much teaching a portable lesson should devote to a section."""
    status = str(section.get("status") or "unstarted")
    if status == "mastered":
        return (
            "Use as established background. Start with a brief retrieval/application check, "
            "then reteach only if that check reveals a gap."
        )
    if status == "covered":
        return (
            "Review briefly, then deepen to application-level understanding. Focus on gaps and "
            "require successful retrieval or application before treating it as mastered."
        )
    if status == "studying":
        return (
            "Resume in depth. First establish what is already understood, then close the remaining "
            "gaps without needlessly restarting the section."
        )
    return (
        "Teach in depth from the conceptual foundations through the level needed to reason with and "
        "apply the material; do not assume prior knowledge beyond the progress context below."
    )


def splice_study_pdf(
    course: dict[str, Any],
    selected: list[dict[str, Any]],
    destination: Path,
) -> tuple[Path, int, int]:
    """Write the selected contiguous page span to a small handoff PDF."""
    source = resolve_material_path(str(course["source_path"]))
    if not source.exists():
        raise ValueError("The course PDF could not be found")
    start_page = min(int(section["start_page"]) for section in selected)
    end_page = max(int(section["end_page"]) for section in selected)
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_suffix(".partial.pdf")

    pdftk_candidates = [
        shutil.which("pdftk"),
        "/opt/homebrew/bin/pdftk",
        "/usr/local/bin/pdftk",
    ]
    pdftk = next((candidate for candidate in pdftk_candidates if candidate and Path(candidate).exists()), None)
    if pdftk:
        command = [pdftk, str(source), "cat", f"{start_page}-{end_page}", "output", str(partial)]
    else:
        gs_candidates = [shutil.which("gs"), "/opt/homebrew/bin/gs", "/usr/local/bin/gs"]
        gs = next((candidate for candidate in gs_candidates if candidate and Path(candidate).exists()), None)
        if not gs:
            raise RuntimeError("Coursepath needs PDFtk or Ghostscript to make the lesson PDF")
        command = [
            gs,
            "-q",
            "-dNOPAUSE",
            "-dBATCH",
            "-dSAFER",
            "-sDEVICE=pdfwrite",
            f"-dFirstPage={start_page}",
            f"-dLastPage={end_page}",
            f"-sOutputFile={partial}",
            str(source),
        ]
    completed = subprocess.run(command, capture_output=True, text=True, timeout=120)
    if completed.returncode != 0 or not partial.exists() or partial.stat().st_size == 0:
        detail = (completed.stderr or completed.stdout or "PDF extraction failed").strip()
        raise RuntimeError(detail[-500:])
    os.replace(partial, destination)
    return destination, start_page, end_page


def build_portable_study_packet(
    course: dict[str, Any],
    selected: list[dict[str, Any]],
    recent_sessions: list[dict[str, Any]],
    include_review: bool,
    study_context: dict[str, Any] | None = None,
) -> str:
    """Build a self-contained prompt that works outside the local Coursepath app."""
    context = study_context if isinstance(study_context, dict) else {}
    priority = str(context.get("priority") or "").lower()
    paper_depth = {
        "required": "Required for the target paper: teach to durable working understanding and application, not just recognition.",
        "helpful": "Helpful for the target paper: establish a functional understanding of the named concepts, then go deeper where my answers expose a gap.",
        "optional": "Optional enrichment for the target paper: give a concise conceptual treatment unless I ask to go deeper.",
    }.get(priority)
    assignments = "\n".join(
        f"- `{section['id']}` — {section['title']} (PDF pages {section['start_page']}–{section['end_page']})\n"
        f"  - Current Coursepath status: {section.get('status', 'unstarted')}\n"
        f"  - Teaching depth: {paper_depth or section_teaching_depth(section)}\n"
        f"  - Progress-aware handling: {section_teaching_depth(section)}"
        for section in selected
    )
    recent_lines = "\n".join(
        f"- {portable_message_text(session.get('summary') or 'Prior Coursepath session')}"
        for session in recent_sessions
    ) or "- No prior Coursepath session summaries are recorded."
    review_instruction = (
        "Begin with a short retrieval review based on the progress summaries, then calibrate the lesson "
        "to what I actually remember."
        if include_review
        else "Skip the opening retrieval review unless a prerequisite gap becomes apparent."
    )
    paper_context = ""
    if context:
        concepts = context.get("concepts") if isinstance(context.get("concepts"), list) else []
        concept_line = ", ".join(portable_message_text(item) for item in concepts if str(item).strip())
        paper_context = f"""
# Why this material was assigned

- Target paper: {portable_message_text(context.get('paper_title') or 'Research paper')}
- Priority: {portable_message_text(priority or 'unspecified')}
- Reason: {portable_message_text(context.get('reason') or 'This material supports understanding of the paper.')}
- Concepts to emphasize: {concept_line or 'Use the assigned section title and source material to determine the central concepts.'}
"""
    return f"""Teach me the assigned course material using the PDF excerpt attached to this message.

# Course and goal

- Course: {portable_message_text(course.get('code'))} — {portable_message_text(course.get('name'))}
- Goal: understand the assigned material well enough to explain it, reason with it, and apply it—not merely recognize that I have seen it.
- {review_instruction}
- Teach interactively in coherent pieces and pause for my answers before moving on.
- Diagnose misconceptions instead of immediately revealing answers.
- Treat the attached PDF excerpt as the source material. Preserve important notation, diagrams, and distinctions, but organize the teaching rather than reciting it page by page.
- This handoff is meant to make mobile/on-the-go study useful. Prioritize the core ideas and intuition; it is fine if this chat does not cover every detail in the excerpt.

# Assigned material and teaching depth

{assignments}
{paper_context}

# Recent learning context

{recent_lines}

Start the lesson now. Briefly tell me the route you will take, then begin with the retrieval review or first concept as directed above."""


def prepare_study_handoff(
    course_id: str,
    target_pages: int,
    include_review: bool = True,
    section_ids: list[str] | None = None,
    study_context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    state = read_state()
    course = find_course(state, course_id)
    requested = set(section_ids or [])
    selected = [section for section in course["sections"] if section["id"] in requested]
    if requested and len(selected) != len(requested):
        raise ValueError("One or more requested sections do not exist")
    if not selected:
        selected = choose_next_sections(course, max(1, target_pages))
    if not selected:
        raise ValueError("No sections are available for this course")
    recent_sessions = [session for session in state["sessions"] if session["course_id"] == course_id][-2:]
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    handoff_path = HANDOFF_DIR / f"{stamp}-{course_id}-study.md"
    excerpt_start = min(int(section["start_page"]) for section in selected)
    excerpt_end = max(int(section["end_page"]) for section in selected)
    excerpt_name = f"{stamp}-{course_id}-pages-{excerpt_start}-{excerpt_end}.pdf"
    excerpt_path = HANDOFF_DIR / excerpt_name
    section_lines = "\n".join(
        f"- `{section['id']}` — {section['title']} (PDF pages {section['start_page']}–{section['end_page']})"
        for section in selected
    )
    recent_lines = "\n".join(f"- {session.get('summary', 'Prior session')}" for session in recent_sessions)
    if not recent_lines:
        recent_lines = "- No prior sessions recorded."
    content = f"""# Prepared study session: {course['code']}\n\nCourse: {course['name']}\nCourse ID: `{course_id}`\nPDF: `{resolve_material_path(course['source_path'])}`\nPage text: `{(MATERIALS_DIR / 'courses' / course_id / 'pages').resolve()}`\n\n## Assigned material\n\n{section_lines}\n\n## Recent session summaries\n\n{recent_lines}\n\n## Session contract\n\n- {'Start with a short retrieval review based on the recent summaries.' if include_review else 'Skip the retrieval review unless a prerequisite gap appears.'}\n- Teach interactively and pause for the learner's answers.\n- Load only the assigned page files plus narrowly needed prerequisites.\n- Do not mark exposure as mastery.\n- At the end, record covered and genuinely mastered sections with `tracker.py record-session`.\n"""
    handoff_path.write_text(content, encoding="utf-8")
    excerpt_error = ""
    try:
        excerpt_path, excerpt_start, excerpt_end = splice_study_pdf(course, selected, excerpt_path)
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as error:
        excerpt_error = str(error)
    portable_prompt = build_portable_study_packet(
        course,
        selected,
        recent_sessions,
        include_review,
        study_context,
    )
    prompt = (
        f"Start the prepared Coursepath study session in `{handoff_path.resolve()}`. "
        "Follow the project AGENTS.md teaching workflow, begin with the requested review, "
        "and update Coursepath only after I demonstrate what I understand."
    )
    return {
        "prompt": prompt,
        "portable_prompt": portable_prompt,
        "portable_char_count": len(portable_prompt),
        "excerpt_pdf_path": str(excerpt_path.resolve()) if not excerpt_error else "",
        "excerpt_pdf_name": excerpt_name if not excerpt_error else "",
        "excerpt_pdf_url": f"/api/handoffs/{urllib.parse.quote(excerpt_name)}" if not excerpt_error else "",
        "excerpt_page_count": excerpt_end - excerpt_start + 1,
        "excerpt_page_label": f"PDF pages {excerpt_start}–{excerpt_end}",
        "excerpt_error": excerpt_error,
        "handoff_path": str(handoff_path.resolve()),
        "sections": selected,
    }


def prepare_topic_handoff(paper_id: str, concept: str, reason: str = "") -> dict[str, Any]:
    state = read_state()
    paper = find_paper(state, paper_id)
    topic = concept.strip()[:300]
    if not topic:
        raise ValueError("Choose a topic to study")
    topic_reason = reason.strip()[:2000] or "This background is needed to understand the paper."
    paper_context = str(paper.get("paper_summary") or "No additional paper summary is available.").strip()
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    handoff_path = HANDOFF_DIR / f"{stamp}-{slugify(topic, 'topic')}-topic-study.md"
    content = f"""# Prepared standalone topic session: {topic}

Related paper: {paper['title']}
Paper ID: `{paper_id}`

## Topic to teach

{topic}

## Why it is needed

{topic_reason}

## Paper context

{paper_context}

## Session contract

- Teach this topic directly from general knowledge. Do not open, cite, or use imported course PDFs or extracted course page files.
- Use the paper context above only to focus the lesson; this is not a lesson about material from a course reader.
- Start from the conceptual basics, while briefly reviewing and then building on relevant knowledge the learner has already demonstrated.
- Teach interactively, explain one coherent idea at a time, and pause for the learner's answers.
- Diagnose misconceptions instead of merely revealing answers.
- This standalone topic is not tied to a tracked course section. Do not call `tracker.py record-session` and do not change any course progress.
"""
    handoff_path.write_text(content, encoding="utf-8")
    prompt = (
        f"Start the prepared Coursepath standalone-topic study session in `{handoff_path.resolve()}`. "
        "Teach the topic directly from general knowledge, do not use imported course materials, "
        "and do not update course progress."
    )
    return {
        "prompt": prompt,
        "handoff_path": str(handoff_path.resolve()),
        "topic": topic,
    }


def import_paper(body: bytes, filename: str, title: str) -> dict[str, Any]:
    validate_pdf_bytes(body)
    state = read_state()
    existing = {paper["id"] for paper in state["papers"]}
    paper_id = unique_id(slugify(title or Path(filename).stem, "paper"), existing)
    paper_dir = MATERIALS_DIR / "papers" / paper_id
    paper_dir.mkdir(parents=True, exist_ok=False)
    destination = paper_dir / "source.pdf"
    destination.write_bytes(body)
    page_count = pdf_page_count(destination)
    extraction = extract_pdf_pages(destination, paper_dir / "pages", page_count)
    paper = {
        "id": paper_id,
        "title": title.strip() or pdf_title(destination) or Path(filename).stem or "Untitled paper",
        "source_path": str(destination.relative_to(MATERIALS_DIR)),
        "page_count": page_count,
        "extraction": extraction,
        "status": "awaiting_analysis",
        "paper_summary": "",
        "recommendations": [],
        "uncovered_prerequisites": [],
        "created_at": now_iso(),
    }
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    handoff_path = HANDOFF_DIR / f"{stamp}-{paper_id}-paper-map.md"
    course_lines = "\n".join(
        f"- `{course['id']}` — {course['code']}: {course['name']} ({course['page_count']} PDF pages)"
        for course in state["courses"]
    ) or "- No courses are currently imported. Import courses before running this analysis."
    content = f"""# Paper prerequisite map: {paper['title']}\n\nPaper ID: `{paper_id}`\nPaper PDF: `{destination.resolve()}`\nPaper page text: `{(paper_dir / 'pages').resolve()}`\n\n## Imported courses\n\n{course_lines}\n\n## Task\n\nIdentify the minimal set of exact sections/pages from the imported courses needed to understand this paper. Distinguish required, helpful, and optional material. Exclude material already marked mastered unless it needs review. Order the recommendations as a dependency graph: give each one a `study_order` stage and a `depends_on` list of prerequisite section IDs. Independent prerequisites may share a stage. Follow the research-paper workflow in `AGENTS.md`, write a plan matching `templates/paper-plan.schema.json`, and apply it with:\n\n```bash\npython3 tracker.py apply-paper-plan --paper {paper_id} --json PLAN_JSON\n```\n"""
    handoff_path.write_text(content, encoding="utf-8")
    prompt = (
        f"Analyze the research paper using the prepared Coursepath handoff in `{handoff_path.resolve()}`. "
        "Map its prerequisites to exact pages in my imported course readers and apply the resulting plan "
        "so it appears in the dashboard."
    )
    paper["handoff_path"] = str(handoff_path.resolve())
    paper["prompt"] = prompt
    state["papers"].append(paper)
    write_state(state)
    return {"paper": paper, "prompt": prompt, "handoff_path": str(handoff_path.resolve())}


def record_session(
    course_id: str,
    section_ids: list[str],
    mastered_ids: list[str],
    summary: str,
    mastery_evidence: dict[str, str] | None = None,
) -> dict[str, Any]:
    with LOCK:
        state = read_state()
        course = find_course(state, course_id)
        valid_ids = {section["id"] for section in course["sections"]}
        unknown = (set(section_ids) | set(mastered_ids)) - valid_ids
        if unknown:
            raise ValueError(f"Unknown section IDs: {', '.join(sorted(unknown))}")
        for section in course["sections"]:
            if section["id"] in section_ids and section["status"] != "mastered":
                section["status"] = "covered"
                section["updated_at"] = now_iso()
            if section["id"] in mastered_ids:
                section["status"] = "mastered"
                section["updated_at"] = now_iso()
        session = {
            "id": uuid.uuid4().hex[:12],
            "course_id": course_id,
            "section_ids": section_ids,
            "mastered_ids": mastered_ids,
            "mastery_evidence": mastery_evidence or {},
            "summary": summary.strip() or "Study session completed",
            "completed_at": now_iso(),
        }
        state["sessions"].append(session)
        state["sessions"] = state["sessions"][-200:]
        write_state(state)
        return session


def replace_sections(course_id: str, replacements: list[dict[str, Any]]) -> None:
    state = read_state()
    course = find_course(state, course_id)
    old_sections = course["sections"]
    new_sections: list[dict[str, Any]] = []
    for index, item in enumerate(replacements, start=1):
        start_page = max(1, int(item["start_page"]))
        end_page = min(course["page_count"], int(item["end_page"]))
        if end_page < start_page:
            raise ValueError(f"Invalid range for section {index}")
        overlap_statuses = []
        for old in old_sections:
            overlap = max(0, min(end_page, old["end_page"]) - max(start_page, old["start_page"]) + 1)
            if overlap >= max(1, (end_page - start_page + 1) // 2):
                overlap_statuses.append(old["status"])
        status = "unstarted"
        for candidate in ("mastered", "covered", "studying"):
            if candidate in overlap_statuses:
                status = candidate
                break
        new_sections.append(
            {
                "id": str(item.get("id") or f"{course_id}-{start_page:04d}"),
                "title": str(item.get("title") or f"Pages {start_page}–{end_page}"),
                "start_page": start_page,
                "end_page": end_page,
                "status": str(item.get("status") or status),
                "updated_at": now_iso(),
            }
        )
    course["sections"] = sorted(new_sections, key=lambda item: item["start_page"])
    write_state(state)


def refine_course_sections(course_id: str) -> int:
    state = read_state()
    course = find_course(state, course_id)
    pages_dir = MATERIALS_DIR / "courses" / course_id / "pages"
    replacements, source = infer_topic_sections(
        course_id, pages_dir, int(course["page_count"]), 10
    )
    for replacement in replacements:
        replacement.pop("status", None)
    replace_sections(course_id, replacements)
    state = read_state()
    find_course(state, course_id)["structure_source"] = source
    write_state(state)
    return len(replacements)


def apply_paper_plan(paper_id: str, plan: dict[str, Any]) -> None:
    state = read_state()
    paper = find_paper(state, paper_id)
    valid_priorities = {"required", "helpful", "optional"}
    recommendations = plan.get("recommendations", [])
    section_ids = {str(item.get("section_id", "")) for item in recommendations}
    normalized_recommendations = []
    for recommendation in recommendations:
        if recommendation.get("priority") not in valid_priorities:
            raise ValueError("Recommendation priority must be required, helpful, or optional")
        confidence = float(recommendation.get("confidence", 0))
        if not 0 <= confidence <= 1:
            raise ValueError("Recommendation confidence must be between 0 and 1")
        course = find_course(state, str(recommendation["course_id"]))
        section_id = str(recommendation.get("section_id", ""))
        section = next((item for item in course["sections"] if item["id"] == section_id), None)
        if section is None:
            raise ValueError(f"Unknown section in paper plan: {section_id}")
        start_page = int(recommendation.get("start_page", section["start_page"]))
        end_page = int(recommendation.get("end_page", section["end_page"]))
        if start_page < section["start_page"] or end_page > section["end_page"] or end_page < start_page:
            raise ValueError(f"Paper-plan pages must stay inside section {section_id}")
        depends_on = [str(value) for value in recommendation.get("depends_on", [])]
        if section_id in depends_on:
            raise ValueError(f"Paper-plan section cannot depend on itself: {section_id}")
        unknown_dependencies = [value for value in depends_on if value not in section_ids]
        if unknown_dependencies:
            raise ValueError(f"Unknown paper-plan dependencies for {section_id}: {', '.join(unknown_dependencies)}")
        study_order = int(recommendation.get("study_order", 1))
        if study_order < 1:
            raise ValueError("Paper-plan study_order must be at least 1")
        normalized = dict(recommendation)
        normalized["start_page"] = start_page
        normalized["end_page"] = end_page
        normalized["study_order"] = study_order
        normalized["depends_on"] = depends_on
        normalized_recommendations.append(normalized)

    by_section = {item["section_id"]: item for item in normalized_recommendations}
    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(section_id: str) -> None:
        if section_id in visited:
            return
        if section_id in visiting:
            raise ValueError("Paper-plan dependencies contain a cycle")
        visiting.add(section_id)
        recommendation = by_section[section_id]
        for dependency_id in recommendation["depends_on"]:
            dependency = by_section[dependency_id]
            if dependency["study_order"] >= recommendation["study_order"]:
                raise ValueError(
                    f"Dependency {dependency_id} must have an earlier study_order than {section_id}"
                )
            visit(dependency_id)
        visiting.remove(section_id)
        visited.add(section_id)

    for section_id in by_section:
        visit(section_id)
    paper["paper_summary"] = str(plan.get("paper_summary", ""))
    paper["recommendations"] = normalized_recommendations
    paper["uncovered_prerequisites"] = plan.get("uncovered_prerequisites", [])
    paper["status"] = "ready"
    paper["analyzed_at"] = now_iso()
    write_state(state)


class CoursepathHandler(BaseHTTPRequestHandler):
    server_version = "Coursepath/1.0"

    def log_message(self, format_string: str, *args: Any) -> None:
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), format_string % args))

    def send_json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, message: str, status: int = 400) -> None:
        self.send_json({"error": message}, status=status)

    def read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0"))
        return self.rfile.read(length)

    def read_json(self) -> dict[str, Any]:
        body = self.read_body()
        return json.loads(body.decode("utf-8")) if body else {}

    def trusted_mutation_request(self) -> bool:
        host = urllib.parse.urlparse(f"//{self.headers.get('Host', '')}")
        if host.hostname not in {"127.0.0.1", "localhost"} or host.port != self.server.server_address[1]:
            return False
        origin = self.headers.get("Origin")
        if origin and origin != "null":
            parsed_origin = urllib.parse.urlparse(origin)
            if (
                parsed_origin.scheme != "http"
                or parsed_origin.hostname not in {"127.0.0.1", "localhost"}
                or parsed_origin.port != self.server.server_address[1]
            ):
                return False
        return self.headers.get("Sec-Fetch-Site", "same-origin") != "cross-site"

    def serve_file(self, path: Path) -> None:
        if not path.exists() or not path.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        content = path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", mimetypes.guess_type(path.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            if path == "/api/health":
                self.send_json({"ok": True, "root": str(ROOT), "runtime_version": RUNTIME_VERSION})
                return
            if path == "/api/state":
                self.send_json(state_for_client())
                return
            if path == "/api/providers":
                self.send_json(provider_status())
                return
            if path == "/api/storage":
                self.send_json(storage_summary())
                return
            match = re.fullmatch(r"/api/courses/([^/]+)/pdf", path)
            if match:
                state = read_state()
                course = find_course(state, urllib.parse.unquote(match.group(1)))
                self.serve_file(resolve_material_path(course["source_path"]))
                return
            match = re.fullmatch(r"/api/papers/([^/]+)/pdf", path)
            if match:
                state = read_state()
                paper = find_paper(state, urllib.parse.unquote(match.group(1)))
                self.serve_file(resolve_material_path(paper["source_path"]))
                return
            match = re.fullmatch(r"/api/handoffs/([^/]+\.pdf)", path)
            if match:
                filename = urllib.parse.unquote(match.group(1))
                candidate = (HANDOFF_DIR / filename).resolve()
                if HANDOFF_DIR.resolve() not in candidate.parents:
                    self.send_error(HTTPStatus.FORBIDDEN)
                    return
                self.serve_file(candidate)
                return
            if path == "/":
                self.serve_file(STATIC_DIR / "index.html")
                return
            if path.startswith("/static/"):
                relative = Path(path.removeprefix("/static/"))
                candidate = (STATIC_DIR / relative).resolve()
                if STATIC_DIR.resolve() not in candidate.parents:
                    self.send_error(HTTPStatus.FORBIDDEN)
                    return
                self.serve_file(candidate)
                return
            self.send_error(HTTPStatus.NOT_FOUND)
        except (KeyError, ValueError, RuntimeError) as error:
            self.send_error_json(str(error), 404 if isinstance(error, KeyError) else 400)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if not self.trusted_mutation_request():
                self.send_error_json("Coursepath rejected a cross-site request", 403)
                return
            if path == "/api/courses/import":
                body = self.read_body()
                if not body:
                    raise ValueError("Choose a PDF to import")
                filename = self.headers.get("X-Filename", "course.pdf")
                course = import_uploaded_course(
                    body,
                    filename=filename,
                    code=query.get("code", [""])[0],
                    name=query.get("name", [""])[0],
                    chunk_size=int(query.get("chunk_size", ["10"])[0]),
                )
                self.send_json({"course": course}, 201)
                return
            if path == "/api/papers/import":
                body = self.read_body()
                if not body:
                    raise ValueError("Choose a PDF to import")
                result = import_paper(
                    body,
                    filename=self.headers.get("X-Filename", "paper.pdf"),
                    title=query.get("title", [""])[0],
                )
                self.send_json(result, 201)
                return
            if path == "/api/sessions/prepare":
                payload = self.read_json()
                result = prepare_study_handoff(
                    str(payload["course_id"]),
                    int(payload.get("pages", 10)),
                    bool(payload.get("include_review", True)),
                    [str(item) for item in payload.get("section_ids", [])],
                    payload.get("study_context") if isinstance(payload.get("study_context"), dict) else None,
                )
                self.send_json(result, 201)
                return
            if path == "/api/sessions/prepare-topic":
                payload = self.read_json()
                result = prepare_topic_handoff(
                    str(payload.get("paper_id", "")),
                    str(payload.get("concept", "")),
                    str(payload.get("reason", "")),
                )
                self.send_json(result, 201)
                return
            match = re.fullmatch(r"/api/providers/(chatgpt|claude)/connect", path)
            if match:
                connect_provider(match.group(1))
                self.send_json({"started": True}, 202)
                return
            if path == "/api/threads/start":
                payload = self.read_json()
                chat_thread = create_chat_thread(
                    str(payload.get("provider", "chatgpt")),
                    str(payload.get("title", "Study chat")),
                    str(payload.get("prompt", "")),
                    str(payload["course_id"]) if payload.get("course_id") else None,
                    str(payload["paper_id"]) if payload.get("paper_id") else None,
                    payload.get("teaching_style"),
                    [str(item) for item in payload.get("section_ids", [])],
                )
                self.send_json({"thread": chat_thread}, 201)
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/messages", path)
            if match:
                payload = self.read_json()
                chat_thread = send_chat_message(
                    urllib.parse.unquote(match.group(1)),
                    str(payload.get("message", "")),
                    payload.get("teaching_style"),
                )
                self.send_json({"thread": chat_thread}, 202)
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/stop", path)
            if match:
                chat_thread = stop_chat_thread(urllib.parse.unquote(match.group(1)))
                self.send_json({"thread": chat_thread})
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/teaching-style", path)
            if match:
                payload = self.read_json()
                chat_thread = update_thread_teaching_style(
                    urllib.parse.unquote(match.group(1)), payload.get("teaching_style")
                )
                self.send_json({"thread": chat_thread})
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/rename", path)
            if match:
                payload = self.read_json()
                chat_thread = rename_chat_thread(
                    urllib.parse.unquote(match.group(1)), str(payload.get("title", ""))
                )
                self.send_json({"thread": chat_thread})
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/archive", path)
            if match:
                payload = self.read_json()
                chat_thread = archive_chat_thread(
                    urllib.parse.unquote(match.group(1)), bool(payload.get("archived", True))
                )
                self.send_json({"thread": chat_thread})
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/web-handoff", path)
            if match:
                payload = self.read_json()
                result = build_web_handoff(
                    urllib.parse.unquote(match.group(1)), str(payload.get("target", "chatgpt"))
                )
                self.send_json(result, 201)
                return
            match = re.fullmatch(r"/api/threads/([^/]+)/mobile-checkpoint/(preview|apply)", path)
            if match:
                payload = self.read_json()
                thread_id = urllib.parse.unquote(match.group(1))
                checkpoint_text = str(payload.get("checkpoint", ""))
                if match.group(2) == "preview":
                    self.send_json({"checkpoint": parse_mobile_checkpoint(thread_id, checkpoint_text)})
                else:
                    if payload.get("confirmed") is not True:
                        raise ValueError("Confirm the reviewed checkpoint before applying it")
                    self.send_json(apply_mobile_checkpoint(thread_id, checkpoint_text), 201)
                return
            match = re.fullmatch(r"/api/courses/([^/]+)/sections/([^/]+)", path)
            if match:
                section = update_section(
                    urllib.parse.unquote(match.group(1)),
                    urllib.parse.unquote(match.group(2)),
                    self.read_json(),
                )
                self.send_json({"section": section})
                return
            self.send_error(HTTPStatus.NOT_FOUND)
        except KeyError as error:
            self.send_error_json(str(error), 404)
        except (ValueError, RuntimeError, subprocess.CalledProcessError, json.JSONDecodeError) as error:
            detail = str(error)
            if isinstance(error, subprocess.CalledProcessError):
                detail = error.stderr.strip() or "PDF processing failed"
            self.send_error_json(detail, 400)


def serve(host: str, port: int, should_open: bool) -> None:
    ensure_layout()
    create_daily_state_backup()
    recover_interrupted_threads()
    server = ThreadingHTTPServer((host, port), CoursepathHandler)
    url = f"http://{host}:{server.server_address[1]}"
    print(f"Coursepath is running at {url}")
    print("Press Ctrl+C to stop.")
    if should_open:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def comma_list(value: str | None) -> list[str]:
    return [item.strip() for item in (value or "").split(",") if item.strip()]


def main() -> None:
    parser = argparse.ArgumentParser(description="Coursepath local learning tracker")
    subparsers = parser.add_subparsers(dest="command", required=True)

    serve_parser = subparsers.add_parser("serve", help="Run the local dashboard")
    serve_parser.add_argument("--host", default="127.0.0.1")
    serve_parser.add_argument("--port", type=int, default=8765)
    serve_parser.add_argument("--open", action="store_true")

    subparsers.add_parser("list-courses", help="List imported courses")

    set_parser = subparsers.add_parser("set-section", help="Set one section's status")
    set_parser.add_argument("course")
    set_parser.add_argument("section")
    set_parser.add_argument("status", choices=sorted(VALID_STATUSES))

    session_parser = subparsers.add_parser("record-session", help="Record a completed study session")
    session_parser.add_argument("--course", required=True)
    session_parser.add_argument("--sections", required=True)
    session_parser.add_argument("--mastered", default="")
    session_parser.add_argument("--summary", default="Study session completed")

    replace_parser = subparsers.add_parser("replace-sections", help="Replace rough chunks with real sections")
    replace_parser.add_argument("--course", required=True)
    replace_parser.add_argument("--json", required=True, type=Path)

    refine_parser = subparsers.add_parser("refine-sections", help="Infer topic sections from the reader contents")
    refine_parser.add_argument("--course", required=True)

    plan_parser = subparsers.add_parser("apply-paper-plan", help="Apply an analyzed prerequisite plan")
    plan_parser.add_argument("--paper", required=True)
    plan_parser.add_argument("--json", required=True, type=Path)

    arguments = parser.parse_args()
    ensure_layout()

    if arguments.command == "serve":
        serve(arguments.host, arguments.port, arguments.open)
    elif arguments.command == "list-courses":
        state = state_for_client()
        if not state["courses"]:
            print("No courses imported.")
        for course in state["courses"]:
            print(f"{course['id']}: {course['code']} — {course['name']} ({course['metrics']['coverage']}% covered)")
    elif arguments.command == "set-section":
        section = update_section(arguments.course, arguments.section, {"status": arguments.status})
        print(json.dumps(section, indent=2))
    elif arguments.command == "record-session":
        session = record_session(
            arguments.course,
            comma_list(arguments.sections),
            comma_list(arguments.mastered),
            arguments.summary,
        )
        print(json.dumps(session, indent=2))
    elif arguments.command == "replace-sections":
        replacements = json.loads(arguments.json.read_text(encoding="utf-8"))
        replace_sections(arguments.course, replacements)
        print(f"Replaced sections for {arguments.course}")
    elif arguments.command == "refine-sections":
        count = refine_course_sections(arguments.course)
        print(f"Refined {arguments.course} into {count} topic sections")
    elif arguments.command == "apply-paper-plan":
        plan = json.loads(arguments.json.read_text(encoding="utf-8"))
        apply_paper_plan(arguments.paper, plan)
        print(f"Applied prerequisite plan for {arguments.paper}")


if __name__ == "__main__":
    main()
