---
slug: your-slug
status: draft # draft | shaped | completed. Committing `shaped` hands the spec off; this branch becomes the Parent Branch.
followup_count: 0
tasks:
  - id: first-task
    title: Short title of the Task
    acceptance: [AC-1, AC-2]
  - id: second-task
    title: Another Task
    depends_on: [first-task]
    acceptance: [AC-3]
---

# Spec: your title

## Acceptance criteria

Each criterion has a stable ID and belongs to exactly one Task. Write each as one list item starting with its ID.

- **AC-1**: What must be true.
- **AC-2**: What must be true.
- **AC-3**: What must be true.

## Allowed File Scope

## Decision Boundaries
