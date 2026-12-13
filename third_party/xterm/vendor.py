"""Recreate the embedded terminal assets from the pinned npm tarballs."""
import argparse
import base64
import hashlib
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSETS = HERE.parents[1] / 'codex-rs/cli/src/agents_web'
PACKAGES = (
    ('xterm', 'xterm', 'LICENSE-xterm',
     'TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg=='),
    ('addon-fit', 'xterm-fit', 'LICENSE-addon-fit',
     'jYcgT6xtVYhnhgxh3QgYDnnNMYTcf8ElbxxFzX0IZo+vabQqSPAjC3c1wJrKB5E19VwQei89QCiZZP86DCPF7g=='),
    ('addon-search', 'xterm-search', 'LICENSE-addon-search',
     '9OeuBFu0/uZJPu+9AHKY6g/w0Czyb/Ut0A5t79I4ULoU4IfU5BEpPFVGQxP4zTTMdfZEYkVIRYbHBX1xWwjeSA=='),
)


def vendor(tarball, module, target, notice, digest):
    if base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode() != digest:
        raise ValueError(f'Unexpected {module} tarball digest')
    with tarfile.open(tarball) as archive:
        license_text = archive.extractfile('package/LICENSE').read().decode()
        source = archive.extractfile(f'package/lib/{module}.mjs').read().decode()
        trailer = f'//# sourceMappingURL={module}.mjs.map'
        if not source.rstrip().endswith(trailer):
            raise ValueError(f'Unexpected {module} source map trailer')
        source = source[:source.rindex(trailer)]
        if module == 'xterm':
            color = 't.setAttribute("style",`${t.getAttribute("style")||""}${e};`)'
            if source.count('createElement("style")') != 3 or source.count(color) != 1:
                raise ValueError('Review terminal stylesheet adapters for this release')
            source = source.replace('createElement("style")', 'createElement("xterm-stylesheet")')
            source = source.replace(color, 'const i=e.indexOf(":");t.style.setProperty(e.slice(0,i),e.slice(i+1))')
            # A shortcut can move focus before this textarea receives the matching keyup.
            blur = '_handleTextAreaBlur(){'
            if source.count(blur) != 1:
                raise ValueError('Review terminal key tracking on blur for this release')
            reset_keys = (
                'this._keyDownSeen=false;'
                'this._keyDownHandled=false;'
                'this._keyPressHandled=false;'
            )
            source = source.replace(blur, blur + reset_keys)
            # A hidden renderer can still report the canvas height from before a resize.
            # The scrollbar and scrollback must both use the current number of rows.
            viewport_height = 'height:this._renderService.dimensions.css.canvas.height,scrollHeight:'
            if source.count(viewport_height) != 1:
                raise ValueError('Review terminal viewport dimensions for this release')
            source = source.replace(viewport_height,
                                    'height:this._renderService.dimensions.css.cell.height*this._bufferService.rows,scrollHeight:')
            (ASSETS/'xterm.css').write_bytes(archive.extractfile('package/css/xterm.css').read())
        if module == 'addon-search':
            # A redraw or an alternate-buffer switch may leave the cursor in the same cell.
            on_line_feed = 'this._terminal.onLineFeed(()=>this._destroyLinesCache())'
            if source.count(on_line_feed) != 1:
                raise ValueError('Review search line cache invalidation for this release')
            source = source.replace(on_line_feed, 'this._terminal.onWriteParsed(()=>this._destroyLinesCache())')
        (HERE/notice).write_text(license_text, encoding='utf-8')
        banner = '/*!\n' + ''.join(' * ' + line + '\n' if line else ' *\n' for line in license_text.rstrip().splitlines()) + ' */\n'
        (ASSETS/f'{target}.js').write_text(banner + source, encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('xterm', type=Path)
    parser.add_argument('fit', type=Path)
    parser.add_argument('search', type=Path, nargs='?')
    args = parser.parse_args()
    for package, spec in zip((args.xterm, args.fit, args.search), PACKAGES):
        if package is not None:
            vendor(package, *spec)
