"""Write an altered copy of an archive made by backup.sh, for the refusals of restore.sh (e2e/backup-restore.sh).

    python3 -I alter-backup.py <archive> <out> <case>

Each case changes one thing restore.sh must refuse before it stops anything. The copy is written member by member, so
the data of the installation is never held in memory.
"""

import io
import json
import sys
import tarfile

CASES = {
    "drop-data": "a member listed in contents is missing",
    "changed-file": "a file does not match its SHA-256",
    "extra-file": "a file backup.json does not list",
    "outside-name": "a name outside the installation layout",
    "dotdot": "a '..' path",
    "device": "a character device",
    "hardlink": "a hard link",
    "address": "installation.json for another address",
    "image-id": "another local image id",
    "root": "another root",
    "format": "another format",
}


def regular(name: str, data: bytes) -> tuple[tarfile.TarInfo, io.BytesIO]:
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    return info, io.BytesIO(data)


def edit_json(data: bytes, case: str) -> bytes:
    value = json.loads(data)
    if case == "address":
        value["address"] = "198.51.100.77"
    elif case == "image-id":
        first = sorted(value["images"])[0]
        value["images"][first] = "sha256:" + "0" * 64
    elif case == "root":
        value["root"] = "/opt/another-ravi"
    elif case == "format":
        value["format"] = 1
    return json.dumps(value, indent=2).encode()


def main() -> None:
    source, out, case = sys.argv[1], sys.argv[2], sys.argv[3]
    if case not in CASES:
        sys.exit(f"unknown case {case!r}; one of {', '.join(CASES)}")
    with tarfile.open(source, "r:gz") as src, tarfile.open(out, "w:gz") as dst:
        for member in src:
            name = member.name.removeprefix("./")
            if case == "drop-data" and (name == "data" or name.startswith("data/")):
                continue
            data = src.extractfile(member).read() if member.isfile() else None
            if data is not None:
                if case == "changed-file" and name == "config/jobs.json":
                    data += b" "
                if (case == "address" and name == "installation.json") or (
                    case in ("image-id", "root", "format") and name == "backup.json"
                ):
                    data = edit_json(data, case)
                member.size = len(data)
                dst.addfile(member, io.BytesIO(data))
            else:
                dst.addfile(member)
        if case == "extra-file":
            dst.addfile(*regular("data/extra-file", b"not in backup.json\n"))
        elif case == "outside-name":
            dst.addfile(*regular("evil.txt", b"outside\n"))
        elif case == "dotdot":
            dst.addfile(*regular("config/../evil.txt", b"dotdot\n"))
        elif case == "device":
            info = tarfile.TarInfo("data/device")
            info.type = tarfile.CHRTYPE
            info.devmajor, info.devminor = 1, 3
            dst.addfile(info)
        elif case == "hardlink":
            info = tarfile.TarInfo("data/hard-link")
            info.type = tarfile.LNKTYPE
            info.linkname = "config/jobs.json"
            dst.addfile(info)


if __name__ == "__main__":
    main()
