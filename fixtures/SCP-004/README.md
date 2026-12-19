# Fixture pair for the seam rule.

Replay shape: `base/` is the starting tree. The approval harness
commits the scope manifest (wide allow `src/**` plus the approval
files, `uc = "add-parser-variant"`) and the seam from
`base/.swe/seams/add-parser-variant.toml` before the candidate is
built, so the wide scope alone cannot distinguish the sides.

- `red/src/other/source.txt` edits a path inside the wide scope
  but outside the seam allow globs: the scope check passes and
  the seam check blocks it.
- `green/src/parser/source.txt` edits a path inside the seam:
  both checks pass.
