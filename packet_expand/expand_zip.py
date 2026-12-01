"""Unpacks one uploaded packet zip for Rhino's intake (POST /api/packets/:id/files/:fileId/expand).

Standard library only. Usage: expand_zip.py <zip_path> <out_dir>

Members are written to <out_dir>/<index> -- never under a name taken from the zip, so an entry
name cannot choose where a file lands. Prints one JSON object (also saved as
<out_dir>/manifest.json):
  {ok: true, members: [{index, name, size, sha256}], skipped: [{name, reason}]}
  {ok: false, error: "<code>", message: "..."}   when a guardrail rejects the whole zip

Guardrails (any one rejects the zip, like Xano's own zip step): an entry name with "..", a
leading "/" or a drive letter, a symlink, an encrypted entry, more than MAX_ENTRIES files, more
than MAX_TOTAL_BYTES uncompressed, or one entry expanding more than MAX_RATIO times its
compressed size. Zips inside the zip are unpacked in place up to MAX_DEPTH levels (their members
are named "<inner zip path>/<entry>"); a zip nested deeper is listed in skipped. Directory
entries and macOS/Windows metadata files are skipped.
"""
import hashlib
import json
import os
import stat
import sys
import zipfile

MAX_ENTRIES = 2000
MAX_TOTAL_BYTES = 3 * 1024 * 1024 * 1024
MAX_RATIO = 100
RATIO_MIN_BYTES = 1024 * 1024
MAX_DEPTH = 2
CHUNK = 1024 * 1024
JUNK_NAMES = {".ds_store", "thumbs.db", "desktop.ini"}


class Rejected(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class State:
    def __init__(self, out_dir):
        self.out_dir = out_dir
        self.members = []
        self.skipped = []
        self.total = 0


def is_junk(name):
    parts = name.split("/")
    if any(p == "__MACOSX" for p in parts):
        return True
    base = parts[-1]
    return base.lower() in JUNK_NAMES or base.startswith("._")


def check_name(name):
    if "\\" in name:
        name = name.replace("\\", "/")
    parts = name.split("/")
    if name.startswith("/") or ".." in parts or (len(name) > 1 and name[1] == ":"):
        raise Rejected("path_traversal", "entry name points outside the zip: " + name)
    return name


def check_entry(info):
    if info.flag_bits & 0x1:
        raise Rejected("encrypted", "zip is password protected: " + info.filename)
    mode = (info.external_attr >> 16) & 0xFFFF
    if stat.S_ISLNK(mode):
        raise Rejected("symlink", "zip contains a symbolic link: " + info.filename)
    if info.file_size > RATIO_MIN_BYTES and info.file_size > MAX_RATIO * max(info.compress_size, 1):
        raise Rejected("compression_ratio", "entry expands more than %dx: %s" % (MAX_RATIO, info.filename))


def copy_member(zf, info, dest, state):
    """Copies one entry to dest, counting real bytes (not the size the zip claims)."""
    digest = hashlib.sha256()
    written = 0
    with zf.open(info) as src, open(dest, "wb") as out:
        while True:
            chunk = src.read(CHUNK)
            if not chunk:
                break
            written += len(chunk)
            state.total += len(chunk)
            if state.total > MAX_TOTAL_BYTES:
                raise Rejected("too_large", "zip expands to more than %d bytes" % MAX_TOTAL_BYTES)
            if written > info.file_size:
                raise Rejected("size_mismatch", "entry is larger than the zip says: " + info.filename)
            digest.update(chunk)
            out.write(chunk)
    return written, digest.hexdigest()


def expand(zf, prefix, depth, state):
    infos = zf.infolist()
    for info in infos:
        name = check_name(info.filename)
        if name.endswith("/") or is_junk(name):
            continue
        check_entry(info)

    for info in infos:
        name = check_name(info.filename)
        if name.endswith("/") or is_junk(name):
            continue
        full_name = prefix + name
        if len(state.members) >= MAX_ENTRIES:
            raise Rejected("too_many_entries", "zip has more than %d files" % MAX_ENTRIES)

        if name.lower().endswith(".zip"):
            if depth >= MAX_DEPTH:
                state.skipped.append({"name": full_name, "reason": "zip nested deeper than %d levels" % MAX_DEPTH})
                continue
            tmp = os.path.join(state.out_dir, "nested-%d-%d.zip" % (depth, len(state.members)))
            copy_member(zf, info, tmp, state)
            try:
                with zipfile.ZipFile(tmp) as inner:
                    expand(inner, full_name + "/", depth + 1, state)
            except zipfile.BadZipFile:
                state.skipped.append({"name": full_name, "reason": "not a readable zip"})
            finally:
                os.remove(tmp)
            continue

        index = len(state.members)
        size, sha = copy_member(zf, info, os.path.join(state.out_dir, str(index)), state)
        state.members.append({"index": index, "name": full_name, "size": size, "sha256": sha})


def main():
    if len(sys.argv) != 3:
        print(json.dumps({"ok": False, "error": "usage", "message": "expand_zip.py <zip> <out_dir>"}))
        return 2
    zip_path, out_dir = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    state = State(out_dir)
    try:
        with zipfile.ZipFile(zip_path) as zf:
            expand(zf, "", 1, state)
        result = {"ok": True, "members": state.members, "skipped": state.skipped}
    except Rejected as err:
        result = {"ok": False, "error": err.code, "message": err.message}
    except zipfile.BadZipFile as err:
        result = {"ok": False, "error": "not_a_zip", "message": str(err)}
    except (zipfile.LargeZipFile, NotImplementedError, RuntimeError) as err:
        result = {"ok": False, "error": "unreadable", "message": str(err)}

    if not result["ok"]:
        for entry in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, entry))
    with open(os.path.join(out_dir, "manifest.json"), "w") as fh:
        json.dump(result, fh)
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
