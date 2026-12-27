"""Run local, disposable regression checks. Add --browser for the Playwright suite."""

import argparse
from importlib.util import find_spec
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", action="store_true", help="also exercise the UI in Chromium")
    args = parser.parse_args()

    node = shutil.which("node")
    if not node:
        parser.error("Node.js 22.7+ is needed for the JavaScript checks.")
    if find_spec("pypdf") is None or (args.browser and find_spec("playwright") is None):
        requirements = "requirements-test.txt" if args.browser else "requirements.txt"
        parser.error(f"Missing dependencies. Run python -m pip install -r {requirements}")

    js_tests = sorted(str(path.relative_to(ROOT)) for path in (ROOT / "tests").glob("*.mjs"))
    if not js_tests:
        parser.error("No JavaScript tests found.")
    discover = [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v", "-p"]
    checks = [
        [sys.executable, "scripts/check_syntax.py"],
        [*discover, "test_*.py"],
        [node, "--test", *js_tests],
    ]
    if args.browser:
        checks.append([*discover, "browser_*.py"])

    with tempfile.TemporaryDirectory(prefix="axiomflow-check-") as tmp:
        env = dict(os.environ, AXIOMFLOW_DATA_DIR=tmp, PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
        # Keep traffic to the disposable HTTP servers on this machine, even with a corporate proxy.
        bypass = env.get("no_proxy", env.get("NO_PROXY", ""))
        env["NO_PROXY"] = ",".join(filter(None, [bypass, "localhost", "127.0.0.1", "::1"]))
        if "no_proxy" in env:
            env["no_proxy"] = env["NO_PROXY"]
        for command in checks:
            print(f"\n>>> {' '.join(command)}", flush=True)
            result = subprocess.run(command, cwd=ROOT, env=env)
            if result.returncode:
                return result.returncode
    print("\nAll requested checks passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
