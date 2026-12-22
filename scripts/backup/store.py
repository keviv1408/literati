import base64
from datetime import date, timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory

from errors import BackupError


_PREFIX = "snapshots/"
_SUFFIX = ".tar.gz.age"
_DAILY = re.compile(r"daily/([0-9]{4}-[0-9]{2}-[0-9]{2})")
_RELEASE = re.compile(r"release/[0-9a-f]{40}")


def _valid(snapshot):
    match = _DAILY.fullmatch(snapshot)
    if match:
        try:
            date.fromisoformat(match[1])
        except ValueError:
            return False
        return True
    return bool(_RELEASE.fullmatch(snapshot))


def _key(snapshot):
    if not _valid(snapshot):
        raise BackupError("Invalid snapshot ID")
    return _PREFIX + snapshot + _SUFFIX


def _s3(operation, *args, allowed_errors=()):
    env = os.environ.copy()
    for variable in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "R2_ENDPOINT", "R2_BUCKET"):
        if not env.get(variable):
            raise BackupError(f"{variable} is required")
    env.update(AWS_PAGER="", AWS_REQUEST_CHECKSUM_CALCULATION="when_required")
    result = subprocess.run(
        ["aws", "--endpoint-url", env["R2_ENDPOINT"], "--region", "auto", "--output", "json",
         "s3api", operation, "--bucket", env["R2_BUCKET"], *args],
        env=env, capture_output=True,
    )
    if result.returncode:
        match = re.search(rb"An error occurred \(([A-Za-z0-9]+)\)", result.stderr)
        code = match[1].decode() if match else "AWS CLI error"
        if code in allowed_errors:
            return None
        raise BackupError(f"Snapshot store {operation} failed")
    return json.loads(result.stdout or b"{}")


def _hash(path, algorithm):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm)


def _download(snapshot, path, *, allow_missing=False, expected_digest=None):
    result = _s3(
        "get-object", "--key", _key(snapshot), str(path),
        allowed_errors=("NoSuchKey", "404", "NotFound") if allow_missing else (),
    )
    if result is None:
        return False
    stored_digest = result.get("Metadata", {}).get("sha256")
    if _hash(path, "sha256").hexdigest() != stored_digest:
        raise BackupError("Snapshot ciphertext failed its SHA-256 check")
    if expected_digest is not None and stored_digest != expected_digest:
        raise BackupError("Downloaded snapshot differs from the upload")
    return True


def _daily_snapshots():
    response = _s3("list-objects-v2", "--prefix", _PREFIX + "daily/")
    daily = []
    for item in response.get("Contents", []):
        key = item["Key"]
        if key.endswith(_SUFFIX):
            snapshot = key[len(_PREFIX):-len(_SUFFIX)]
            if _valid(snapshot):
                daily.append(snapshot)
    return sorted(daily, reverse=True)


def _prune(snapshot, scratch):
    if not snapshot.startswith("daily/"):
        return
    daily = _daily_snapshots()
    first_day = date.fromisoformat(snapshot.removeprefix("daily/")) - timedelta(days=6)
    cutoff = "daily/" + first_day.isoformat()
    expired = [item for item in daily if item < cutoff]
    if not expired:
        return
    # A damaged retained copy must never displace a recoverable older day.
    for retained in daily:
        if retained >= cutoff and retained != snapshot:
            _download(retained, scratch)
    for item in expired:
        _s3("delete-object", "--key", _key(item))


def existing(snapshot):
    with TemporaryDirectory() as temp:
        scratch = Path(temp) / "ciphertext"
        if not _download(snapshot, scratch, allow_missing=True):
            return False
        _prune(snapshot, scratch)
        return True


def _archive_member(member):
    if not member.isfile() and not member.isdir():
        raise BackupError("Snapshot contains an unsupported file type")
    return member


def _age(*args, identity=None):
    result = subprocess.run(["age", *args], input=identity, capture_output=True)
    if result.returncode:
        raise BackupError("age could not encrypt or decrypt the snapshot")


def publish(directory, snapshot):
    key = _key(snapshot)
    directory = Path(directory)
    with TemporaryDirectory() as temp:
        workspace = Path(temp)
        archive = workspace / "archive"
        ciphertext = workspace / "ciphertext"
        with tarfile.open(archive, "w:gz") as tar:
            children = sorted(directory.iterdir())
            if not children:
                raise BackupError("Snapshot source is empty")
            for child in children:
                tar.add(child, arcname=child.name, filter=_archive_member)
        _age("-r", os.environ["BACKUP_AGE_RECIPIENT"], "-o", str(ciphertext), str(archive))
        archive.unlink()
        digest = _hash(ciphertext, "sha256").hexdigest()
        md5 = base64.b64encode(_hash(ciphertext, "md5").digest()).decode()
        # The conditional write makes concurrent retries converge on the first complete upload.
        uploaded = _s3(
            "put-object", "--key", key, "--body", str(ciphertext), "--if-none-match", "*",
            "--content-md5", md5, "--metadata", "sha256=" + digest,
            allowed_errors=("PreconditionFailed", "412"),
        )
        ciphertext.unlink()
        _download(snapshot, ciphertext, expected_digest=digest if uploaded is not None else None)
        _prune(snapshot, ciphertext)


def _extract_member(member, destination):
    return tarfile.data_filter(_archive_member(member), destination)


def fetch(snapshot, directory):
    directory = Path(directory)
    if directory.is_symlink() or (directory.exists() and (not directory.is_dir() or any(directory.iterdir()))):
        raise BackupError("Restore destination must be a new or empty directory")
    with TemporaryDirectory(dir=directory.parent) as temp:
        workspace = Path(temp)
        ciphertext = workspace / "ciphertext"
        archive = workspace / "archive"
        _download(snapshot, ciphertext)
        identity = os.environ["BACKUP_AGE_IDENTITY"].strip() + "\n"
        _age("-d", "-i", "-", "-o", str(archive), str(ciphertext), identity=identity.encode())
        contents = workspace / "contents"
        contents.mkdir(mode=0o700)
        with tarfile.open(archive, "r:gz") as tar:
            tar.extractall(contents, filter=_extract_member)
        contents.replace(directory)


def release(snapshot, today):
    if not _RELEASE.fullmatch(snapshot):
        raise BackupError("Only a release snapshot can be retired")
    key = _key(snapshot)
    if _s3("head-object", "--key", key, allowed_errors=("404", "NotFound", "NoSuchKey")) is None:
        return None
    # A future date is a mistake, and refusing on it would leave no way past.
    daily = [item for item in _daily_snapshots() if item <= "daily/" + today.isoformat()]
    if not daily:
        raise BackupError("There is no daily snapshot to cover this release. Run a daily backup first")
    newest = daily[0]
    if newest < "daily/" + (today - timedelta(days=2)).isoformat():
        raise BackupError(f"The newest daily snapshot is from {newest.removeprefix('daily/')}. Run a daily backup first")
    with TemporaryDirectory() as temp:
        _download(newest, Path(temp) / "ciphertext")
    _s3("delete-object", "--key", key)
    return newest
