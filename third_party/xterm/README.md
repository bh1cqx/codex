# Terminal browser assets

The web console embeds the ESM distribution and stylesheet from `@xterm/xterm` 6.0.0 and the ESM distributions from `@xterm/addon-fit` 0.11.0 and `@xterm/addon-search` 0.16.0. Their MIT notices are included here and in the distributed assets. [xterm.js](https://github.com/xtermjs/xterm.js)

Run `python3 third_party/xterm/vendor.py <xterm-tarball> <addon-fit-tarball> <addon-search-tarball>` to verify the pins and regenerate the assets.

The files under `codex-rs/cli/src/agents_web` omit source map trailers. In `lib/xterm.mjs`, the three occurrences of `createElement("style")` are replaced with `createElement("xterm-stylesheet")`. Cell colors use `CSSStyleDeclaration.setProperty` in place of a string `style` attribute. The terminal panel implements that element with a constructed stylesheet for compatibility with the console's same-origin content security policy.

The search addon invalidates its cached lines on `onWriteParsed`. This covers in-place redraws and switches between the shell and an editor's alternate buffer, even when the cursor stays in the same cell.

The terminal clears its keydown and keypress flags when its input loses focus. A shortcut can move focus to another shell before keyup. Clearing the flags lets the original shell accept text from an input method or software keyboard when focus returns.

| Package | npm tarball integrity |
| --- | --- |
| `@xterm/xterm@6.0.0` | `sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==` |
| `@xterm/addon-fit@0.11.0` | `sha512-jYcgT6xtVYhnhgxh3QgYDnnNMYTcf8ElbxxFzX0IZo+vabQqSPAjC3c1wJrKB5E19VwQei89QCiZZP86DCPF7g==` |
| `@xterm/addon-search@0.16.0` | `sha512-9OeuBFu0/uZJPu+9AHKY6g/w0Czyb/Ut0A5t79I4ULoU4IfU5BEpPFVGQxP4zTTMdfZEYkVIRYbHBX1xWwjeSA==` |
