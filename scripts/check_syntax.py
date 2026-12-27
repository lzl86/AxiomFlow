"""Read-only Python/ESM syntax baseline. Run: python scripts/check_syntax.py."""
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE_DIRS = {"public", "scripts", "tests", "tools"}
EXCLUDED = {"vendor", "materials", "node_modules", "__pycache__", ".venv", "venv"}


def sources():
    """Scan project code, including tests, without walking data folders or dependencies."""
    for folder, subdirs, files in os.walk(ROOT):
        current = Path(folder)
        if current == ROOT:
            subdirs[:] = sorted(SOURCE_DIRS.intersection(subdirs))
        else:
            subdirs[:] = sorted(set(subdirs) - EXCLUDED)
        for name in sorted(files):
            if name.endswith((".py", ".js", ".mjs")) and not name.endswith(".min.js"):
                yield current / name


def check_module(node, source):
    # Explicit module mode avoids automatic .js format detection.
    return subprocess.run(
        [node, "--input-type=module", "--check"],
        input=source,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        cwd=ROOT,
        timeout=20,
    )


def main():
    node = shutil.which("node")
    if not node:
        print("FAIL: Node.js is not available on PATH.", file=sys.stderr)
        return 1

    failures = 0
    try:
        valid = check_module(node, "export {};")
        invalid = check_module(node, "try {} finally {} finally {}")
        if valid.returncode != 0 or invalid.returncode == 0 or "SyntaxError" not in invalid.stderr:
            print("FAIL: Node syntax-check self-test failed.", file=sys.stderr)
            return 1
        print("PASS: checker accepts valid ESM and rejects invalid syntax")

        for filename in sources():
            try:
                source = filename.read_text(encoding="utf-8-sig")
                if filename.suffix == ".py":
                    compile(source, str(filename), "exec", dont_inherit=True)
                else:
                    result = check_module(node, source)
                    if result.returncode:
                        failures += 1
                        print(f"FAIL: {filename.relative_to(ROOT)}\n{result.stderr}", file=sys.stderr)
                        continue
                print(f"PASS: {filename.relative_to(ROOT)}")
            except (SyntaxError, UnicodeError) as error:
                failures += 1
                print(f"FAIL: {filename.relative_to(ROOT)}: {error}", file=sys.stderr)
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"FAIL: unable to complete checks: {error}", file=sys.stderr)
        return 1

    print(f"Syntax baseline: {'FAILED' if failures else 'PASSED'}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
