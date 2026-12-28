"""Build the two original Relay 06 assets, packed studio and silent turntables.

Run in a fresh Blender 5.2 background process with --factory-startup
--python-exit-code 1 --python blender_build_relay06.py -- --out OUTPUT [--quick].
JOB_OUT supplies the default output folder. Units are metres. Front is -Y.
"""

import argparse
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import time
import zlib
from math import cos, sin, pi, tau, radians

import bpy
import bmesh
import numpy as np
from mathutils import Vector

ORANGE, SKY, LIME = "FF6A1A", "38BDF8", "B7F34D"
FRONT, REAR, RIGHT, UP = (pi / 2, 0, 0), (pi / 2, 0, pi), (pi / 2, 0, pi / 2), (0, 0, 0)
DIAL = (0.64, -0.36, 0.36)
SPEAKER = (-0.38, -0.346, 0.53)
TILT = radians(-4)
AXIS = Vector((sin(TILT), 0, cos(TILT)))
TIP = Vector((-0.66, 0.06, 1.82))
PIVOT = TIP - 0.70 * AXIS
PAINTS = {"orange": (ORANGE, 0.04, 0.38), "sky": (SKY, 0.59, 0.29), "lime": (LIME, 0.03, 0.57)}


def linear(rgb):
    def channel(x):
        return x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4

    return (*[channel(x / 255) for x in bytes.fromhex(rgb)], 1.0)


def shader(mat):
    return next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")


def material(name, color, rough=0.42, metal=0, glow=0, coat=0, spec=0.5):
    mat = bpy.data.materials.new(name)
    bsdf = shader(mat)
    mat.diffuse_color = linear(color)
    for key, value in {
        "Base Color": linear(color),
        "Roughness": rough,
        "Metallic": metal,
        "Specular IOR Level": spec,
        "Coat Weight": coat,
        "Coat Roughness": 0.05,
        "Emission Color": linear(color),
        "Emission Strength": glow,
    }.items():
        bsdf.inputs[key].default_value = value
    return mat


def png_bytes(pixels):
    """Build lossless RGB PNGs directly, avoiding view transforms on data maps."""

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    h, w, channels = pixels.shape
    assert channels == 3 and pixels.dtype == np.uint8
    rows = b"".join(b"\0" + row.tobytes() for row in pixels)
    header = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(rows, 9))
        + chunk(b"IEND", b"")
    )


def grille_maps():
    # A periodic staggered lattice. Hex chamfers catch a highlight along each lip.
    y, x = np.indices((1024, 1024), dtype=np.float32) + 0.5
    row = np.floor((y + 11) / 22)
    dx = (x + 12 * (row % 2) + 12) % 24 - 12
    dy = y - 22 * row
    distance = np.maximum(abs(dx), 0.5 * abs(dx) + 0.8660254 * abs(dy))
    land = np.clip((distance - 7.8) / 1.2, 0, 1)
    lip = np.clip(1 - abs(distance - 9.4) / 1.1, 0, 1)
    color = np.array([4, 8, 11]) + land[..., None] * [53, 61, 68] + lip[..., None] * 19
    gy, gx = np.gradient(np.clip((distance - 7.4) / 3.2, 0, 1))
    normal = np.stack((-gx * 3, gy * 3, np.ones_like(gx)), axis=2)
    normal /= np.linalg.norm(normal, axis=2, keepdims=True)
    mr = np.stack((np.full_like(land, 255), 222 - 108 * land - 34 * lip, 188 * land), axis=2)
    return {
        "grille_color": color.astype("uint8"),
        "grille_normal": (128 + normal * 127).astype("uint8"),
        "grille_mr": mr.astype("uint8"),
    }


def grain_maps(roughness):
    # Quantised, isotropic fine stipple. Non-colour G and B are glTF roughness and metal.
    rng = np.random.default_rng(6006)
    xy = rng.integers(-5, 6, (384, 384, 2), dtype=np.int16)
    n = np.full((384, 384, 3), 255, np.uint8)
    n[:, :, :2] = 128 + xy
    mr = np.full_like(n, 255)
    mr[:, :, 1] = round(roughness * 255) + rng.integers(-3, 4, (384, 384))
    return n, mr


# Original 5 x 7 pixel lettering. Rows are five-bit masks, top first.
FONT = {
    "A": (14, 17, 17, 31, 17, 17, 17),
    "B": (30, 17, 17, 30, 17, 17, 30),
    "C": (15, 16, 16, 16, 16, 16, 15),
    "D": (30, 17, 17, 17, 17, 17, 30),
    "E": (31, 16, 16, 30, 16, 16, 31),
    "F": (31, 16, 16, 30, 16, 16, 16),
    "G": (15, 16, 16, 23, 17, 17, 15),
    "H": (17, 17, 17, 31, 17, 17, 17),
    "I": (31, 4, 4, 4, 4, 4, 31),
    "J": (7, 2, 2, 2, 2, 18, 12),
    "K": (17, 18, 20, 24, 20, 18, 17),
    "L": (16, 16, 16, 16, 16, 16, 31),
    "M": (17, 27, 21, 21, 17, 17, 17),
    "N": (17, 25, 25, 21, 19, 19, 17),
    "O": (14, 17, 17, 17, 17, 17, 14),
    "P": (30, 17, 17, 30, 16, 16, 16),
    "Q": (14, 17, 17, 17, 21, 18, 13),
    "R": (30, 17, 17, 30, 20, 18, 17),
    "S": (15, 16, 16, 14, 1, 1, 30),
    "T": (31, 4, 4, 4, 4, 4, 4),
    "U": (17, 17, 17, 17, 17, 17, 14),
    "V": (17, 17, 17, 17, 17, 10, 4),
    "W": (17, 17, 17, 21, 21, 21, 10),
    "X": (17, 17, 10, 4, 10, 17, 17),
    "Y": (17, 17, 10, 4, 4, 4, 4),
    "Z": (31, 1, 2, 4, 8, 16, 31),
    "z": (0, 0, 31, 2, 4, 8, 31),
    "0": (14, 17, 19, 21, 25, 17, 14),
    "1": (4, 12, 4, 4, 4, 4, 14),
    "2": (14, 17, 1, 2, 4, 8, 31),
    "3": (30, 1, 1, 14, 1, 1, 30),
    "4": (2, 6, 10, 18, 31, 2, 2),
    "5": (31, 16, 16, 30, 1, 1, 30),
    "6": (14, 16, 16, 30, 17, 17, 14),
    "7": (31, 1, 2, 4, 8, 8, 8),
    "8": (14, 17, 17, 14, 17, 17, 14),
    "9": (14, 17, 17, 15, 1, 1, 14),
    "-": (0, 0, 0, 31, 0, 0, 0),
    "·": (0, 0, 0, 4, 0, 0, 0),
    ".": (0, 0, 0, 0, 0, 0, 4),
    " ": (0,) * 7,
}


def lettering(a, word, x, y, size, ink):
    h, w = a.shape[:2]
    assert x >= 0 and y >= 0 and x + (len(word) * 6 - 1) * size <= w and y + 7 * size <= h, word
    for char in word:
        for j, bits in enumerate(FONT[char]):
            for i in range(5):
                if bits & (16 >> i):
                    u, v = x + i * size, y + j * size
                    a[v : v + size, u : u + size] = ink
        x += 6 * size


def lcd_maps():
    a = np.zeros((512, 1024, 3), np.uint8)
    hi, muted, low = (204, 255, 119), (133, 200, 89), (28, 62, 42)
    lettering(a, "RELAY", 42, 33, 9, hi)
    lettering(a, "R-06", 341, 47, 7, muted)
    for i in range(5):
        a[99 - 13 * (i + 1) : 99, 626 + 31 * i : 648 + 31 * i] = hi if i < 4 else low
    a[42:98, 823:969] = muted
    a[48:92, 829:963] = 0
    a[58:82, 969:979] = muted
    for i in range(4):
        a[54:86, 835 + 32 * i : 861 + 32 * i] = hi if i < 3 else low
    a[121:125, 42:982] = muted
    lettering(a, "FM", 42, 174, 11, hi)
    lettering(a, "MHz", 827, 323, 9, hi)
    # Chamfered segments, arranged clockwise from the top bar.
    y, x = np.indices((244, 132))
    for offset, active in zip((186, 337, 488, 680), ("bc", "abcdef", "abdeg", "bcfg")):
        tile = a[157:401, offset : offset + 132]
        for key, cx, cy, vertical in (
            ("a", 66, 12, 0),
            ("b", 119, 67, 1),
            ("c", 119, 177, 1),
            ("d", 66, 232, 0),
            ("e", 13, 177, 1),
            ("f", 13, 67, 1),
            ("g", 66, 122, 0),
        ):
            u, v = abs(x - cx), abs(y - cy)
            if vertical:
                u, v = v, u
            tile[(v < 12) & (u + v < 52)] = hi if key in active else low
    a[374:400, 638:664] = hi
    lettering(a, "ST", 43, 338, 8, muted)
    a[312:322, 44:81] = hi
    a[312:322, 93:130] = hi
    for i in range(61):
        a[469 - (32 if i % 5 == 0 else 15) : 469, 59 + 15 * i : 64 + 15 * i] = muted
    a[422:482, 686:696] = hi
    return {"lcd_color": np.maximum(a // 2, np.array([8, 24, 21], np.uint8)), "lcd_light": a}


def print_maps():
    plate = np.full((256, 1024, 3), (55, 62, 65), np.uint8)
    plate[7:-7, 7:-7] = (120, 132, 135)
    plate[10:-10, 10:-10] = (40, 46, 50)
    for word, x, y, scale in (("RELAY R-06", 42, 33, 13), ("FIELD RADIO · MIT DEMO", 45, 164, 6)):
        lettering(plate, word, x, y + 3, scale, (9, 12, 14))
        lettering(plate, word, x, y, scale, (201, 210, 206))
    plate[138:141, 43:981] = (135, 153, 157)
    for j in range(14):
        plate[39:120, 835 + j * 10 : 838 + j * 10 + j % 5] = (182, 198, 196)
    maps = {"spec": plate}
    for word in ("PWR", "BND", "SCAN"):
        label = np.full((64, 192, 3), (48, 57, 65), np.uint8)
        lettering(label, word, (192 - (6 * len(word) - 1) * 6) // 2, 11, 6, (231, 236, 224))
        maps[word] = label
    return maps


class Textures:
    def __init__(self):
        self.stats = {}

    def image(self, name, pixels, data=False):
        encoded = png_bytes(pixels)
        height, width = pixels.shape[:2]
        img = bpy.data.images.new(name + ".png", width=width, height=height, alpha=False)
        img.filepath_raw = "//textures/" + name + ".png"
        img.pack(data=encoded, data_len=len(encoded))
        img.source = "FILE"
        if data:
            img.colorspace_settings.name = "Non-Color"
        if not img.packed_file or tuple(img.size) != (width, height):
            raise RuntimeError(f"Failed to pack {name}")
        self.stats[name] = dict(width=pixels.shape[1], height=pixels.shape[0], png_bytes=len(encoded))
        return img

    def attach(self, mat, maps):
        tree = mat.node_tree
        bs = shader(mat)
        for i, (name, pixels) in enumerate(maps.items()):
            tex = tree.nodes.new("ShaderNodeTexImage")
            tex.location = (-880, 480 - i * 340)
            kind = name.rsplit("_", 1)[-1]
            tex.image = self.image(name, pixels, kind in ("normal", "mr"))
            if kind == "normal":
                bump = tree.nodes.new("ShaderNodeNormalMap")
                bump.location = (-480, 480 - i * 340)
                tree.links.new(tex.outputs["Color"], bump.inputs["Color"])
                tree.links.new(bump.outputs["Normal"], bs.inputs["Normal"])
            elif kind == "mr":
                split = tree.nodes.new("ShaderNodeSeparateColor")
                split.location = (-480, 480 - i * 340)
                tree.links.new(tex.outputs["Color"], split.inputs[0])
                tree.links.new(split.outputs[1], bs.inputs["Roughness"])
                if name == "grille_mr":
                    tree.links.new(split.outputs[2], bs.inputs["Metallic"])
            else:
                socket = "Emission Color" if kind == "light" else "Base Color"
                tree.links.new(tex.outputs["Color"], bs.inputs[socket])
        return mat


def box_uv(mesh):
    """Metric box net with six disjoint islands and padding, also on the bevels."""
    extent = [max(abs(v.co[k]) for v in mesh.vertices) for k in range(3)]
    x, y, z = [2 * r for r in extent]
    gap = 0.015 * max(x, y, z)
    w, h = 2 * (x + y) + 5 * gap, z + 2 * y + 4 * gap
    scale = max(w, h)
    # Horizontal and vertical axes with signs. Cross product points out.
    layouts = {
        (1, -1): (0, 1, 2, 1, gap, y + 2 * gap),
        (0, 1): (1, 1, 2, 1, x + 2 * gap, y + 2 * gap),
        (1, 1): (0, -1, 2, 1, x + y + 3 * gap, y + 2 * gap),
        (0, -1): (1, -1, 2, 1, 2 * x + y + 4 * gap, y + 2 * gap),
        (2, 1): (0, 1, 1, 1, gap, z + y + 3 * gap),
        (2, -1): (0, 1, 1, -1, gap, gap),
    }
    uv = mesh.uv_layers.new(name="UVMap")
    for p in mesh.polygons:
        k = max(range(3), key=lambda n: abs(p.normal[n]))
        a, sa, b, sb, u, v = layouts[k, 1 if p.normal[k] >= 0 else -1]
        for j in p.loop_indices:
            co = mesh.vertices[mesh.loops[j].vertex_index].co
            uv.uv[j].vector = ((u + extent[a] + sa * co[a]) / scale, (v + extent[b] + sb * co[b]) / scale)


def planar_uv(mesh, w, h):
    uv = mesh.uv_layers.new(name="UVMap")
    for j, loop in enumerate(mesh.loops):
        co = mesh.vertices[loop.vertex_index].co
        uv.uv[j].vector = (co.x / w + 0.5, co.y / h + 0.5)


def ring_xy(radius, count, teeth=0, center=(0, 0)):
    points = []
    for i in range(count):
        theta = tau * i / count
        r = radius - (teeth if i % 4 in (0, 3) else 0)
        points.append((center[0] + r * cos(theta), center[1] + r * sin(theta)))
    return points


def rounded(w, h, r, steps=4):
    pts = []
    for k, (sx, sy) in enumerate(((1, 1), (-1, 1), (-1, -1), (1, -1))):
        for j in range(steps + 1):
            t = (k + j / steps) * pi / 2
            pts.append((sx * (w / 2 - r) + r * cos(t), sy * (h / 2 - r) + r * sin(t)))
    return pts


class Assembly:
    def __init__(self, scene, name):
        self.group = bpy.data.collections.new(name)
        scene.collection.children.link(self.group)
        self.root = bpy.data.objects.new(name, None)
        self.group.objects.link(self.root)
        self.parts = []

    def object(self, data, name, pos, rotation=UP):
        obj = bpy.data.objects.new(name, data)
        self.group.objects.link(obj)
        obj.parent = self.root
        obj.location = pos
        obj.rotation_euler = rotation
        self.parts.append(obj)
        return obj

    def mesh(self, name, pos, mat, verts, faces, rotation=UP, planar=None, smooth=False):
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(verts, [], faces)
        mesh.update()
        mesh.materials.append(mat)
        if smooth:
            for p in mesh.polygons:
                p.use_smooth = True
        if planar:
            planar_uv(mesh, *planar)
        else:
            box_uv(mesh)
        return self.object(mesh, name, pos, rotation)

    def box(self, name, pos, dims, mat, radius=0, seg=2, rotation=UP):
        bm = bmesh.new()
        try:
            bmesh.ops.create_cube(bm, size=1)
            for vert in bm.verts:
                vert.co = tuple(vert.co[k] * dims[k] for k in range(3))
            if radius:
                assert 0 < radius < min(dims) / 2, name
                bm.normal_update()
                bmesh.ops.bevel(
                    bm, geom=list(bm.edges), offset=radius, segments=seg, affect="EDGES", profile=0.5
                )
            mesh = bpy.data.meshes.new(name)
            bm.to_mesh(mesh)
        finally:
            bm.free()
        mesh.update()
        if radius:
            # Analytic fillet normals preserve the broad planar faces without modifiers.
            inner = [d * 0.5 - radius for d in dims]
            normals = []
            for v in mesh.vertices:
                near = Vector(tuple(max(-r, min(r, c)) for c, r in zip(v.co, inner)))
                normals.append((v.co - near).normalized())
            for p in mesh.polygons:
                p.use_smooth = True
            mesh.normals_split_custom_set_from_vertices(normals)
        box_uv(mesh)
        mesh.materials.append(mat)
        return self.object(mesh, name, pos, rotation)

    def decal(self, name, pos, size, mat, rotation=FRONT):
        w, h = size
        verts = [(-w / 2, -h / 2, 0), (w / 2, -h / 2, 0), (w / 2, h / 2, 0), (-w / 2, h / 2, 0)]
        return self.mesh(name, pos, mat, verts, [(0, 1, 2, 3)], rotation, size)

    def loft(self, name, pos, mat, levels, rotation=FRONT, closed=False, fluted=False):
        """Join concentric or eccentric contours in axial order, outside first."""
        n = len(levels[0][1])
        assert all(len(points) == n for _, points in levels)
        verts = [(x, y, z) for z, points in levels for x, y in points]
        faces = []
        for j in range(len(levels) if closed else len(levels) - 1):
            a, b = j * n, ((j + 1) % len(levels)) * n
            for i in range(n):
                k = (i + 1) % n
                faces.append((a + i, a + k, b + k, b + i))
        if not closed:
            faces.extend([tuple(reversed(range(n))), tuple(range(len(verts) - n, len(verts)))])
        if fluted:
            bm = bmesh.new()
            try:
                points = [bm.verts.new(v) for v in verts]
                for f in faces:
                    bm.faces.new([points[k] for k in f])
                bm.normal_update()
                mesh = bpy.data.meshes.new(name)
                bm.to_mesh(mesh)
            finally:
                bm.free()
            mesh.update()
            mesh.materials.append(mat)
            box_uv(mesh)
            return self.object(mesh, name, pos, rotation)
        obj = self.mesh(name, pos, mat, verts, faces, rotation)
        # Keep distinct machining steps sharp. Smooth only around each band.
        mesh = obj.data
        normals = [tuple(p.normal) for p in mesh.polygons for _ in p.loop_indices]
        for j in range(0, len(faces) - (0 if closed else 2), n):
            for i in range(n):
                p = mesh.polygons[j + i]
                p.use_smooth = True
                prev = mesh.polygons[j + (i - 1) % n].normal
                nxt = mesh.polygons[j + (i + 1) % n].normal
                first = (prev + p.normal).normalized() if prev.dot(p.normal) > 0.72 else p.normal
                last = (nxt + p.normal).normalized() if nxt.dot(p.normal) > 0.72 else p.normal
                for index, value in zip(p.loop_indices, (first, last, last, first)):
                    normals[index] = tuple(value)
        mesh.normals_split_custom_set(normals)
        return obj

    def lathe(self, name, pos, mat, profile, n=48, rotation=FRONT, closed=False):
        return self.loft(name, pos, mat, [(z, ring_xy(r, n)) for r, z in profile], rotation, closed)

    def cylinder(self, name, pos, mat, r, depth, n=32, rotation=FRONT):
        return self.lathe(name, pos, mat, [(r, -depth / 2), (r, depth / 2)], n, rotation)

    def rim(self, name, pos, mat, w, h, radius, border, depth, rotation=FRONT):
        bevel = min(border * 0.34, depth * 0.38)

        def contour(d):
            return rounded(w - 2 * d, h - 2 * d, max(radius - d, 0.001))

        return self.loft(
            name,
            pos,
            mat,
            [
                (0, contour(0)),
                (depth - bevel, contour(0)),
                (depth, contour(bevel)),
                (depth, contour(border - bevel)),
                (depth - bevel, contour(border)),
                (0, contour(border)),
            ],
            rotation,
            closed=True,
        )

    def knurl(self, name, pos, mat, r, depth, count, tooth, rotation=FRONT):
        d = depth / 2
        rings = [(-d, r - tooth, 0), (-d + 0.004, r, tooth), (d - 0.004, r, tooth), (d, r - tooth, 0)]
        return self.loft(
            name,
            pos,
            mat,
            [(z, ring_xy(rad, count * 4, cut)) for z, rad, cut in rings],
            rotation,
            fluted=True,
        )


def blockout(scene):
    a = Assembly(scene, "Relay 06 | 01 Blockout")
    clay = material("Proof clay", "CB8351", 0.91, spec=0.16)
    slate = material("Proof charcoal", "525A61", 0.95, spec=0.12)
    grey = material("Proof grey", "899094", 0.95, spec=0.11)
    a.box("Chassis", (0, 0, 0.53), (1.85, 0.58, 1.06), clay)
    a.box("FrontPlate", (0, -0.301, 0.53), (1.69, 0.026, 0.87), slate)
    a.cylinder("SpeakerMesh", (-0.38, -0.328, 0.53), grey, 0.356, 0.028, 32)
    a.box("DisplayBlank", (0.48, -0.325, 0.746), (0.61, 0.024, 0.255), grey)
    for name, x, r in (("TuningDialBase", 0.64, 0.148), ("VolumeKnob", 0.31, 0.102)):
        a.cylinder(name, (x, -0.36, 0.36), grey, r, 0.10, 20)
    a.cylinder("RigidAerial", (-0.66, 0.06, 1.239), slate, 0.025, 0.36, 12, UP)
    return a, {
        "tuning_dial_center": DIAL,
        "speaker_grille_center": (-0.38, -0.342, 0.53),
        "antenna_tip": (-0.66, 0.06, 1.419),
        "tuning_dial_face": (0.64, -0.41, 0.36),
    }


def carry_handle(a, m):
    for s in (-1, 1):
        x = 0.425 * s
        a.box("LugSeat", (x, 0, 1.029), (0.199, 0.223, 0.047), m["boot"], 0.021, 3)
        a.box("HandleLug", (x, 0, 1.054), (0.161, 0.192, 0.065), m["alloy"], 0.025, 3)
        a.cylinder("HandleFerrule", (x, 0, 1.087), m["dark"], 0.065, 0.04, 32, UP)
        a.cylinder("HandleReveal", (x, 0, 1.106), m["steel"], 0.053, 0.012, 32, UP)
    path = [(-0.425, 1.102, pi / 2)]
    for j in range(11):
        t = j * pi / 20
        path.append((-0.305 - 0.12 * cos(t), 1.183 + 0.12 * sin(t), pi / 2 - t))
    for j in range(11):
        t = j * pi / 20
        path.append((0.305 + 0.12 * sin(t), 1.183 + 0.12 * cos(t), -t))
    path.append((0.425, 1.102, -pi / 2))
    n = 16
    verts, faces = [], []
    for j, (x, z, t) in enumerate(path):
        for i in range(n):
            angle = tau * i / n
            verts.append(
                (x - 0.044 * sin(t) * sin(angle), 0.044 * cos(angle), z + 0.044 * cos(t) * sin(angle))
            )
            if j:
                k, next_idx = (j - 1) * n + i, (j - 1) * n + (i + 1) % n
                faces.append((k, next_idx, next_idx + n, k + n))
    a.mesh("BentCarryTube", (0, 0, 0), m["dark"], verts, faces, smooth=True)
    along = (0, pi / 2, 0)
    a.lathe(
        "OvermoldGrip",
        (0, 0, 1.303),
        m["boot"],
        [(0.044, -0.265), (0.053, -0.256), (0.057, -0.239), (0.057, 0.239), (0.053, 0.256), (0.044, 0.265)],
        32,
        along,
    )
    for s in (-1, 1):
        a.cylinder("GripBinding", (s * 0.27, 0, 1.303), m["alloy"], 0.048, 0.014, 32, along)


def aerial(a, m):
    rot = (0, TILT, 0)
    a.cylinder("AntennaSeat", (PIVOT.x, 0.06, 1.035), m["boot"], 0.074, 0.036, 32, UP)
    a.knurl("SwivelCollar", (PIVOT.x, 0.06, 1.071), m["alloy"], 0.059, 0.054, 24, 0.004, UP)
    a.lathe(
        "Pivot", PIVOT, m["dark"], [(0.044, -0.033), (0.044, 0.004), (0.033, 0.023), (0.025, 0.027)], 32, rot
    )
    for j, (start, end, r) in enumerate(((0.022, 0.244, 0.019), (0.24, 0.473, 0.014), (0.469, 0.69, 0.010))):
        a.cylinder(
            f"ChromeStage{j + 1}", PIVOT + AXIS * ((start + end) / 2), m["steel"], r, end - start, 24, rot
        )
        a.cylinder("AerialSleeve", PIVOT + AXIS * (end - 0.006), m["alloy"], r + 0.004, 0.017, 24, rot)
    a.lathe(
        "AntennaTip",
        TIP,
        m["lime"],
        [(0.031 * cos(t), 0.031 * sin(t)) for t in np.linspace(-1.43, 1.43, 12)],
        24,
        rot,
    )


def screw(a, m, x, z):
    pos = (x, -0.315, z)
    a.lathe(
        "Counterbore",
        pos,
        m["black"],
        [(0.028, 0), (0.028, 0.009), (0.024, 0.012), (0.021, 0.012), (0.021, 0.002)],
        24,
        closed=True,
    )
    circle = ring_xy(0.0195, 24)
    corners = ring_xy(0.0095, 6)
    hexagon = [
        tuple((1 - t) * u + t * v for u, v in zip(corners[j], corners[(j + 1) % 6]))
        for j in range(6)
        for t in (0, 0.25, 0.5, 0.75)
    ]
    a.loft(
        "SocketHead",
        pos,
        m["alloy"],
        [(0, circle), (0.007, circle), (0.0095, ring_xy(0.017, 24)), (0.0095, hexagon), (0.003, hexagon)],
    )
    a.cylinder("HexSocket", (x, -0.3185, z), m["black"], 0.0094, 0.0005, 6)


def body(a, m):
    # Two radiused halves step down to the centre gasket.
    for sign in (-1, 1):
        a.box(
            "ChassisFront" if sign < 0 else "ChassisRear",
            (0, sign * 0.15, 0.535),
            (1.85, 0.28, 0.994),
            m["paint"],
            0.064,
            4,
        )
    a.box("CenterSeam", (0, 0, 0.535), (1.823, 0.119, 0.967), m["boot"], 0.049, 4)
    for sign in (-1, 1):
        a.box("Foot", (sign * 0.653, 0, 0.03), (0.324, 0.438, 0.060), m["boot"], 0.022, 3)
        for z in (0.121, 0.949):
            a.box("ShockBoot", (sign * 0.875, 0, z), (0.149, 0.624, 0.21), m["boot"], 0.046, 4)
            for k in (-1, 0, 1):
                a.box("BumperRib", (sign * 0.948, k * 0.064, z), (0.012, 0.026, 0.13), m["dark"], 0.005)
    a.box("VentWell", (0, -0.076, 1.032), (0.64, 0.244, 0.017), m["black"], 0.008)
    # Each cell has an open throat, bevel and a shared recessed dark floor.
    for j in range(14):
        x = (j - 6.5) * 0.044
        outer = rounded(0.044, 0.222, 0.005, 3)
        lip = rounded(0.032, 0.19, 0.015, 3)
        hole = rounded(0.026, 0.184, 0.012, 3)
        a.loft(
            "CoolingSlot",
            (x, -0.076, 1.039),
            m["dark"],
            [(0, outer), (0.013, outer), (0.013, lip), (0.009, hole), (0, hole)],
            UP,
            closed=True,
        )
    carry_handle(a, m)
    aerial(a, m)


def speaker(a, m):
    x, _, z = SPEAKER
    a.box("SpeakerWell", (x, -0.293, z), (0.831, 0.046, 0.855), m["dark"], 0.022, 3)
    a.rim("SpeakerBezel", (x, -0.302, z), m["graphite"], 0.839, 0.862, 0.065, 0.022, 0.037)
    a.lathe(
        "AcousticDish",
        (x, -0.313, z),
        m["black"],
        [
            (0.376, 0),
            (0.387, 0.015),
            (0.383, 0.035),
            (0.374, 0.046),
            (0.348, 0.044),
            (0.334, 0.028),
            (0.326, 0.017),
            (0.270, 0.009),
        ],
        96,
    )
    a.lathe(
        "SpeakerRing",
        (x, -0.343, z),
        m["alloy"],
        [
            (0.375, -0.006),
            (0.375, 0.012),
            (0.371, 0.018),
            (0.367, 0.019),
            (0.354, 0.019),
            (0.349, 0.015),
            (0.348, 0.009),
            (0.348, -0.006),
        ],
        96,
        closed=True,
    )
    a.lathe(
        "PolishedReveal",
        (x, -0.361, z),
        m["steel"],
        [(0.366, 0), (0.365, 0.002), (0.363, 0.002), (0.362, 0)],
        96,
        closed=True,
    )
    a.lathe(
        "Suspension",
        (x, -0.343, z),
        m["boot"],
        [(0.35, -0.004), (0.35, 0.008), (0.345, 0.012), (0.338, 0.012), (0.334, 0.002), (0.334, -0.004)],
        96,
        closed=True,
    )
    a.mesh(
        "SpeakerMesh",
        SPEAKER,
        m["grille"],
        [(u, v, 0) for u, v in ring_xy(0.337, 96)],
        [tuple(range(96))],
        FRONT,
        (0.674, 0.674),
    )
    for sx in (-0.745, -0.015):
        for height in (0.161, 0.899):
            screw(a, m, sx, height)


def knobs(a, m):
    a.lathe(
        "VolumeSeat",
        (0.305, -0.313, 0.36),
        m["black"],
        [(0.125, 0), (0.125, 0.013), (0.118, 0.019), (0.09, 0.019)],
        48,
    )
    a.knurl("VolumeKnob", (0.305, -0.36, 0.36), m["alloy"], 0.103, 0.085, 36, 0.005)
    a.lathe(
        "VolumeCap",
        (0.305, -0.4, 0.36),
        m["bright"],
        [(0.095, 0), (0.095, 0.005), (0.089, 0.011), (0.084, 0.013)],
        64,
    )
    a.box("VolumePointer", (0.279, -0.414, 0.409), (0.012, 0.004, 0.05), m["black"], 0.001, 1, (0, -0.49, 0))
    a.lathe(
        "TuningSeat",
        (0.64, -0.312, 0.36),
        m["black"],
        [(0.167, 0), (0.167, 0.014), (0.159, 0.019), (0.129, 0.019)],
        72,
    )
    a.lathe(
        "TuningDialBase",
        DIAL,
        m["lime"],
        [(0.153, -0.033), (0.158, -0.028), (0.158, -0.009), (0.152, -0.003), (0.14, -0.003), (0.137, -0.033)],
        80,
        closed=True,
    )
    a.knurl("TuningDial", DIAL, m["graphite"], 0.140, 0.104, 52, 0.006)
    a.lathe(
        "DialLip",
        (0.64, -0.408, 0.36),
        m["alloy"],
        [(0.132, 0), (0.129, 0.007), (0.121, 0.009), (0.117, 0.006), (0.117, 0)],
        72,
        closed=True,
    )
    # The face flows into an offset thumb bowl, with no overlapping cap.
    levels = [(0, ring_xy(0.121, 64)), (0.008, ring_xy(0.119, 64)), (0.012, ring_xy(0.114, 64))]
    for r, depth in (
        (0.043, 0.012),
        (0.039, 0.010),
        (0.034, 0.005),
        (0.026, 0.002),
        (0.016, 0.0002),
        (0.008, 0.0001),
    ):
        levels.append((depth, ring_xy(r, 64, center=(0.048, -0.043))))
    a.loft("DishedTuningCap", (0.64, -0.413, 0.36), m["dark"], levels)
    a.box("TuningMarker", (0.611, -0.426, 0.437), (0.013, 0.004, 0.053), m["lime"], 0.0015, 2, (0, -0.36, 0))
    for cx, radius, count in ((0.305, 0.136, 17), (0.64, 0.177, 25)):
        for j in range(count):
            angle = radians(-127 + j * 254 / (count - 1))
            length = 0.019 if not j % 4 else 0.009
            a.box(
                "ScaleTick",
                (cx + radius * sin(angle), -0.317, 0.36 + radius * cos(angle)),
                (0.004, 0.002, length),
                m["lime"] if j == count // 2 else m["ink"],
                rotation=(0, angle, 0),
            )


def controls(a, m):
    a.box("ControlPlate", (0.464, -0.293, 0.53), (0.765, 0.046, 0.855), m["dark"], 0.021, 3)
    a.rim("ControlSurround", (0.464, -0.302, 0.53), m["graphite"], 0.774, 0.862, 0.055, 0.022, 0.031)
    a.rim("DisplayFrame", (0.466, -0.315, 0.757), m["black"], 0.658, 0.296, 0.026, 0.023, 0.032)
    a.box("DisplayBed", (0.466, -0.322, 0.757), (0.627, 0.025, 0.264), m["black"], 0.011)
    a.decal("DisplayGlass", (0.466, -0.335, 0.757), (0.602, 0.244), m["lcd"])
    for j, name in enumerate(("PWR", "BND", "SCAN")):
        x = 0.253 + j * 0.214
        a.box("KeyWell", (x, -0.318, 0.571), (0.192, 0.022, 0.068), m["black"], 0.01)
        a.box("Key_" + name, (x, -0.34, 0.571), (0.173, 0.047, 0.058), m["graphite"], 0.012, 3)
        a.decal("Legend_" + name, (x + 0.011, -0.3638, 0.571), (0.103, 0.034), m[name])
        a.cylinder(
            "Indicator", (x - 0.058, -0.364, 0.571), m["amber" if j == 1 else "lime"], 0.006, 0.003, 16
        )
    for z in (0.161, 0.899):
        screw(a, m, 0.787, z)
    knobs(a, m)


def rear_and_io(a, m):
    a.box("BatterySeal", (0, 0.292, 0.415), (1.323, 0.04, 0.62), m["black"], 0.018, 3)
    a.box("BatteryDoor", (0, 0.308, 0.415), (1.294, 0.037, 0.595), m["dark"], 0.017, 3)
    a.rim("BatteryReveal", (0, 0.317, 0.415), m["graphite"], 1.263, 0.568, 0.047, 0.014, 0.014, REAR)
    a.box("LatchPocket", (0, 0.33, 0.648), (0.268, 0.025, 0.083), m["black"], 0.012)
    a.box("Latch", (0, 0.343, 0.654), (0.202, 0.023, 0.069), m["graphite"], 0.01)
    for j in (-1, 0, 1):
        a.box("LatchRidge", (0, 0.357, 0.654 + 0.014 * j), (0.155, 0.008, 0.006), m["alloy"], 0.002, 1)
    a.box("IdentificationPlate", (0, 0.33, 0.405), (0.889, 0.014, 0.242), m["alloy"], 0.006)
    a.decal("Engraving", (0, 0.3375, 0.405), (0.863, 0.216), m["spec"], REAR)
    for x in (-0.57, 0.57):
        for z in (0.22, 0.61):
            a.cylinder("DoorStud", (x, 0.328, z), m["alloy"], 0.017, 0.008, 16, REAR)
    a.box("IOBed", (0.923, 0, 0.525), (0.024, 0.288, 0.408), m["dark"], 0.011)
    a.rim("PortRecess", (0.93, 0, 0.525), m["boot"], 0.303, 0.423, 0.047, 0.025, 0.032, RIGHT)
    a.lathe(
        "HeadphoneJack",
        (0.934, 0, 0.601),
        m["alloy"],
        [(0.052, 0), (0.052, 0.015), (0.047, 0.021), (0.031, 0.021), (0.026, 0.016), (0.026, 0)],
        40,
        RIGHT,
        closed=True,
    )
    a.cylinder("JackBore", (0.936, 0, 0.601), m["black"], 0.027, 0.001, 32, RIGHT)
    a.rim("USB-C", (0.934, 0, 0.447), m["steel"], 0.149, 0.061, 0.029, 0.009, 0.018, RIGHT)
    a.box("PortCavity", (0.936, 0, 0.447), (0.002, 0.131, 0.042), m["black"])
    a.box("ConnectorTongue", (0.943, 0, 0.447), (0.015, 0.094, 0.009), m["graphite"], 0.003)


def hero(scene, tex):
    a = Assembly(scene, "Relay 06 | 02 Production")
    m = {
        "boot": material("EPDM", "191E23", 0.72),
        "dark": material("Anodized basalt", "263039", 0.37, 0.46),
        "graphite": material("Graphite", "394650", 0.34, 0.57),
        "steel": material("Polished chrome", "D6E4EB", 0.165, 1),
        "alloy": material("Satin aluminium", "AFBEC8", 0.305, 1),
        "bright": material("Turned aluminium", "E2E6E7", 0.26, 0.91),
        "black": material("Cavity", "06090C", 0.94, spec=0.07),
        "ink": material("Scale ink", "DAE1D8", 0.49),
        "lime": material("Signal collar", LIME, 0.28, 0.32, 0.32),
        "amber": material("Band pilot", "FF9D29", 0.28, 0.07, 0.85),
        "grille": tex.attach(material("Perforated steel", "34414B"), grille_maps()),
        "lcd": tex.attach(material("LCD bonded glass", "071510", 0.23, glow=0.87, coat=1), lcd_maps()),
    }
    for alloy in ("alloy", "bright"):
        bsdf = shader(m[alloy])
        for socket in ("Anisotropic IOR Level", "Anisotropic"):
            if socket in bsdf.inputs:
                bsdf.inputs[socket].default_value = 0.38
                break
    for label, pixels in print_maps().items():
        m[label] = tex.attach(material(label, "FFFFFF", 0.43, 0.19), {label: pixels})
    grain, rough = grain_maps(PAINTS["orange"][2])
    m["paint"] = tex.attach(
        material("Safety orange", ORANGE, 0.38, 0.04), {"shell_normal": grain, "shell_mr": rough}
    )
    body(a, m)
    speaker(a, m)
    controls(a, m)
    rear_and_io(a, m)
    return (
        a,
        {
            "tuning_dial_center": DIAL,
            "speaker_grille_center": SPEAKER,
            "antenna_tip": TIP,
            "tuning_dial_face": (0.64, -0.425, 0.36),
        },
        m["paint"],
    )


def y_up(point):
    x, y, z = point
    return [round(float(c), 7) for c in (x, z, -y)]


def vertices(assembly):
    return np.array([tuple(obj.matrix_world @ v.co) for obj in assembly.parts for v in obj.data.vertices])


def glb_stats(path):
    """Count the indices actually delivered, including splits at UV and normal seams."""
    with path.open("rb") as f:
        magic, version, size, length, kind = struct.unpack("<4sIII4s", f.read(20))
        if (magic, version, kind) != (b"glTF", 2, b"JSON") or size != path.stat().st_size:
            raise ValueError("Malformed GLB header")
        doc = json.loads(f.read(length))
        blob_size, blob_type = struct.unpack("<I4s", f.read(8))
        if blob_type != b"BIN\0" or blob_size + f.tell() != size:
            raise ValueError("Invalid binary buffer")
        base = f.tell()
        embedded = []
        for img in doc.get("images", []):
            view = doc["bufferViews"][img["bufferView"]]
            f.seek(base + view.get("byteOffset", 0))
            header = f.read(24)
            info = dict(name=img.get("name", ""), mime=img["mimeType"], bytes=view["byteLength"])
            if header.startswith(b"\x89PNG"):
                info["width"], info["height"] = struct.unpack(">II", header[16:24])
            embedded.append(info)
    tris = count = 0
    for node in doc["nodes"]:
        if "mesh" not in node:
            continue
        for prim in doc["meshes"][node["mesh"]]["primitives"]:
            attrs = prim["attributes"]
            if prim.get("mode", 4) != 4 or "TEXCOORD_0" not in attrs or "NORMAL" not in attrs:
                raise ValueError("Incomplete mesh export")
            count += doc["accessors"][attrs["POSITION"]]["count"]
            inds = doc["accessors"][prim.get("indices", attrs["POSITION"])]["count"]
            if inds % 3:
                raise ValueError("Invalid triangle list")
            tris += inds // 3
    return {"glb_bytes": size, "vertices": count, "triangles": tris, "embedded_images": embedded}


def export(out, tag, assembly, anchors):
    bpy.context.view_layer.update()
    for obj in list(bpy.context.selected_objects):
        obj.select_set(False)
    for obj in [assembly.root, *assembly.parts]:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = assembly.root
    coords = vertices(assembly)
    points = coords[:, [0, 2, 1]] * [1, 1, -1]
    if abs(points[:, 1].min()) > 1e-6 or not np.isfinite(points).all():
        raise ValueError(f"{tag} has invalid coordinates or ground contact")
    path = out / f"relay_06_{tag}.glb"
    temporary = path.with_suffix(".partial.glb")
    result = bpy.ops.export_scene.gltf(
        filepath=str(temporary),
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_texcoords=True,
        export_normals=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_animations=False,
        export_cameras=False,
        export_lights=False,
    )
    if "FINISHED" not in result:
        raise RuntimeError(f"Export failed for {tag}")
    stats = glb_stats(temporary)
    stats.update(
        file=path.name,
        mesh_vertices=len(coords),
        bounds={"min": points.min(axis=0).round(7).tolist(), "max": points.max(axis=0).round(7).tolist()},
        pins={key: y_up(p) for key, p in anchors.items()},
    )
    if not stats["triangles"] or (tag == "v2" and len(stats["embedded_images"]) < 11):
        raise RuntimeError(f"{tag} export is missing geometry or maps")
    if tag == "v2" and (not 12000 <= stats["triangles"] <= 45000 or stats["glb_bytes"] > 4000000):
        print(
            "Relay 06 | outside preferred mobile budget", stats["triangles"], stats["glb_bytes"], flush=True
        )
    temporary.replace(path)
    print(f"Relay 06 | {tag} | {stats['triangles']} triangles | {stats['glb_bytes']} bytes", flush=True)
    return stats


def set_device(scene, backend):
    if backend == "CPU":
        scene.cycles.device = "CPU"
        return True
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        prefs.compute_device_type = backend
        prefs.refresh_devices()
        if not any(d.type == backend for d in prefs.devices):
            return False
        for d in prefs.devices:
            d.use = d.type == backend
        scene.cycles.device = "GPU"
        return True
    except (AttributeError, KeyError, TypeError, ValueError, RuntimeError):
        return False


def configure(scene):
    scene.render.engine = "CYCLES"
    scene.render.resolution_percentage = 100
    scene.render.image_settings.media_type = "IMAGE"
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.render.image_settings.color_depth = "8"
    scene.render.image_settings.compression = 18
    scene.render.film_transparent = False
    scene.render.use_persistent_data = True
    scene.render.fps = 18
    scene.cycles.max_bounces = 5
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 3
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.seed = 606
    scene.view_settings.view_transform = "AgX"
    for look in ("AgX - Medium High Contrast", "AgX - Punchy", "None"):
        try:
            scene.view_settings.look = look
            break
        except (TypeError, ValueError):
            continue
    scene.view_settings.exposure = 0.1
    try:
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
        scene.cycles.use_denoising = True
        if hasattr(scene.cycles, "denoising_use_gpu"):
            scene.cycles.denoising_use_gpu = False
    except (AttributeError, TypeError, ValueError, RuntimeError):
        scene.cycles.use_denoising = False
    return next(b for b in ("OPTIX", "CUDA", "CPU") if set_device(scene, b))


class Studio:
    def __init__(self, scene):
        self.scene = scene
        self.stage = Assembly(scene, "STAGING")
        world = bpy.data.worlds.new("Soft slate")
        scene.world = world
        bg = next((node for node in world.node_tree.nodes if node.type == "BACKGROUND"), None)
        if bg is None:
            bg = world.node_tree.nodes.new("ShaderNodeBackground")
            output = world.node_tree.nodes.new("ShaderNodeOutputWorld")
            world.node_tree.links.new(bg.outputs[0], output.inputs["Surface"])
        bg.inputs[0].default_value = (0.17, 0.207, 0.26, 1)
        bg.inputs[1].default_value = 0.32
        # The curved sweep and falloff of the key create the background gradient.
        profile = [(-12, 0), (1.6, 0)]
        profile += [(1.6 + 1.65 * sin(t), 1.65 * (1 - cos(t))) for t in np.linspace(0, pi / 2, 41)[1:]]
        profile.append((3.25, 10))
        verts = [(x, y, z) for y, z in profile for x in (-12, 12)]
        faces = [(j, j + 1, j + 3, j + 2) for j in range(0, len(verts) - 2, 2)]
        floor = material("Slate sweep", "121B25", 0.58, spec=0.24)
        self.stage.mesh("Cyclorama", (0, 0, 0), floor, verts, faces, smooth=True)
        lens = bpy.data.cameras.new("Product 64 mm")
        lens.lens, lens.sensor_width, lens.sensor_fit = 64, 36, "HORIZONTAL"
        self.camera = self.stage.object(lens, "Product Camera", (0, 0, 0))
        scene.camera = self.camera
        self.lights = []
        for name, pos, size, height in (
            ("Key", (2.65, -3.15, 3.98), 2.45, 2.1),
            ("Edge", (-2.32, 1.52, 3.14), 1.22, 2.8),
            ("Fill", (-2.8, -2.14, 1.92), 2.45, 2.35),
        ):
            data = bpy.data.lights.new(name, "AREA")
            data.shape, data.size, data.size_y = "RECTANGLE", size, height
            lamp = self.stage.object(data, name, pos)
            lamp.rotation_euler = (Vector((0, 0, 0.68)) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
            self.lights.append(data)

    def shot(self, models, tag, angle, elevation, orbit=False):
        for key, model in models.items():
            model.group.hide_render = key != tag
            model.root.rotation_euler.z = 0
        self.scene.view_layers[0].update()
        hero = tag == "v2"
        for light, energy, color in zip(
            self.lights,
            (525, 625, 150) if hero else (365, 170, 325),
            ((1, 0.86, 0.73), (0.56, 0.76, 1), (0.81, 0.91, 1)),
        ):
            light.energy = energy
            light.color = color if hero else (1, 1, 1)
        # Fit actual vertices to the sensor. For a loop, enclose the entire swept
        # profile so framing never breathes and the whip cannot clip at the back.
        pts = vertices(models[tag])
        az, el = radians(angle), radians(elevation)
        target = np.array([0, 0, pts[:, 2].max() / 2])
        pts -= target
        if orbit:
            radii = np.linalg.norm(pts[:, :2], axis=1)
            pts = np.vstack(
                [
                    np.column_stack((radii * u, radii * v, pts[:, 2]))
                    for u, v in ((1, 0), (-1, 0), (0, 1), (0, -1))
                ]
            )
            az_fit = 0
        else:
            az_fit = az
        along = pts[:, 0] * sin(az_fit) - pts[:, 1] * cos(az_fit)
        y = pts[:, 2] * cos(el) - along * sin(el)
        x = pts[:, 0] * cos(az_fit) + pts[:, 1] * sin(az_fit)
        z = pts[:, 2] * sin(el) + along * cos(el)
        cam = self.camera
        slope = cam.data.sensor_width / cam.data.lens
        lo, hi = float(z.max()) + 0.1, 16.0
        for _ in range(28):
            mid = (lo + hi) / 2
            v = y / (mid - z) / slope
            if np.ptp(v) > 0.89 * 9 / 16 or np.abs(x / (mid - z) / slope).max() > 0.45:
                lo = mid
            else:
                hi = mid
        v = y / (hi - z) / slope
        cam.data.shift_y = float((v.max() + v.min()) / 2)
        direction = Vector((sin(az) * cos(el), -cos(az) * cos(el), sin(el)))
        cam.location = Vector(tuple(target)) + direction * hi
        cam.rotation_euler = (-direction).to_track_quat("-Z", "Y").to_euler()
        self.scene.view_layers[0].update()


def checkpoint(out, report):
    part = out / "relay_manifest.partial.json"
    part.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    json.loads(part.read_text(encoding="utf-8"))
    part.replace(out / "relay_manifest.json")


def render(scene, path, samples, report, quick=False, frame=False):
    width, height = (960, 540) if frame else (1280, 720)
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.cycles.samples = (2 if frame else 4) if quick else samples
    temporary = path.with_suffix(".partial.png")
    scene.render.filepath = str(temporary)
    start = time.perf_counter()
    while True:
        try:
            result = bpy.ops.render.render(write_still=True)
            if "FINISHED" not in result:
                raise RuntimeError("Render was cancelled")
            break
        except RuntimeError as err:
            msg = str(err).lower()
            if "denois" in msg and scene.cycles.use_denoising:
                scene.cycles.use_denoising = False
                print("Relay 06 | denoiser unavailable, retrying without denoising", flush=True)
            elif report["device"] != "CPU" and any(
                x in msg for x in ("optix", "cuda", "device", "gpu", "memory")
            ):
                options = ("CUDA", "CPU") if report["device"] == "OPTIX" else ("CPU",)
                report["device"] = next(b for b in options if set_device(scene, b))
                print("Relay 06 | retrying on", report["device"], flush=True)
            else:
                raise
    with temporary.open("rb") as f:
        header = f.read(24)
        if not header.startswith(b"\x89PNG") or struct.unpack(">II", header[16:24]) != (width, height):
            raise RuntimeError("Invalid rendered PNG")
    temporary.replace(path)
    name = f"{path.parent.name}/{path.name}" if frame else path.name
    report["renders"][name] = dict(
        seconds=round(time.perf_counter() - start, 3),
        samples=scene.cycles.samples,
        device=report["device"],
        denoised=scene.cycles.use_denoising,
        width=width,
        height=height,
    )


def encode(out, tag, count):
    exe = shutil.which("ffmpeg")
    if not exe:
        return "frames only (ffmpeg unavailable)"
    target = out / f"demo_clip_{tag}.mp4"
    part = target.with_suffix(".partial.mp4")
    try:
        subprocess.run(
            [
                exe,
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostdin",
                "-y",
                "-framerate",
                "18",
                "-start_number",
                "1",
                "-i",
                str(out / f"frames_{tag}" / "frame_%04d.png"),
                "-frames:v",
                str(count),
                "-an",
                "-c:v",
                "libx264",
                "-preset",
                "medium",
                "-crf",
                "16",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                str(part),
            ],
            timeout=120,
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        if part.stat().st_size < 100:
            raise OSError("Empty video")
        part.replace(target)
        return target.name
    except (OSError, subprocess.SubprocessError) as err:
        print("Relay 06 | retaining PNGs, encoder failed:", type(err).__name__, flush=True)
        return "frames only (encoder failed)"


def run_job(out, quick, tex):
    start = time.perf_counter()
    scene = bpy.context.scene
    # In a fresh background startup only. Leave existing datablocks intact.
    for obj in list(scene.objects):
        for coll in list(obj.users_collection):
            coll.objects.unlink(obj)
    device = configure(scene)
    report = dict(
        blender=bpy.app.version_string,
        blender_version=list(bpy.app.version),
        device=device,
        coordinates="world metres, glTF +Y up, +Z front, antenna tip at ball centre for v2",
        quick=quick,
        textures=tex.stats,
        renders={},
        videos={},
        models={},
        fps=18,
        complete=False,
    )
    first, pins1 = blockout(scene)
    second, pins2, paint = hero(scene, tex)
    models = {"v1": first, "v2": second}
    for tag, pins in (("v1", pins1), ("v2", pins2)):
        report["models"][tag] = export(out, tag, models[tag], pins)
    checkpoint(out, report)
    studio = Studio(scene)
    studio.shot(models, "v2", 23, 12)
    first.group.hide_viewport = True
    scene.render.resolution_x, scene.render.resolution_y = 1280, 720
    scene.cycles.samples = 4 if quick else 64
    scene.render.filepath = "//render_v2.png"
    bpy.context.preferences.filepaths.save_version = 0
    saved = bpy.ops.wm.save_as_mainfile(
        filepath=str(out / "relay_06.blend"),
        copy=True,
        compress=True,
        relative_remap=False,
        check_existing=False,
    )
    if "FINISHED" not in saved:
        raise RuntimeError("Could not save packed studio")
    first.group.hide_viewport = False
    for tag, samples in (("v1", 24), ("v2", 64)):
        studio.shot(models, tag, 23, 12)
        render(scene, out / f"render_{tag}.png", samples, report, quick)
        checkpoint(out, report)
    bs = shader(paint)
    rough_node = next(
        n for n in paint.node_tree.nodes if n.type == "TEX_IMAGE" and n.image.name.startswith("shell_mr")
    )
    orange_map = rough_node.image
    studio.shot(models, "v2", 31, 15)
    for name in ("orange", "sky", "lime"):
        color, metal, roughness = PAINTS[name]
        bs.inputs["Base Color"].default_value = linear(color)
        bs.inputs["Metallic"].default_value = metal
        if name != "orange":
            rough_node.image = tex.image(name + "_mr", grain_maps(roughness)[1], True)
        render(scene, out / f"variant_{name}.png", 48, report, quick)
        checkpoint(out, report)
    bs.inputs["Base Color"].default_value = linear(ORANGE)
    bs.inputs["Metallic"].default_value = PAINTS["orange"][1]
    rough_node.image = orange_map
    count = 4 if quick else 72
    report["frames_per_model"] = count
    for tag, samples in (("v1", 12), ("v2", 24)):
        studio.shot(models, tag, 23, 12, orbit=True)
        folder = out / f"frames_{tag}"
        folder.mkdir(exist_ok=True)
        for i in range(count):
            models[tag].root.rotation_euler.z = tau * i / count
            render(scene, folder / f"frame_{i + 1:04d}.png", samples, report, quick, frame=True)
            if (i + 1) % 12 == 0:
                checkpoint(out, report)
        models[tag].root.rotation_euler.z = 0
        report["videos"][tag] = encode(out, tag, count)
        checkpoint(out, report)
    report.update(complete=True, elapsed_seconds=round(time.perf_counter() - start, 3))
    checkpoint(out, report)
    print("Relay 06 | complete", flush=True)


def main():
    if bpy.app.version < (5, 2, 0) or not bpy.app.background or bpy.data.filepath:
        raise RuntimeError("Use a fresh Blender 5.2 --background --factory-startup process")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=os.environ.get("JOB_OUT"))
    parser.add_argument(
        "--quick", action="store_true", help="4 samples for stills, four 2-sample frames per model"
    )
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else [])
    if not args.out:
        parser.error("Pass --out or set JOB_OUT")
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    run_job(out, args.quick, Textures())


if __name__ == "__main__":
    main()
