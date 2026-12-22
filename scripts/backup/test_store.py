from datetime import date
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.parse import urlparse
from uuid import uuid4

import store
from errors import BackupError


@unittest.skipUnless(os.environ.get("BACKUP_TEST_S3_ENDPOINT"), "requires a local S3 test server")
class SnapshotLifecycleTest(unittest.TestCase):
    def setUp(self):
        endpoint = os.environ["BACKUP_TEST_S3_ENDPOINT"]
        if urlparse(endpoint).hostname not in {"localhost", "127.0.0.1", "::1"}:
            self.fail("The snapshot lifecycle tests require a loopback S3 endpoint")
        identity = subprocess.run(["age-keygen"], capture_output=True, check=True).stdout
        recipient = subprocess.run(
            ["age-keygen", "-y"], input=identity, capture_output=True, check=True,
        ).stdout.decode().strip()
        environment = patch.dict(os.environ, {
            "AWS_ACCESS_KEY_ID": "testing", "AWS_SECRET_ACCESS_KEY": "testing",
            "AWS_SESSION_TOKEN": "", "R2_ENDPOINT": endpoint, "R2_BUCKET": "snap-" + uuid4().hex,
            "BACKUP_AGE_IDENTITY": identity.decode(), "BACKUP_AGE_RECIPIENT": recipient,
        })
        environment.start()
        self.addCleanup(environment.stop)
        store._s3("create-bucket", "--create-bucket-configuration", "LocationConstraint=auto")
        workspace = TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.directory = Path(workspace.name)
        self.source = self.directory / "source"
        self.source.mkdir()
        self.payload = self.source / "account@example.test"
        self.payload.write_bytes(b"private media bytes")
        self.release = "release/" + "1" * 40

    def _copy(self, source, destination):
        store._s3(
            "copy-object", "--copy-source", os.environ["R2_BUCKET"] + "/" + store._key(source),
            "--key", store._key(destination),
        )

    def test_encrypted_immutable_release_and_explicit_cleanup(self):
        self.assertFalse(store.existing(self.release))
        store.publish(self.source, self.release)
        ciphertext = self.directory / "download"
        response = store._s3("get-object", "--key", store._key(self.release), str(ciphertext))
        original = ciphertext.read_bytes()
        self.assertTrue(original.startswith(b"age-encryption.org/v1"))
        self.assertNotIn(self.payload.name.encode(), original)
        self.assertNotIn(self.payload.read_bytes(), original)
        self.assertEqual(set(response["Metadata"]), {"sha256"})
        self.payload.write_bytes(b"changed after migration")
        store.publish(self.source, self.release)
        store._s3("get-object", "--key", store._key(self.release), str(ciphertext))
        self.assertEqual(ciphertext.read_bytes(), original)
        restored = self.directory / "restored"
        with patch.dict(os.environ, {"BACKUP_AGE_IDENTITY": "wrong identity"}):
            with self.assertRaisesRegex(RuntimeError, "age"):
                store.fetch(self.release, restored)
        self.assertFalse(restored.exists())
        store.fetch(self.release, restored)
        self.assertEqual((restored / self.payload.name).read_bytes(), b"private media bytes")
        today = date(2026, 1, 1)
        store.publish(self.source, "daily/2026-01-01")
        with self.assertRaisesRegex(BackupError, "release"):
            store.release("daily/2026-01-01", today)
        self.assertEqual(store.release(self.release, today), "daily/2026-01-01")
        self.assertIsNone(store.release(self.release, today))
        self.assertFalse(store.existing(self.release))
        self.assertTrue(store.existing("daily/2026-01-01"))

    def test_release_needs_a_recent_daily(self):
        today = date(2026, 1, 10)
        store.publish(self.source, self.release)

        def _refused(message):
            with self.assertRaisesRegex(BackupError, message):
                store.release(self.release, today)
            self.assertTrue(store.existing(self.release))

        _refused("no daily snapshot.*Run a daily backup first")
        self._copy(self.release, "daily/2026-01-11")
        _refused("no daily snapshot.*Run a daily backup first")
        self._copy(self.release, "daily/2026-01-07")
        _refused("2026-01-07.*Run a daily backup first")
        for covering in ("daily/2026-01-08", "daily/2026-01-10"):
            self._copy(self.release, covering)
            self._copy(self.release, "release/" + "2" * 40)
            self.assertEqual(store.release("release/" + "2" * 40, today), covering)
            self.assertFalse(store.existing("release/" + "2" * 40))
        self.assertTrue(store.existing(self.release))

    def test_expire_only_after_upload_and_readback_succeed(self):
        first = "daily/2026-01-01"
        next_day = "daily/2026-01-08"
        store.publish(self.source, first)
        self._copy(first, self.release)
        self.payload.unlink()
        (self.source / "current").write_bytes(b"current media")
        second = "daily/2026-01-06"
        store.publish(self.source, second)
        protected = [second, "daily/2026-01-02"]
        for snapshot in protected[1:]:
            self._copy(second, snapshot)
        with patch.dict(os.environ, {"BACKUP_AGE_RECIPIENT": "invalid"}):
            with self.assertRaisesRegex(RuntimeError, "age"):
                store.publish(self.source, next_day)
        with patch.object(store, "_s3", side_effect=RuntimeError("put-object unavailable")):
            with self.assertRaisesRegex(RuntimeError, "put-object"):
                store.publish(self.source, next_day)
        self.assertFalse(store.existing(next_day))
        self.assertEqual(set(store._daily_snapshots()), {first, *protected})
        with patch.object(store, "_download", side_effect=RuntimeError("readback failed")):
            with self.assertRaisesRegex(RuntimeError, "readback"):
                store.publish(self.source, next_day)
        self.assertEqual(set(store._daily_snapshots()), {first, next_day, *protected})
        self.assertTrue(store.existing(next_day))
        self.assertEqual(set(store._daily_snapshots()), {next_day, *protected})
        self.assertTrue(store.existing(self.release))
        restored = self.directory / "restored"
        restored.mkdir()
        store.fetch(self.release, restored)
        self.assertEqual((restored / self.payload.name).read_bytes(), b"private media bytes")
        restored = self.directory / "restored-current"
        store.fetch(next_day, restored)
        self.assertEqual(list(restored.iterdir()), [restored / "current"])

    def test_damaged_object_fails_closed(self):
        daily = "daily/2026-01-02"
        store.publish(self.source, self.release)
        broken = self.directory / "broken"
        metadata = store._s3("get-object", "--key", store._key(self.release), str(broken))
        broken.write_bytes(broken.read_bytes()[:-1])
        store._s3(
            "put-object", "--key", store._key(daily), "--body", str(broken),
            "--metadata", "sha256=" + metadata["Metadata"]["sha256"],
        )
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            store.existing(daily)
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            store.publish(self.source, daily)
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            store.release(self.release, date(2026, 1, 2))
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            store.fetch(daily, self.directory / "damage")
        self.assertFalse((self.directory / "damage").exists())
        self.assertTrue(store.existing(self.release))


if __name__ == "__main__":
    unittest.main()
