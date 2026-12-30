"""Read an archive written by backup.sh back and check it against the backup.json it was written with.

    python3 -I verify-backup.py <archive.tar.gz> <backup.json>

Exit 0 when the archive is a complete gzip stream, holds only files, directories and symbolic links, every name is in
the installation layout and has no `..` segment, the backup.json inside is byte for byte the one given, every file has the SHA-256 backup.json
records and no file is missing or extra, and the links are the ones backup.json lists. backup.sh runs it before the
archive gets its name, so a backup that says it is done has been read back whole.
"""

import gzip
import hashlib
import json
import re
import sys
import tarfile

LAYOUT = re.compile(r"(backup\.json|installation\.json|installed\.json|compose\.json|(config|secrets|data)(/.*)?)")


def fail(message: str) -> None:
    sys.exit(f"verify-backup: {message}")


def main() -> None:
    archive, manifest_path = sys.argv[1], sys.argv[2]
    manifest_bytes = open(manifest_path, "rb").read()
    manifest = json.loads(manifest_bytes)
    files: dict[str, str] = {}
    links: dict[str, str] = {}
    inner_manifest = None
    # The whole gzip stream first, to its trailer (CRC and length): tarfile stops at the end-of-archive marker and would
    # accept an archive cut after it.
    try:
        with gzip.open(archive, "rb") as stream:
            while stream.read(1 << 20):
                pass
    except (OSError, EOFError) as error:
        fail(f"the archive is not a complete gzip stream: {error}")
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            name = member.name.removeprefix("./")
            if not LAYOUT.fullmatch(name) or ".." in name.split("/"):
                fail(f"the archive holds {name!r}, outside the installation layout")
            if member.isfile():
                handle = tar.extractfile(member)
                if name == "backup.json":
                    inner_manifest = handle.read()
                    continue
                digest = hashlib.sha256()
                for chunk in iter(lambda: handle.read(1 << 20), b""):
                    digest.update(chunk)
                files[name] = digest.hexdigest()
            elif member.issym():
                links[name] = member.linkname
            elif not member.isdir():
                fail(f"the archive holds {name!r}, which is not a file, a directory or a symbolic link")
    if inner_manifest != manifest_bytes:
        fail("the archive's backup.json is not the one written")
    expected = manifest["files"]
    if files != expected:
        missing = sorted(set(expected) - set(files))
        extra = sorted(set(files) - set(expected))
        changed = sorted(n for n in set(files) & set(expected) if files[n] != expected[n])
        first = (missing or extra or changed)[0]
        fail(f"the archive differs from backup.json: {len(missing)} missing, {len(extra)} extra, {len(changed)} changed, first {first}")
    if links != manifest["links"]:
        fail("the archive's symbolic links differ from backup.json")
    print(f"verify-backup: {len(files)} files and {len(links)} links match backup.json")


if __name__ == "__main__":
    main()
