# Coursepath project instructions

This project is a local learning tracker whose state is shared across fresh Codex chats.

## Core workflow

- Read the configured state file before a study session or paper-prerequisite analysis (`$COURSEPATH_STATE_DIR/state.json`, defaulting to `data/state.json`).
- Course PDFs live under `$COURSEPATH_MATERIALS_DIR/courses/<course-id>/source.pdf` (default `data/courses/...`).
- Extracted, page-addressable text lives under `$COURSEPATH_MATERIALS_DIR/courses/<course-id>/pages/NNNN.txt`.
- Prepared study and paper-analysis handoffs live under `$COURSEPATH_HANDOFF_DIR` (default `handoffs/`).
- Keep context small: open only the assigned pages and a small amount of adjacent material. Do not load an entire reader into the conversation unless necessary.

## Teaching sessions

When the user pastes a prepared study handoff:

1. Read the referenced handoff, state, and assigned page files.
2. Begin with a short retrieval review of the recent material listed in the handoff.
3. Teach interactively. Explain one coherent idea at a time, ask the learner to reason or predict, and wait for their response before moving on.
4. Diagnose misconceptions rather than merely revealing answers.
5. At the end, give a compact recap and update Coursepath with `tracker.py`.

Use these learner-facing status names consistently. The values in parentheses
are legacy storage keys and should not appear in teaching prompts:

- **Not started** (`unstarted`): not taught.
- **In progress** (`studying`): session began but did not finish.
- **Skimmed** (`covered`): the material was taught or read, but understanding has not been demonstrated.
- **Done** (`mastered`): the learner answered substantive retrieval/application questions correctly. Do not infer Done from exposure alone.

Record the session with:

```bash
python3 tracker.py record-session --course COURSE_ID --sections SECTION_IDS --mastered MASTERED_IDS --summary "SHORT SUMMARY"
```

`SECTION_IDS` and `MASTERED_IDS` are comma-separated legacy CLI arguments. Omit `--mastered` when nothing reached Done.

## Course structure

Imports use a detected table of contents to create topic-level sections when possible, and fall back to page-sized chunks when the document has no usable contents. If the inferred structure needs correction, inspect the reader and replace it with `templates/sections.example.json` and:

```bash
python3 tracker.py replace-sections --course COURSE_ID --json SECTIONS_JSON
```

To rerun the local table-of-contents inference after replacing a reader, use:

```bash
python3 tracker.py refine-sections --course COURSE_ID
```

Preserve existing status when a replacement section substantially overlaps an old one.

## Research-paper prerequisite analysis

When the user pastes a paper-analysis handoff:

1. Read the paper and identify concepts, mathematical tools, domain assumptions, methods, and notation that are genuinely required to follow it.
2. Search across the imported course page files. Prefer the course's own terminology and cite exact PDF page ranges.
3. Compute a minimal useful path. Do not recommend every remotely related section.
4. Distinguish `required`, `helpful`, and `optional` material, and include a confidence value from 0 to 1.
5. Order the recommendations as a dependency graph. Give each recommendation a `study_order` stage and a `depends_on` list of section IDs. Independent prerequisites may share a stage; a section must appear after every section it depends on.
6. Do not mark recommended course material as Skimmed or Done.
7. Write a plan matching `templates/paper-plan.schema.json`, then apply it:

```bash
python3 tracker.py apply-paper-plan --paper PAPER_ID --json PLAN_JSON
```

State uncertainties explicitly, especially when PDF text extraction is poor or a prerequisite is implicit.

## Safety and file handling

- When asked to delete or remove a file or folder, move it to the macOS Trash by default. Do not use `rm` or `rm -rf` unless the user explicitly requests permanent deletion.
- Do not redistribute imported course materials. Treat the PDFs as user-provided private study material.
