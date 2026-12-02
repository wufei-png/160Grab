import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest


def test_browser_staging_excludes_installer_links_from_release(tmp_path):
    source = tmp_path / "cache"
    (source / ".links").mkdir(parents=True)
    (source / ".links" / "installer").write_text("/synthetic/private/build/path")
    (source / "chromium").mkdir()
    (source / "chromium" / "runtime").write_bytes(b"browser")
    bundle = tmp_path / "bundle"
    helper = (
        Path(__file__).resolve().parents[1] / "packaging" / "playwright_browsers.py"
    )
    subprocess.run(
        [
            sys.executable,
            str(helper),
            "sync-into-bundle",
            "--source",
            str(source),
            "--bundle-root",
            str(bundle),
        ],
        check=True,
    )
    target = bundle / "playwright" / "driver" / "package" / ".local-browsers"
    assert (target / "chromium" / "runtime").read_bytes() == b"browser"
    assert not (target / ".links").exists()


@pytest.mark.parametrize(
    "script,command",
    [
        ("build-macos.sh", ["bash"]),
        ("build-windows.ps1", ["pwsh", "-NoProfile", "-File"]),
    ],
)
@pytest.mark.parametrize("fail_freeze", [True, False])
def test_release_build_propagates_tool_failures(tmp_path, script, command, fail_freeze):
    if not shutil.which(command[0]) or (command[0] == "bash" and os.name == "nt"):
        pytest.skip(f"{script} requires {command[0]} on a supported host")

    packaging = tmp_path / "packaging"
    packaging.mkdir()
    shutil.copy2(Path(__file__).resolve().parents[1] / "packaging" / script, packaging)
    stub = tmp_path / "stub.py"
    stub.write_text(
        "import json, os, sys\n"
        "with open('calls.jsonl', 'a') as log:\n"
        "    print(json.dumps(sys.argv[1:]), file=log)\n"
        "if 'pyinstaller' in sys.argv and os.environ['FAIL_FREEZE'] == '1':\n"
        "    sys.exit(17)\n",
        encoding="utf-8",
    )
    if os.name == "nt":
        (tmp_path / "uv.cmd").write_text(f'@"{sys.executable}" "%~dp0stub.py" %*\n')
    else:
        fake_uv = tmp_path / "uv"
        fake_uv.write_text('#!/bin/sh\nexec "$TEST_PYTHON" "$TEST_UV_STUB" "$@"\n')
        fake_uv.chmod(0o755)

    result = subprocess.run(
        [*command, str(packaging / script)],
        cwd=tmp_path,
        env={
            **os.environ,
            "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"],
            "TEST_PYTHON": sys.executable,
            "TEST_UV_STUB": str(stub),
            "FAIL_FREEZE": str(int(fail_freeze)),
        },
        capture_output=True,
        text=True,
        timeout=60,
    )
    calls = [
        json.loads(line) for line in (tmp_path / "calls.jsonl").read_text().splitlines()
    ]
    assert all("--locked" in args for args in calls)
    if fail_freeze:
        assert result.returncode != 0
        assert "pyinstaller" in calls[-1]
    else:
        assert result.returncode == 0, result.stderr
        assert "packaging/build_release.py" in calls[-1]
