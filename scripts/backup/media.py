import hashlib
import json
import os
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from errors import BackupError


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request(method, route, body=None, headers=None, *, public=False):
    base = os.environ["SUPABASE_URL"].rstrip("/")
    url = urlsplit(base)
    if url.path or url.query or url.fragment or url.username or not url.hostname:
        raise BackupError("invalid Storage origin")
    if url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1")):
        raise BackupError("Storage requires HTTPS or loopback")
    auth = {}
    if not public:
        token = os.environ["SUPABASE_SERVICE_ROLE_KEY"]
        auth = {"apikey": token, "Authorization": f"Bearer {token}"}
    request = Request(base + "/storage/v1/" + route, method=method, data=body, headers=auth | (headers or {}))
    return build_opener(_NoRedirect).open(request, timeout=60)


def _object_path(row):
    parts = [row["bucket_id"], *row["name"].split("/")]
    if any(part in ("", ".", "..") for part in parts):
        raise BackupError("invalid Storage object path")
    return "/".join(quote(part, safe="") for part in parts)


def _download(row, *, public=False):
    route = "object/public/" if public else "object/authenticated/"
    with _request("GET", route + _object_path(row), public=public) as response:
        return response.read(), response.headers


def capture(directory):
    inventory = json.loads((directory / "storage.json").read_text())
    for bucket in inventory["buckets"]:
        if bucket.get("type", "STANDARD") != "STANDARD" or bucket.get("versioning_status") == "ENABLED":
            raise BackupError("unsupported Storage bucket type or versioning")
        if bucket.get("owner_id") or bucket.get("owner"):
            raise BackupError("unsupported user-owned Storage bucket")
    public_buckets = {bucket["id"] for bucket in inventory["buckets"] if bucket["public"]}
    media = directory / "media"
    media.mkdir()
    for index, row in enumerate(inventory["objects"]):
        if row.get("owner_id") or row.get("owner") or row.get("user_metadata"):
            raise BackupError("unsupported user-owned Storage object or custom metadata")
        metadata = row.get("metadata")
        if (not isinstance(metadata, dict)
                or type(metadata.get("size")) is not int or metadata["size"] < 0
                or not isinstance(metadata.get("eTag"), str) or not metadata["eTag"].strip('" ')
                or not isinstance(metadata.get("mimetype"), str) or not metadata["mimetype"].strip()):
            raise BackupError("Source Storage object metadata is missing a valid size, ETag or MIME type.")
        data, headers = _download(row, public=row["bucket_id"] in public_buckets)
        # The inventory belongs to the exported DB snapshot. Detect deletion or replacement during capture.
        if len(data) != metadata["size"]:
            raise BackupError("Source Storage object size differs from the captured inventory.")
        if headers.get("etag", "").strip('"') != metadata["eTag"].strip('"'):
            raise BackupError("Storage object changed during capture")
        row["sha256"] = hashlib.sha256(data).hexdigest()
        (media / str(index)).write_bytes(data)
    (directory / "storage.json").write_text(json.dumps(inventory))


def restore(directory):
    inventory = json.loads((directory / "storage.json").read_text())
    with _request("GET", "bucket") as response:
        if json.load(response):
            raise BackupError("restore requires empty Storage")
    for bucket in inventory["buckets"]:
        settings = {key: bucket[key] for key in ("id", "name", "public", "file_size_limit", "allowed_mime_types")}
        with _request("POST", "bucket", json.dumps(settings).encode(), {"Content-Type": "application/json"}):
            pass
    for index, row in enumerate(inventory["objects"]):
        data = (directory / "media" / str(index)).read_bytes()
        if hashlib.sha256(data).hexdigest() != row["sha256"]:
            raise BackupError("archive media checksum mismatch")
        metadata = row["metadata"]
        headers = {"Content-Type": metadata["mimetype"], "Cache-Control": metadata.get("cacheControl", "no-cache")}
        with _request("POST", "object/" + _object_path(row), data, headers):
            pass
        retrieved, _ = _download(row)
        if hashlib.sha256(retrieved).hexdigest() != row["sha256"]:
            raise BackupError("restored media checksum mismatch")
