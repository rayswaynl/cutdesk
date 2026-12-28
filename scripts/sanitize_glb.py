"""Sanitize showcase metadata without decoding or repacking any binary data."""

import argparse
import json
import re
import struct
from pathlib import Path
from tempfile import NamedTemporaryFile

HEADER = struct.Struct("<4sII")
CHUNK = struct.Struct("<I4s")
# Keep source designations out of published examples and diagnostics.
BLOCKED = re.compile(r"ah-?(?:64|1z)|mi-?24|mh-?6|apa(?:che)|heli(?:blade)|tide(?:watch)", re.I)


def parse(data):
    magic, version, length = HEADER.unpack_from(data)
    if (magic, version, length) != (b"glTF", 2, len(data)):
        raise ValueError("Invalid GLB 2.0 header or length")
    size, kind = CHUNK.unpack_from(data, HEADER.size)
    end = HEADER.size + CHUNK.size + size
    if kind != b"JSON" or size % 4 or end > length:
        raise ValueError("Invalid JSON chunk")
    doc = json.loads(data[HEADER.size + CHUNK.size : end].decode("utf-8"))
    if doc["asset"]["version"] != "2.0":
        raise ValueError("Expected glTF 2.0")
    offset = end
    while offset < length:
        size, kind = CHUNK.unpack_from(data, offset)
        if kind == b"JSON" or (kind == b"BIN\0" and offset != end):
            raise ValueError("Duplicate or misplaced chunk")
        if kind == b"BIN\0" and not 0 <= size - doc["buffers"][0]["byteLength"] <= 3:
            raise ValueError("Invalid BIN buffer size")
        offset += CHUNK.size + size
        if size % 4 or offset > length:
            raise ValueError("Misaligned or truncated chunk")
    if end == length or data[end + 4 : end + 8] != b"BIN\0":
        raise ValueError("Expected an embedded BIN chunk")
    return doc, data[end:]  # Includes the original headers, padding and any extension chunks.


def personal(notice):
    """Recognize email attribution and individual bylines, retain company notices."""
    if "@" in notice:
        return True
    if re.search(
        r"\b(?:inc|llc|ltd|corp|company|studio[s]?|foundation|contributors|team|gmbh|bv)\b",
        notice,
        re.I,
    ):
        return False
    name = re.sub(r"(?i)^(?:copyright|\(c\)|©|by|[\s\d.,–-])+", "", notice)
    return bool(re.fullmatch(r"[^\W\d_][\w.'’-]*(?: +[^\W\d_][\w.'’-]*){1,3}", name))


def triangles(doc):
    total = 0
    for mesh in doc["meshes"]:
        for primitive in mesh["primitives"]:
            index = primitive.get("indices", primitive["attributes"]["POSITION"])
            count = doc["accessors"][index]["count"]
            mode = primitive.get("mode", 4)
            if mode == 4:
                total += count // 3
            elif mode in (5, 6):
                total += max(0, count - 2)
    return total


def sanitize(source, output, clean):
    if not clean.strip() or BLOCKED.search(clean):
        raise ValueError("Choose a clean, nonempty replacement name")
    raw = source.read_bytes()
    doc, tail = parse(raw)
    for group in ("nodes", "meshes", "scenes"):
        for item in doc.get(group, []):
            if BLOCKED.search(item.get("name", "")):
                item["name"] = clean
    asset = doc["asset"]
    asset["generator"] = "cutdesk-showcase"
    if personal(asset.get("copyright", "")):
        del asset["copyright"]

    metadata = json.dumps(doc, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    if BLOCKED.search(metadata):
        raise ValueError("Unexpected restricted metadata outside object names")
    encoded = metadata.encode("utf-8")
    encoded += b" " * (-len(encoded) % 4)
    body = CHUNK.pack(len(encoded), b"JSON") + encoded + tail
    result = HEADER.pack(b"glTF", 2, HEADER.size + len(body)) + body
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=output.parent, delete=False) as handle:
        temp = Path(handle.name)
        handle.write(result)
    try:
        if parse(temp.read_bytes()) != (doc, tail):
            raise ValueError("Round-trip metadata or binary mismatch")
        temp.replace(output)
    finally:
        temp.unlink(missing_ok=True)
    print(
        f"{triangles(doc):,} triangles | {len(doc['nodes'])} nodes | "
        f"{len(raw):,} -> {len(result):,} bytes | binary unchanged"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--rename-root", required=True)
    args = parser.parse_args()
    try:
        sanitize(args.source, args.output, args.rename_root)
    except (ValueError, KeyError, IndexError, struct.error, OSError) as exc:
        parser.error(str(exc))
