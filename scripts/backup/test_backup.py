import json
import os
import runpy
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import database
import media
import store
from errors import BackupError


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


class StorageMetadataTest(unittest.TestCase):
    def test_incomplete_inventory_fails_before_download(self):
        for metadata in (None, {}, {"size": 1}, {"size": 1, "eTag": '"x"'},
                         {"size": -1, "eTag": '"x"', "mimetype": "audio/wav"}):
            with self.subTest(metadata=metadata), TemporaryDirectory() as tmp, patch.object(media, "_download") as get:
                directory = Path(tmp)
                inventory = {"buckets": [{"id": "fixture", "public": True}],
                             "objects": [{"bucket_id": "fixture", "name": "private-file", "metadata": metadata}]}
                (directory / "storage.json").write_text(json.dumps(inventory))
                with self.assertRaisesRegex(BackupError, "Source Storage object metadata") as error:
                    media.capture(directory)
                self.assertNotIn("private-file", str(error.exception))
                get.assert_not_called()


class ReaderTLSTest(unittest.TestCase):
    def test_pooler_requires_verified_tls_with_the_supabase_ca(self):
        for suffix in ("", "?sslmode=require", "?sslmode=disable&sslrootcert=fixture.pem"):
            uri = "postgresql://reader@aws-0-example.pooler.supabase.com:5432/postgres" + suffix
            with self.subTest(suffix=suffix), patch.dict(os.environ, {"PGDATABASE": uri}, clear=True):
                env = database._environment()
                self.assertEqual(env["PGSSLMODE"], "verify-full")
                self.assertEqual(env["PGGSSENCMODE"], "disable")
                self.assertEqual(Path(env["PGSSLROOTCERT"]), _SCRIPT.parents[2] / "backend/src/db/prod-ca-2021.crt")

    def test_authority_cannot_redirect_to_an_unverified_host(self):
        uri = "postgresql://reader@fixture.pooler.supabase.com/postgres?host=localhost"
        with patch.dict(os.environ, {"PGDATABASE": uri}, clear=True), self.assertRaises(database.DatabaseError):
            database._environment()

    def test_loopback_fixture_can_use_plaintext(self):
        with patch.dict(os.environ, {"PGDATABASE": "postgresql://127.0.0.1:55772/postgres"}, clear=True):
            self.assertNotIn("PGSSLMODE", database._environment())
