import runpy
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

import store


_SCRIPT = Path(__file__).with_name("run.py")


class PublicErrorTest(unittest.TestCase):
    def test_invalid_selection_reports_only_the_safe_message(self):
        result = subprocess.run([sys.executable, _SCRIPT, "restore", "private-fixture-name"],
                                capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stderr.strip(), "Invalid snapshot ID")
        self.assertNotIn("private-fixture-name", result.stdout)

    def test_unexpected_error_keeps_private_details_out_of_logs(self):
        with patch.object(sys, "argv", ["run.py", "restore", "daily/2026-12-02"]), \
                patch.object(store, "fetch", side_effect=ValueError("private-fixture-value")), \
                redirect_stdout(StringIO()) as stdout, self.assertRaises(SystemExit) as error:
            runpy.run_path(str(_SCRIPT), run_name="__main__")
        self.assertIn("Recovery operation failed", str(error.exception))
        self.assertNotIn("private-fixture-value", str(error.exception) + stdout.getvalue())
