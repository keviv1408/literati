import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from check_immutable_media import changed_urls


class ImmutableMediaTest(unittest.TestCase):
    def setUp(self):
        repo = tempfile.TemporaryDirectory()
        self.addCleanup(repo.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(repo.name)
        subprocess.run(["git", "init", "-q"], check=True)
        self.public = Path("frontend/public")
        for folder in ("sounds", "cards", "creatures", "icons"):
            path = self.public / folder / "original"
            path.parent.mkdir(parents=True)
            path.write_bytes(folder.encode())
        self.base = self._tree()

    def _tree(self):
        subprocess.run(["git", "add", "-A"], check=True)
        return subprocess.check_output(["git", "write-tree"], text=True).strip()

    def test_add_remove_rename_and_mode_only_changes_pass(self):
        (self.public / "sounds" / "original").unlink()
        (self.public / "cards" / "original").rename(self.public / "cards" / "new name")
        (self.public / "cards" / "new name").write_bytes(b"updated artwork")
        (self.public / "creatures" / "original").chmod(0o755)
        (self.public / "icons" / "original").write_bytes(b"new icon")
        self.assertEqual(list(changed_urls(self.base, self._tree())), [])

    def test_replacements_at_any_existing_media_url_fail(self):
        (self.public / "icons" / "original").replace(self.public / "cards" / "original")
        (self.public / "sounds" / "original").write_bytes(b"new sound")
        (self.public / "creatures" / "original").unlink()
        (self.public / "creatures" / "original").symlink_to("../sounds/original")
        self.assertCountEqual(list(changed_urls(self.base, self._tree())), [
            "frontend/public/cards/original", "frontend/public/sounds/original", "frontend/public/creatures/original",
        ])


if __name__ == "__main__":
    unittest.main()
