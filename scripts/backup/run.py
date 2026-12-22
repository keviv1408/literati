import argparse
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

import database
import media
import store
from errors import BackupError


def _run():
    parser = argparse.ArgumentParser(description="Back up or recover Literati")
    parser.add_argument("operation", choices=["daily", "pre-migration", "release-verified", "restore"])
    parser.add_argument("selection", nargs="?", default="")
    args = parser.parse_args()
    os.umask(0o077)
    if args.operation == "daily":
        if args.selection:
            parser.error("daily takes no selection")
        snapshot = "daily/" + datetime.now(timezone.utc).date().isoformat()
    elif args.operation == "restore":
        snapshot = args.selection
    else:
        snapshot = "release/" + args.selection

    if args.operation == "release-verified":
        daily = store.release(snapshot, datetime.now(timezone.utc).date())
        print(f"Released the migration snapshot. Verified {daily} covers it." if daily
              else "There is no migration snapshot for this commit.")
        return
    if args.operation != "restore":
        print("Checking for an existing copy.", flush=True)
        if store.existing(snapshot):
            print("Verified the existing copy of " + snapshot)
            return

    with TemporaryDirectory(prefix="literati-recovery-") as tmp:
        directory = Path(tmp)
        if args.operation == "restore":
            print("Checking and decrypting selected snapshot.", flush=True)
            store.fetch(snapshot, directory)
            manifest = json.loads((directory / "snapshot.json").read_text())
            if manifest["format"] not in (1, 2) or manifest["id"] != snapshot:
                raise BackupError("unexpected snapshot format or selection")
            print("Restoring database and comparing records.", flush=True)
            database.restore(directory)
            print("Restoring and reading back Storage objects.", flush=True)
            media.restore(directory)
            print("Checking recovery through the application.", flush=True)
            verifier = Path(__file__).with_name("verify.cjs")
            result = subprocess.run(["node", verifier])
            if result.returncode == 2:
                print("Restored database and media. Application drill coverage is incomplete.", file=sys.stderr)
                sys.exit(2)
            result.check_returncode()
        else:
            print("Capturing the database and Storage inventory.", flush=True)
            manifest = {"format": 2, "id": snapshot, "started_at": datetime.now(timezone.utc).isoformat()}
            (directory / "snapshot.json").write_text(json.dumps(manifest))
            database.capture(directory)
            print("Reading and checking Storage files.", flush=True)
            media.capture(directory)
            print("Encrypting and publishing snapshot.", flush=True)
            store.publish(directory, snapshot)
        print("Verified " + snapshot)


if __name__ == "__main__":
    try:
        _run()
    except BackupError as error:
        sys.exit(str(error))
    except Exception:
        # Exceptions from libpq, Storage and subprocesses can include private row values or URLs.
        sys.exit("Recovery operation failed at the step above. See docs/backup-recovery.md.")
