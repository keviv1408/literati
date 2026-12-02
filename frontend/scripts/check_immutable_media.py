import os
import subprocess
import sys


def changed_urls(base, head):
    paths = [f":(top)frontend/public/{folder}/" for folder in ("sounds", "cards", "creatures")]
    # Compare by URL so moving one file over another cannot hide a replacement as a rename.
    changes = subprocess.check_output([
        "git", "diff", "--no-renames", "--raw", "--no-abbrev", "-z", "--diff-filter=AMT",
        base, head, "--", *paths,
    ]).split(b"\0")
    for header, path in zip(changes[::2], changes[1::2]):
        _, mode, old_blob, new_blob, status = header.split()
        replaced = status == b"T" or (status == b"M" and old_blob != new_blob)
        if replaced or mode not in (b"100644", b"100755"):
            yield os.fsdecode(path)


if __name__ == "__main__":
    violations = list(changed_urls(*sys.argv[1:]))
    for path in violations:
        print(f"{path!r}: immutable media needs a new filename for changed content and must be a regular file.")
    sys.exit(bool(violations))
