`kanvas.py`, `kanvas.html` and `SKILL.md` are vendored from https://github.com/XMihura/Kanvas (`main`,
retrieved 2026-12-16): sha256 `b653aaf527a5…` (kanvas.py), `e9f8f5b8a6b1…` (kanvas.html, full
`e9f8f5b8a6b137618aea5fd826c38bd1967b0e184ea027dc7e1eaf1d70efdcd1`), `8c3e6b89c107…`
(skill/SKILL.md).

`kanvas.html` is not edited in place: `lib/kanvas-html.ts` replaces Kanvas' local-store boot with the plugin's
`bbStore` at request time (it fails fast if either anchor is missing). Re-vendoring a newer upstream
file only needs that script to still match its two anchors.

`kanvas.py` and `SKILL.md` are written verbatim by the Kanvas page's **Create Kanvas board**
(`kanvas_init` RPC) into a project's `.agents/skills/kanvas/` (and `SKILL.md` into
`.claude/skills/kanvas/`), matching `kanvas init`; `kanvas.html` is written there unpatched.
