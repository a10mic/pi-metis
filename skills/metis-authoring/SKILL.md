---
name: metis-authoring
description: Guidelines for authoring concise, verifiable Pi skills and rules without bloating context.
---

# Metis Skill & Rule Authoring

When capturing reusable workflows in `.pi/skills/<name>/SKILL.md`:

1. **Keep it under 15 KB** and focused on a single workflow.
2. Include `name`, `description`, and an optional `verify_cmd` in frontmatter so outcomes can be deterministically checked.
3. Prefer concrete commands, file paths, and failure pitfalls over generic prose.
4. Never store API keys, bearer tokens, passwords, or `.env` secrets.
