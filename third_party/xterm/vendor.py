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
            (ASSETS/'xterm.css').write_bytes(archive.extractfile('package/css/xterm.css').read())
        (HERE/notice).write_text(license_text, encoding='utf-8')
        banner = '/*!\n' + ''.join(' * ' + line + '\n' if line else ' *\n' for line in license_text.rstrip().splitlines()) + ' */\n'
        (ASSETS/f'{target}.js').write_text(banner + source, encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('xterm', type=Path)
    parser.add_argument('fit', type=Path)
    args = parser.parse_args()
    for package, spec in zip((args.xterm, args.fit), PACKAGES):
        vendor(package, *spec)
