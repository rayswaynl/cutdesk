"""Headless Blender 5.2 studio. Supply JOB_IN/JOB_OUT or -- --in DIR --out DIR [--quick].

The GLBs remain untouched. Review pins use source glTF coordinates. The manifest
also records the grounded placement, its pins and top-left image coordinates.
"""

import argparse
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

import bpy
import numpy as np
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector

LIVERIES = {"olive": "4B573A", "slate": "485E70", "sand": "A88D63"}
FPS = 18
UP = Vector((0, 0, 1))
# The nose faces -Y in Blender. Aircraft right is -X.
FRONT = Vector((-0.86, -0.51, 0)).normalized()
RIGHT = UP.cross(FRONT)
ASPECT = 16 / 9


def linear(hex_color):
    def channel(i):
        s = int(hex_color[i : i + 2], 16) / 255
        return s / 12.92 if s <= 0.04045 else ((s + 0.055) / 1.055) ** 2.4

    return tuple(channel(i) for i in (0, 2, 4)) + (1.0,)


def gltf(p):
    return [float(p[0]), float(p[2]), -float(p[1])]


def bounds(points):
    lo, hi = points.min(axis=0), points.max(axis=0)
    return {"min": lo.tolist(), "max": hi.tolist(), "size": (hi - lo).tolist()}


def configure(scene):
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = "OPTIX"
    prefs.refresh_devices()
    for device in prefs.devices:
        device.use = device.type == "OPTIX"
    devices = [d.name for d in prefs.devices if d.use and d.type == "OPTIX"]
    if not devices:
        raise RuntimeError("An OptiX GPU is required")
    r = scene.render
    r.engine = "CYCLES"
    r.resolution_percentage = 100
    r.image_settings.media_type = "IMAGE"
    r.image_settings.file_format = "PNG"
    r.image_settings.color_mode = "RGB"
    r.image_settings.color_depth = "8"
    r.film_transparent = False
    r.use_persistent_data = True
    r.fps = FPS
    scene.cycles.device = "GPU"
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = "OPENIMAGEDENOISE"
    scene.cycles.use_adaptive_sampling = False
    scene.cycles.max_bounces = 5
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 3
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.view_settings.exposure = 0.35
    return {"backend": "OPTIX", "gpu": devices, "denoiser": scene.cycles.denoiser}


def add(scene, name, data=None):
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    return obj


def principled(tree):
    return next(node for node in tree.nodes if node.type == "BSDF_PRINCIPLED")


def studio(scene):
    scene.world = bpy.data.worlds.new("Hangar")
    bg = next(n for n in scene.world.node_tree.nodes if n.type == "BACKGROUND")
    bg.inputs["Color"].default_value = linear("879AB5")
    bg.inputs["Strength"].default_value = 0.32

    # A continuous floor, quarter-circle cove and vertical wall facing the camera.
    profile = [(-40, 0)]
    for angle in np.linspace(0, math.pi / 2, 33):
        profile.append((10 + 5 * math.sin(angle), 5 - 5 * math.cos(angle)))
    profile.append((15, 30))
    verts = [x * RIGHT - y * FRONT + h * UP for y, h in profile for x in (-40, 40)]
    faces = [(i, i + 1, i + 3, i + 2) for i in range(0, len(verts) - 2, 2)]
    mesh = bpy.data.meshes.new("Cove")
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    for face in mesh.polygons:
        face.use_smooth = True
    add(scene, "Cyclorama", mesh)
    mat = bpy.data.materials.new("Satin slate")
    mesh.materials.append(mat)
    tree = mat.node_tree
    shader = principled(tree)
    shader.inputs["Roughness"].default_value = 0.42
    shader.inputs["Metallic"].default_value = 0.16
    geo = tree.nodes.new("ShaderNodeNewGeometry")
    xyz = tree.nodes.new("ShaderNodeSeparateXYZ")
    ramp = tree.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].color = linear("0B0F14")
    ramp.color_ramp.elements[1].color = linear("1B2533")
    height = tree.nodes.new("ShaderNodeMath")
    height.operation = "MULTIPLY"
    height.inputs[1].default_value = 1 / 6
    tree.links.new(geo.outputs["Position"], xyz.inputs[0])
    tree.links.new(xyz.outputs["Z"], height.inputs[0])
    tree.links.new(height.outputs[0], ramp.inputs[0])
    tree.links.new(ramp.outputs[0], shader.inputs["Base Color"])
    tree.links.new(ramp.outputs[0], shader.inputs["Emission Color"])
    shader.inputs["Emission Strength"].default_value = 0.38

    for name, pos, color, watts, width, depth in (
        ("Key", (6, 6, 10), "FFE8D1", 3500, 7, 5),
        ("Rim", (-6, -6, 8), "9ACBFF", 5100, 10, 2),
        ("Fill", (-6, 5, 5), "C1DAFF", 1450, 8, 6),
    ):
        light = bpy.data.lights.new(name, "AREA")
        light.shape = "RECTANGLE"
        light.size, light.size_y = width, depth
        light.energy, light.color = watts, linear(color)[:3]
        box = add(scene, name, light)
        box.location = RIGHT * pos[0] + FRONT * pos[1] + UP * pos[2]
        box.rotation_euler = (UP * 2 - box.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = add(scene, "Hero", bpy.data.cameras.new("Hero"))
    scene.camera.data.lens = 48
    scene.camera.data.sensor_fit = "HORIZONTAL"


def paint(meshes, factors):
    """Multiply linear vertex paint by its PBR factor exactly once."""
    controls = []
    wired = {}
    for obj in meshes:
        mesh = obj.data
        layer = mesh.color_attributes[0].name if mesh.color_attributes else None
        for mat in mesh.materials:
            kind = mat.name.partition(".")[0]
            tree = mat.node_tree
            shader = principled(tree)
            if kind == "glass":  # This primitive has no COLOR_0.
                shader.inputs["Coat Weight"].default_value = 0.45
                shader.inputs["Coat Roughness"].default_value = 0.08
                continue
            if not layer or kind not in factors:
                raise ValueError(f"Missing paint data on {obj.name}")
            if mat in wired:
                if wired[mat] != layer:
                    raise ValueError("Shared material has inconsistent paint layers")
                continue
            color = tree.nodes.new("ShaderNodeVertexColor")
            color.layer_name = layer
            mix = tree.nodes.new("ShaderNodeMixRGB")
            mix.blend_type = "MULTIPLY"
            mix.inputs[0].default_value = 1
            mix.inputs[2].default_value = factors[kind]
            tree.links.new(color.outputs["Color"], mix.inputs[1])
            tree.links.new(mix.outputs[0], shader.inputs["Base Color"])
            if kind == "skin":
                controls.append(mix.inputs[2])
            wired[mat] = layer
    if not controls:
        raise ValueError("Missing skin material")
    return controls


def world_vertices(obj):
    co = np.empty(len(obj.data.vertices) * 3, dtype=np.float32)
    obj.data.vertices.foreach_get("co", co)
    matrix = np.array(obj.matrix_world)
    return co.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]


def load_model(scene, path):
    with path.open("rb") as source:
        size = struct.unpack_from("<I", source.read(20), 12)[0]
        doc = json.loads(source.read(size))
    factors = {
        mat["name"]: mat["pbrMetallicRoughness"].get("baseColorFactor", [1] * 4)
        for mat in doc["materials"]
    }
    before = set(scene.objects)
    if "FINISHED" not in bpy.ops.import_scene.gltf(filepath=str(path)):
        raise RuntimeError("GLB import failed")
    objects = set(scene.objects) - before
    meshes = [obj for obj in objects if obj.type == "MESH"]
    root = add(scene, "Turntable")
    for obj in objects:
        if obj.parent is None:
            obj.parent = root
    bpy.context.view_layer.update()
    controls = paint(meshes, factors)
    clouds = {obj.name.partition(".")[0]: world_vertices(obj) for obj in meshes}
    vertices = np.concatenate(list(clouds.values()))
    source = vertices[:, [0, 2, 1]] * [1, 1, -1]
    lo, hi = vertices.min(axis=0), vertices.max(axis=0)
    shift = -(lo + hi) / 2
    shift[2] = -lo[2]
    root.location = shift
    bpy.context.view_layer.update()
    triangles = sum(len(obj.data.loop_triangles) for obj in meshes)
    primitives = [p for m in doc["meshes"] for p in m["primitives"]]
    expected = sum(doc["accessors"][p["indices"]]["count"] // 3 for p in primitives)
    if triangles != expected:
        raise ValueError(f"Triangle count changed during import: {expected} -> {triangles}")

    # Snap to actual surface vertices. The coarse mesh folds the chin into the hull.
    landmarks = doc["nodes"][0]["extras"]["points"]
    mount = min(landmarks["mounts"], key=lambda p: p[0])
    targets = {
        "nose_turret": ("turret", (-0.21, -1.47, 2.48)),
        "cockpit_canopy": ("hull", (-0.46, 0.65, 2.40)),
        "rotor_hub": ("rotor", landmarks["hub"]),
        "wing_pod": ("hull", mount),
    }
    pins = {}
    for key, (part, (x, y, z)) in targets.items():
        cloud = clouds.get(part, clouds["hull"])
        delta = cloud - (x, -z, y)
        pins[key] = cloud[np.argmin((delta * delta).sum(axis=1))]
    info = {
        "bytes": path.stat().st_size,
        "nodes": len(doc["nodes"]),
        "meshes": len(meshes),
        "vertices": len(vertices),
        "triangles": triangles,
        "scale": 1.0,
        "source_bounds_gltf": bounds(source),
        "translation_gltf": gltf(shift),
        "bounds_gltf": bounds(source + gltf(shift)),
        "bounds_blender": bounds(vertices + shift),
        "pins": {key: gltf(p) for key, p in pins.items()},
        "pins_grounded_gltf": {key: gltf(p + shift) for key, p in pins.items()},
    }
    return root, meshes, controls, vertices + shift, info


def frame(scene, points, turntable=False):
    """Fit the perspective frustum to the mesh or its entire swept volume."""
    camera = scene.camera
    data = camera.data
    pitch = math.radians(9)
    c, s = math.cos(pitch), math.sin(pitch)
    direction = FRONT * c + UP * s
    vertical = UP * c - FRONT * s
    target = UP * (points[:, 2].max() * 0.5)
    relative = points - np.array(target)
    tx = data.sensor_width / (2 * data.lens)
    ty = tx / ASPECT
    margin = 0.91
    data.shift_x = data.shift_y = 0
    if turntable:
        # Maximize depth + signed lateral displacement / half-FOV tangent
        # over every azimuth analytically, including between sampled frames.
        radius = np.hypot(relative[:, 0], relative[:, 1])
        z = relative[:, 2]
        distance = np.max(radius * math.hypot(c, 1 / (margin * tx)) + z * s)
        for k in (-1 / (margin * ty), 1 / (margin * ty)):
            distance = max(distance, np.max(radius * abs(c - s * k) + z * (s + c * k)))
    else:
        x, y, depth = (relative @ np.array(axis) for axis in (RIGHT, vertical, direction))
        near, far = depth.max() + 0.01, np.linalg.norm(relative, axis=1).max() * 10
        for _ in range(24):
            d = (near + far) / 2
            if (
                np.ptp(x / (d - depth)) <= 2 * margin * tx
                and np.ptp(y / (d - depth)) <= 2 * margin * ty
            ):
                far = d
            else:
                near = d
        distance = far
        # With horizontal sensor fit, both lens shifts are in image widths.
        for axis, prop in ((x, "shift_x"), (y, "shift_y")):
            projected = axis / (distance - depth)
            setattr(data, prop, (projected.min() + projected.max()) / (4 * tx))
    camera.location = target + direction * float(distance)
    camera.rotation_euler = (-direction).to_track_quat("-Z", "Y").to_euler()
    bpy.context.view_layer.update()
    return {
        "location_gltf": gltf(camera.location),
        "target_gltf": gltf(target),
        "lens_mm": data.lens,
        "sensor_width_mm": data.sensor_width,
        "shift": [data.shift_x, data.shift_y],
    }


def project(scene, info):
    screen = {}
    for key, (x, y, z) in info["pins_grounded_gltf"].items():
        u, v, depth = world_to_camera_view(scene, scene.camera, Vector((x, -z, y)))
        if not (depth > 0 and 0 <= u <= 1 and 0 <= v <= 1):
            raise ValueError(f"Pin outside camera: {key}")
        screen[key] = [u, 1 - v]
    print("Hero pins (top left)", json.dumps(screen), flush=True)
    return screen


def render(scene, path):
    scene.render.filepath = str(path)
    if "FINISHED" not in bpy.ops.render.render(write_still=True):
        raise RuntimeError(f"Render failed for {path.name}")
    if not path.stat().st_size:
        raise RuntimeError("Empty frame")


def encode(folder, count):
    exe = shutil.which("ffmpeg")
    if not exe:
        return None
    clip = folder.with_suffix(".mp4")
    temp = folder / "encoding.mp4"
    subprocess.run(
        [
            exe,
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-framerate",
            str(FPS),
            "-start_number",
            "0",
            "-i",
            str(folder / "%03d.png"),
            "-frames:v",
            str(count),
            "-an",
            "-c:v",
            "libx264",
            "-crf",
            "16",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(temp),
        ],
        check=True,
    )
    temp.replace(clip)
    for i in range(count):
        (folder / f"{i:03d}.png").unlink()
    if not any(folder.iterdir()):
        folder.rmdir()
    return clip.name


def save_manifest(out, report):
    with NamedTemporaryFile("w", dir=out, encoding="utf-8", delete=False) as handle:
        temp = Path(handle.name)
        json.dump(report, handle, indent=2, allow_nan=False)
    json.loads(temp.read_text(encoding="utf-8"))
    temp.replace(out / "halberd_manifest.json")


def showcase(scene, args, version, report):
    start = time.perf_counter()
    root, meshes, controls, points, info = load_model(scene, args.source / f"halberd_{version}.glb")
    report["models"][version] = info
    info["setup_seconds"] = time.perf_counter() - start
    r = scene.render
    r.resolution_x, r.resolution_y = (320, 180) if args.quick else (1280, 720)
    info["hero_camera"] = frame(scene, points)
    info["pins_screen"] = project(scene, info)
    outputs = info["outputs"] = {}

    def still(label, samples):
        path = args.out / f"halberd_{label}.png"
        scene.cycles.samples = 2 if args.quick else samples
        started = time.perf_counter()
        render(scene, path)
        outputs[path.name] = {
            "size": [r.resolution_x, r.resolution_y],
            "samples": scene.cycles.samples,
            "seconds": time.perf_counter() - started,
        }
        save_manifest(args.out, report)

    still(f"render_{version}", 24 if version == "v1" else 64)
    if version == "v2":
        original = [socket.default_value[:] for socket in controls]
        for name, tint in LIVERIES.items():
            for socket in controls:
                socket.default_value = linear(tint)
            still(f"livery_{name}", 48)
        for socket, color in zip(controls, original):
            socket.default_value = color

    r.resolution_x, r.resolution_y = (320, 180) if args.quick else (960, 540)
    scene.cycles.samples = 1 if args.quick else (12 if version == "v1" else 24)
    info["clip_camera"] = frame(scene, points, turntable=True)
    folder = args.out / f"halberd_clip_{version}"
    folder.mkdir(exist_ok=True)
    count = 4 if args.quick else 72
    started = time.perf_counter()
    for i in range(count):
        root.rotation_euler.z = math.tau * i / count
        render(scene, folder / f"{i:03d}.png")
    elapsed = time.perf_counter() - started
    clip = encode(folder, count)
    outputs[clip or folder.name] = {
        "size": [r.resolution_x, r.resolution_y],
        "samples": scene.cycles.samples,
        "frames": count,
        "fps": FPS,
        "duration": count / FPS,
        "render_seconds": elapsed,
        "encode_seconds": time.perf_counter() - started - elapsed,
    }
    for obj in meshes:
        obj.hide_render = True
    info["total_seconds"] = time.perf_counter() - start
    save_manifest(args.out, report)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--in", dest="source", type=Path, default=os.getenv("JOB_IN"))
    parser.add_argument("--out", type=Path, default=os.getenv("JOB_OUT"))
    parser.add_argument(
        "--quick", action="store_true", help="320x180 stills and four frames per clip"
    )
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else [])
    if not args.source or not args.out:
        parser.error("Set JOB_IN and JOB_OUT or supply --in and --out")
    if bpy.app.version[:2] != (5, 2) or not bpy.app.background or bpy.data.filepath:
        parser.error("Use Blender 5.2 in background mode with factory startup")
    args.source, args.out = args.source.resolve(), args.out.resolve()
    args.out.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    for obj in scene.objects:
        obj.hide_render = True
    report = {
        "blender": bpy.app.version_string,
        "device": configure(scene),
        "quick": args.quick,
        "coordinates": "Metres. Pins are original glTF Y-up. Add translation_gltf for the stage. Screen origin is top left.",
        "models": {},
    }
    studio(scene)
    for version in ("v1", "v2"):
        showcase(scene, args, version, report)


if __name__ == "__main__":
    main()
