# Third-Party Attribution Notice

## ResumeSkills

The runtime tailoring, ATS keyword/evidence analysis, single-column formatting, and cover-letter structure rules in `documents/skills.ts` incorporate workflow patterns and checklists adapted from **paramchoudhary/resumeskills**, licensed under the **MIT License**:

- `resume-tailor`: role-relevance reordering, truthful summary/skills tailoring, and truth-vs-tailoring guardrails
- `resume-ats-optimizer`: categorized keyword extraction, match scoring, formatting checklist, and keyword stuffing guard
- `resume-formatter`: single-column ATS-safe layout, standard section headers, margins, fonts, and spacing rules
- `cover-letter-generator`: opening-hook guidance, evidence-backed body structure, gap framing, and direct closing rules

## Text Hygiene and Natural Writing

The deterministic Unicode cleaning and zero-LLM stylometry estimator in `documents/hygiene.ts` are ported to TypeScript from the local `clean-user-facing-text` skill (`text_unicode.py` and `score_stylometry.py`, MIT License). The natural-writing cleanup patterns follow the local `humanizer` skill (MIT License).
