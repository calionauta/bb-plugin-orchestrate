`kanvas.html` is vendored from https://github.com/XMihura/Kanvas (`main`, retrieved 2026-12-16,
sha256 `e9f8f5b8a6b137618aea5fd826c38bd1967b0e184ea027dc7e1eaf1d70efdcd1`).

It is not edited in place: `lib/kanvas-html.ts` replaces Kanvas' local-store boot with the plugin's
`bbStore` at request time (it fails fast if either anchor is missing). Re-vendoring a newer upstream
file only needs that script to still match its two anchors.
