# SPDX-License-Identifier: GPL-3.0-or-later
import math
import time
from pathlib import Path

import bmesh
import bpy
from bpy_extras.anim_utils import action_get_channelbag_for_slot
from mathutils import Matrix, Vector

from .timeline_live import DEFAULT_ALIGNMENT, ae_seconds, optional_json


VERSION = 1
COMP_KEY = "krutoi_ae_composition"
LAYER_KEY = "krutoi_ae_layer"
PIXEL = 0.01
AXES = Matrix(((1, 0, 0), (0, 0, 1), (0, -1, 0)))


def destination(scene, key, name):
    collection = next((child for child in scene.collection.children if child.get(COMP_KEY) == key), None)
    if collection is None:
        collection = bpy.data.collections.new(f"3D из After Effects · {name}")
        collection[COMP_KEY] = key
        scene.collection.children.link(collection)
    return collection


def import_file(path):
    if not path.is_file():
        raise ValueError(f"Файл модели недоступен: {path.name}")
    suffix = path.suffix.lower()
    view_layer = bpy.context.view_layer
    active = view_layer.objects.active
    selected = tuple(bpy.context.selected_objects)
    before = set(bpy.data.objects)
    try:
        if suffix in (".glb", ".gltf"):
            result = bpy.ops.import_scene.gltf(filepath=str(path))
        elif suffix == ".obj":
            result = bpy.ops.wm.obj_import(filepath=str(path))
        elif suffix == ".fbx":
            result = bpy.ops.import_scene.fbx(filepath=str(path))
        else:
            raise ValueError(f"Формат модели не поддерживается: {suffix}")
        objects = set(bpy.data.objects) - before
        if "FINISHED" not in result or not objects:
            raise ValueError(f"Blender не импортировал модель: {path.name}")
        return objects
    except Exception:
        for obj in set(bpy.data.objects) - before:
            bpy.data.objects.remove(obj, do_unlink=True)
        raise
    finally:
        for obj in tuple(bpy.context.selected_objects):
            if obj not in selected:
                obj.select_set(False)
        for obj in selected:
            obj.select_set(True)
        view_layer.objects.active = active


def model_alignment(objects, rectangle):
    bounds = [obj.matrix_world @ Vector(corner)
              for obj in objects if obj.type == "MESH" for corner in obj.bound_box]
    if not bounds:
        return 1, Vector()
    left, top, width, height = rectangle
    xs = [point.x for point in bounds]
    zs = [point.z for point in bounds]
    spans = ((width, max(xs) - min(xs)), (height, max(zs) - min(zs)))
    scales = [pixels * PIXEL / size for pixels, size in spans if pixels > 0 and size > 1e-8]
    scale = sum(scales) / len(scales) if scales else 1
    offset = Vector((left * PIXEL - min(xs) * scale, 0, -top * PIXEL - max(zs) * scale))
    return scale, offset


def primitive_mesh(name, kind, parameters):
    mesh = bpy.data.meshes.new(name)
    if kind == "plane":
        width, height = (value * PIXEL / 2 for value in parameters)
        mesh.from_pydata([(-width, 0, -height), (width, 0, -height),
                          (width, 0, height), (-width, 0, height)], [], [(0, 1, 2, 3)])
        return mesh
    if kind == "torus":
        major, minor, rings, sides = parameters
        rings, sides = max(3, int(rings)), max(3, int(sides))
        vertices, faces = [], []
        for ring in range(rings):
            angle = math.tau * ring / rings
            for side in range(sides):
                turn = math.tau * side / sides
                radius = (major + minor * math.cos(turn)) * PIXEL
                vertices.append((radius * math.cos(angle), radius * math.sin(angle), minor * math.sin(turn) * PIXEL))
                next_ring, next_side = (ring + 1) % rings, (side + 1) % sides
                faces.append((ring * sides + side, next_ring * sides + side,
                              next_ring * sides + next_side, ring * sides + next_side))
        mesh.from_pydata(vertices, [], faces)
        mesh.polygons.foreach_set("use_smooth", [True] * len(faces))
        return mesh
    geometry = bmesh.new()
    try:
        if kind == "cube":
            width, height, depth = parameters
            matrix = Matrix.Diagonal((width * PIXEL / 2, depth * PIXEL / 2, height * PIXEL / 2, 1))
            bmesh.ops.create_cube(geometry, size=2, matrix=matrix)
        elif kind == "sphere":
            radius, sides = parameters
            sides = max(3, int(sides))
            bmesh.ops.create_uvsphere(geometry, u_segments=sides, v_segments=max(3, sides // 2),
                                      radius=radius * PIXEL)
            for face in geometry.faces:
                face.smooth = True
        elif kind in ("cone", "cylinder"):
            if kind == "cone":
                top, bottom, height, sides, cap_top, cap_bottom = parameters
            else:
                top, height, sides, cap_top, cap_bottom = parameters
                bottom = top
            bmesh.ops.create_cone(geometry, cap_ends=True, cap_tris=False, segments=max(3, int(sides)),
                                  radius1=bottom * PIXEL, radius2=top * PIXEL, depth=height * PIXEL)
            caps = []
            for face in geometry.faces:
                low = min(vertex.co.z for vertex in face.verts)
                high = max(vertex.co.z for vertex in face.verts)
                if high - low > 1e-6:
                    face.smooth = True
                elif not (cap_top if high >= 0 else cap_bottom):
                    caps.append(face)
            if caps:
                bmesh.ops.delete(geometry, geom=caps, context="FACES_ONLY")
        else:
            raise ValueError(f"Этот тип 3D-слоя пока недоступен: {kind}")
        geometry.to_mesh(mesh)
        return mesh
    except Exception:
        bpy.data.meshes.remove(mesh)
        raise
    finally:
        geometry.free()


def pose_object(obj, row, packet, fps, scale, offset):
    width, height = packet["width"], packet["height"]
    center = Vector((width / 2, height / 2, 0))
    camera = obj.type == "CAMERA"
    animated = len(row["samples"]) > 1
    previous_rotation = None
    obj.rotation_mode = "QUATERNION"
    for sample in row["samples"]:
        origin = Vector(sample[1:4])
        ae_basis = Matrix((sample[4:7], sample[7:10], sample[10:13])).transposed()
        location = AXES @ (origin - center) * PIXEL
        if camera:
            basis = AXES @ ae_basis @ Matrix.Diagonal((1, -1, -1))
            rotation = basis.normalized().to_quaternion()
            obj.data.lens = max(1, sample[13] * obj.data.sensor_width / width)
        else:
            basis = AXES @ ae_basis @ AXES.transposed()
            location += basis @ offset
            _, rotation, obj.scale = (basis * scale).to_4x4().decompose()
        if previous_rotation is not None:
            rotation.make_compatible(previous_rotation)
        previous_rotation = rotation
        obj.location = location
        obj.rotation_quaternion = rotation
        if animated:
            frame = (sample[0] + packet["display_start"] - packet.get("ae_time_at_blender_zero", 0)) * fps
            obj.keyframe_insert(data_path="location", frame=frame)
            obj.keyframe_insert(data_path="rotation_quaternion", frame=frame)
            owner, path = (obj.data, "lens") if camera else (obj, "scale")
            owner.keyframe_insert(data_path=path, frame=frame)
    if animated:
        owners = (obj, obj.data) if camera else (obj,)
        for owner in owners:
            data = owner.animation_data
            curves = action_get_channelbag_for_slot(data.action, data.action_slot).fcurves
            for curve in curves:
                for key in curve.keyframe_points:
                    key.interpolation = "LINEAR"


def insert_layer(scene, packet, row):
    kind = row["kind"]
    name = row["name"]
    geometry = ()
    data = obj = None
    scale, offset = 1, Vector((0, 0, 0))
    try:
        if kind == "model":
            geometry = import_file(Path(row["path"]))
            scale, offset = model_alignment(geometry, row["rect"])
        elif kind == "camera":
            data = bpy.data.cameras.new(name)
            data.sensor_fit = "HORIZONTAL"
        elif kind != "empty":
            data = primitive_mesh(name, kind, row["parameters"])
        obj = bpy.data.objects.new(name, data)
        collection = destination(scene, packet["comp"], packet["name"])
        collection.objects.link(obj)
        for child in geometry:
            if child.parent not in geometry:
                matrix = child.matrix_world.copy()
                child.parent = obj
                child.matrix_world = matrix
            for owner in tuple(child.users_collection):
                owner.objects.unlink(child)
            collection.objects.link(child)
        fps = scene.render.fps / scene.render.fps_base
        pose_object(obj, row, packet, fps, scale, offset)
    except Exception:
        for child in geometry:
            bpy.data.objects.remove(child, do_unlink=True)
        if obj:
            bpy.data.objects.remove(obj, do_unlink=True)
        if data and not data.users:
            (bpy.data.cameras if kind == "camera" else bpy.data.meshes).remove(data)
        raise
    obj[COMP_KEY] = packet["comp"]
    obj[LAYER_KEY] = row["id"]
    if kind == "camera" and scene.camera is None:
        scene.camera = obj
    if len(row["samples"]) > 1:
        scene.frame_set(scene.frame_current, subframe=scene.frame_subframe)
    return obj


class Scene3D:
    def __init__(self):
        self.epoch = None
        self.packet = None
        self.handled = set()
        self.retry_at = {}
        self.next_poll = 0

    def update(self, scene, session):
        epoch = session.epoch if session else None
        if epoch != self.epoch:
            self.epoch = epoch
            self.packet = None
            self.handled.clear()
            self.retry_at.clear()
            self.next_poll = 0
        now = time.monotonic()
        if session is None or now < self.next_poll or bpy.context.mode != "OBJECT":
            return None
        self.next_poll = now + 0.25
        packet = optional_json(session.ae / "live" / session.epoch / "scene-3d.json")
        if not packet or packet.get("version") != VERSION or packet.get("epoch") != epoch:
            return None
        if packet.get("comp") != session.comp:
            return None
        if self.packet is None or packet["revision"] > self.packet["revision"]:
            self.packet = packet
        known = {obj.get(LAYER_KEY) for obj in scene.objects if obj.get(COMP_KEY) == session.comp}
        row = next((item for item in self.packet["layers"]
                    if item["id"] not in known and item["id"] not in self.handled
                    and now >= self.retry_at.get(item["id"], 0)), None)
        if row is None:
            return None
        window = bpy.context.window
        if window and any(op.bl_idname.startswith("TRANSFORM_OT_") for op in window.modal_operators):
            return None
        try:
            alignment = getattr(session, "alignment", DEFAULT_ALIGNMENT)
            fps = scene.render.fps / scene.render.fps_base
            zero = ae_seconds(session.clock, fps, alignment, 0) if alignment["enabled"] else 0
            corrected = {**self.packet, "ae_time_at_blender_zero": zero}
            obj = insert_layer(scene, corrected, row)
        except (OSError, ValueError, RuntimeError, TypeError, KeyError) as error:
            self.retry_at[row["id"]] = now + 5
            return f'3D из AE · {row["name"]}: {error}'
        self.retry_at.pop(row["id"], None)
        self.handled.add(row["id"])
        return f"3D из AE · {obj.name}"
