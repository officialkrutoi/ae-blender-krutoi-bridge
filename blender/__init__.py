# SPDX-License-Identifier: GPL-3.0-or-later
import ctypes
import json
import os
import threading
import time
import uuid
from hashlib import blake2b
from pathlib import Path

import bpy
from bpy.props import (
    BoolProperty, CollectionProperty, EnumProperty, FloatProperty, FloatVectorProperty, IntProperty,
    PointerProperty, StringProperty,
)
from .scene_3d import Scene3D
from .timeline_live import (
    LIVE_VERSION, LiveBridge, marker_label, marker_slots, optional_json, region_summary,
    saved_marker_links, scene_alignment, set_preview_range, upgrade_marker_names, validated_alignment,
)
from .transport import read_json, write_json
from .viewport import ASSET as VIEWPORT_ASSET, LiveViewport, available as viewport_available, save_camera_view

VERSION = 1
STALE_SECONDS = 12
PREVIEW_PROPERTIES = {
    "timeline": "live_timeline", "ae": "live_ae_reference",
    "blender": "live_blender_view", "scene3d": "live_ae_3d",
}
REFERENCE_KEY = "ae_blender_bridge_camera_reference"
CORE_FILENAME = "ae_blender_bridge_1_0_0.dll"
_bridge = None


def directory():
    override = os.environ.get("AE_BLENDER_BRIDGE_DIR")
    if override:
        return Path(override)
    return Path(os.environ["APPDATA"]) / "AE Blender Bridge"


def fresh_states(parent):
    for endpoint in sorted(parent.glob("*")):
        try:
            data = read_json(endpoint / "state.json")
            if (
                data["version"] == VERSION and data["id"] == endpoint.name
                and abs(time.time() - data["time"]) < STALE_SECONDS
            ):
                yield endpoint, data
        except (OSError, ValueError, KeyError, TypeError):
            continue


def redraw():
    manager = bpy.context.window_manager
    if manager:
        for window in manager.windows:
            for area in window.screen.areas:
                if area.type in {"VIEW_3D", "DOPESHEET_EDITOR", "GRAPH_EDITOR"}:
                    area.tag_redraw()


class RustCore:
    def __init__(self):
        library = Path(__file__).with_name(CORE_FILENAME)
        self.library = ctypes.CDLL(str(library))
        self.library.aebb_plan.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        self.library.aebb_plan.restype = ctypes.c_void_p
        self.library.aebb_project_live.argtypes = [ctypes.c_char_p]
        self.library.aebb_project_live.restype = ctypes.c_void_p
        self.library.aebb_free.argtypes = [ctypes.c_void_p]
        self.library.aebb_free.restype = None

    def call(self, operation, *values):
        pointer = operation(*(json.dumps(value, ensure_ascii=False).encode("utf-8") for value in values))
        if not pointer:
            raise RuntimeError("Rust не вернул план задания.")
        try:
            result = json.loads(ctypes.string_at(pointer))
        finally:
            self.library.aebb_free(pointer)
        if not result["ok"]:
            raise ValueError(result["error"])
        return result["plan"]

    def plan(self, request, host):
        return self.call(self.library.aebb_plan, request, host)

    def project_live(self, request):
        return self.call(self.library.aebb_project_live, request)


class AEB_ImportedMarker(bpy.types.PropertyGroup):
    native_name: StringProperty()
    native_index: IntProperty(default=-1, options={"HIDDEN"})
    native_count: IntProperty(options={"HIDDEN"})
    frame: IntProperty()
    seconds: FloatProperty()
    duration: FloatProperty()
    label: IntProperty(default=0, min=0, max=16)
    managed: BoolProperty(default=True)
    color: FloatVectorProperty(size=3, subtype="COLOR_GAMMA", min=0.0, max=1.0)


class AEB_SceneSettings(bpy.types.PropertyGroup):
    binding: StringProperty()
    alignment: StringProperty(options={"HIDDEN"})
    align_ae: IntProperty(name="Начальный кадр After Effects", default=0, min=-2147483647, max=2147483647)
    align_blender: IntProperty(name="Начальный кадр Blender", default=0, min=-1048574, max=1048574)
    live_timeline: BoolProperty(
        name="Таймлайн и маркеры", description="Синхронизировать рабочую область и маркеры композиции", default=True,
    )
    live_ae_reference: BoolProperty(name="Вид AE → Blender", default=True)
    live_blender_view: BoolProperty(name="Вид Blender → AE", default=False)
    live_ae_3d: BoolProperty(name="3D и камеры AE → Blender",
                            description="Автоматически добавлять редактируемые копии 3D-слоёв и камер AE",
                            default=True)
    render_mode: EnumProperty(
        name="Что рендерить",
        items=(
            ("current", "Текущий кадр", ""),
            ("work_area", "Рабочая область AE", ""),
            ("composition", "Вся композиция AE", ""),
            ("frames", "Диапазон кадров Blender", ""),
        ),
        default="current",
    )
    render_first: IntProperty(name="С кадра", default=10, min=-1048574, max=1048574)
    render_last: IntProperty(name="По кадр", default=100, min=-1048574, max=1048574)
    scale: EnumProperty(
        name="Разрешение",
        items=[(str(value), f"{value}%", "") for value in (25, 50, 75, 100)],
        default="50",
    )
    markers: CollectionProperty(type=AEB_ImportedMarker)
    marker_index: IntProperty()
    plain_marker_names: BoolProperty(options={"HIDDEN"})


def synchronize(scene, plan):
    settings = scene.ae_bridge
    upgrade_marker_names(scene)
    previous = []
    reused = {}
    floor = plan.get("blender_start")
    incoming = {(entry["name"], round(entry["time"], 5)) for entry in plan["markers"]}
    for entry, marker in saved_marker_links(scene):
        if entry.managed:
            if floor is None or marker.frame >= floor or (entry.name, round(entry.seconds, 5)) in incoming:
                previous.append(marker)
        else:
            reused.setdefault((marker.name, marker.frame), []).append(marker)
    created = []
    paired = []
    for index, marker in enumerate(plan["markers"], 1):
        matches = reused.get((marker["name"], marker["frame"]))
        if matches:
            paired.append((marker, matches.pop(), False))
            continue
        try:
            item = scene.timeline_markers.new(
                marker_label(marker["name"], f"Маркер {index}"), frame=marker["frame"],
            )
        except Exception:
            for candidate in created:
                scene.timeline_markers.remove(candidate)
            raise
        created.append(item)
        paired.append((marker, item, True))
    for marker in previous:
        scene.timeline_markers.remove(marker)
    set_preview_range(scene, plan["first"], plan["last"])
    slots = marker_slots(scene)
    settings.markers.clear()
    for source, native, managed in paired:
        entry = settings.markers.add()
        entry.name = source["name"] or native.name
        entry.native_name = native.name
        entry.native_index, entry.native_count = slots[native.as_pointer()]
        entry.frame = source["frame"]
        entry.seconds = source["time"]
        entry.duration = source["duration"]
        entry.label = source["label"]
        entry.managed = managed
        entry.color = tuple(value / 255 for value in source["rgb"])
    settings.marker_index = 0
    settings.plain_marker_names = True
    settings.binding = json.dumps(plan["binding"], ensure_ascii=False)
    scene.frame_set(plan["frame"])
    redraw()
    summary = f'Кадры {plan["first"]}–{plan["last"]} · меток {len(paired)}'
    if plan["collisions"]:
        summary += f' · совпало {plan["collisions"]}'
    return {"message": summary, "count": len(paired), "first": plan["first"], "last": plan["last"]}


def attach_reference(scene, camera, file, enter_camera):
    backgrounds = camera.data.background_images
    item = next((b for b in backgrounds if b.image and b.image.get(REFERENCE_KEY)), None)
    previous = item.image if item else None
    if previous and previous.filepath == str(file) and not previous.packed_file:
        image = previous
        image.reload()
    else:
        image = bpy.data.images.load(str(file), check_existing=False)
        image.name = "Krutoi Bridge · Reference"
        image[REFERENCE_KEY] = True
    if item is None:
        item = backgrounds.new()
        item.alpha = 0.55
        item.frame_method = "FIT"
    if item.display_depth != "BACK":
        item.display_depth = "BACK"
    item.source = "IMAGE"
    item.image = image
    item.show_background_image = True
    camera.data.show_background_images = True
    if previous and previous != image and previous.users == 0:
        bpy.data.images.remove(previous)
    manager = bpy.context.window_manager
    if enter_camera and manager:
        for window in manager.windows:
            if window.scene == scene:
                for area in window.screen.areas:
                    if area.type == "VIEW_3D" and area.spaces.active.region_3d:
                        area.spaces.active.region_3d.view_perspective = "CAMERA"


def reference_image(scene, job, plan):
    file = job / "ae-frame.png"
    if not file.is_file():
        raise ValueError("After Effects ещё не подготовил PNG.")
    previous_frame, previous_subframe = scene.frame_current, scene.frame_subframe
    scene.frame_set(plan["frame"])
    try:
        camera = scene.camera
        if not camera or camera.type != "CAMERA":
            raise ValueError("Назначь активную камеру сцены Blender.")
        attach_reference(scene, camera, file, enter_camera=True)
    except Exception:
        scene.frame_set(previous_frame, subframe=previous_subframe)
        raise
    redraw()
    return {"message": f"Референс на кадре {plan['frame']}", "frame": plan["frame"]}


class LivePreview:
    def __init__(self):
        self.epoch = None
        self.cached_revision = 0
        self.shown_revision = 0
        self.camera = None
        self.camera_data = None
        self.digest = None
        self.shown_digest = None

    @staticmethod
    def hide_camera(camera_data):
        if camera_data is None:
            return False
        try:
            changed = False
            for item in camera_data.background_images:
                image = item.image
                if (item.show_background_image and image and image.get(REFERENCE_KEY)
                        and Path(image.filepath).name == "ae-live-frame.png"):
                    item.show_background_image = False
                    changed = True
            return changed
        except ReferenceError:
            return False

    def hide(self, scene):
        changed = self.hide_camera(self.camera_data)
        if scene.camera:
            changed = self.hide_camera(scene.camera.data) or changed
        self.camera_data = None
        self.camera = None
        self.shown_revision = 0
        if changed:
            redraw()

    def update(self, scene, session):
        if self.epoch != session.epoch:
            self.epoch = session.epoch
            self.cached_revision = 0
            self.digest = None
            self.shown_digest = None
            self.shown_revision = 0
            self.camera = None
        folder = session.ae / "live" / session.epoch
        preview = optional_json(folder / "preview.json")
        if not preview or preview.get("epoch") != session.epoch:
            return None
        revision = preview.get("revision")
        if type(revision) is not int or revision <= 0 or revision < self.shown_revision:
            return None
        camera = scene.camera
        if not camera or camera.type != "CAMERA":
            return "Для живого референса назначь активную камеру Blender."
        camera_id = camera.data.as_pointer()
        if revision == self.shown_revision and camera_id == self.camera:
            return None
        asset = folder / "ae-live-frame.png"
        if revision > self.cached_revision:
            try:
                staged = folder / f"frame-{revision}.png"
                digest = blake2b(staged.read_bytes(), digest_size=16).digest()
                if digest != self.digest or not asset.is_file():
                    staged.replace(asset)
                else:
                    staged.unlink()
            except (FileNotFoundError, PermissionError):
                return None
            self.cached_revision = revision
            self.digest = digest
        if self.camera_data != camera.data:
            self.hide_camera(self.camera_data)
        if self.digest != self.shown_digest or camera_id != self.camera or not self.shown_revision:
            attach_reference(scene, camera, asset, enter_camera=self.shown_revision == 0)
            self.shown_digest = self.digest
            redraw()
        self.shown_revision = revision
        self.camera = camera_id
        self.camera_data = camera.data
        frame = preview.get("ae_frame")
        if frame is None:
            first = session.clock.get("display_frame", round(
                session.clock["display_start"] / session.clock["frame_duration"]))
            frame = first + round(preview["ae_time"] / session.clock["frame_duration"])
        return f"Референс AE · кадр {frame}"


class WorkbenchRender:
    def __init__(self, source, job, plan):
        self.source = source
        self.job = job
        self.plan = plan
        self.video = plan["action"] == "draft"
        self.sequence = self.video and plan["first"] < 0
        self.next_frame = plan.get("first")
        self.signal = None
        self.error = ""
        self.last_progress = 0.0
        self.scene = source.copy()
        try:
            self.configure()
        except Exception:
            self.dispose()
            raise

    def configure(self):
        scene = self.scene
        plan = self.plan
        size = plan["size"]
        frame = plan["first"] if self.video else plan["frame"]
        scene.frame_set(frame)
        if not scene.camera:
            raise ValueError("Назначь активную камеру для черновика Blender.")
        render = scene.render
        render.engine = "BLENDER_WORKBENCH"
        render.use_compositing = False
        render.use_sequencer = False
        render.use_multiview = False
        render.use_border = False
        render.use_crop_to_border = False
        render.use_stamp = False
        render.film_transparent = False
        render.resolution_percentage = 100
        render.resolution_x = size["width"]
        render.resolution_y = size["height"]
        render.pixel_aspect_x = max(1.0, size["pixel_aspect"])
        render.pixel_aspect_y = max(1.0, 1.0 / size["pixel_aspect"])
        render.use_file_extension = True
        scene.display.shading.type = "SOLID"
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "SINGLE"
        scene.display.shading.single_color = (0.65, 0.65, 0.65)
        scene.display.render_aa = "8"
        if self.video and not self.sequence:
            scene.frame_end = plan["last"]
            scene.frame_start = plan["first"]
            scene.frame_end = plan["last"]
            scene.frame_step = 1
            render.image_settings.media_type = "VIDEO"
            render.image_settings.file_format = "FFMPEG"
            render.ffmpeg.format = "MPEG4"
            render.ffmpeg.codec = "H264"
            render.ffmpeg.audio_codec = "NONE"
            render.ffmpeg.use_autosplit = False
            render.ffmpeg.constant_rate_factor = "MEDIUM"
            render.filepath = str(self.job / "draft-")
        else:
            render.image_settings.media_type = "IMAGE"
            render.image_settings.file_format = "PNG"
            render.image_settings.color_mode = "RGB"
            render.image_settings.color_depth = "8"
            render.filepath = str(self.job / "blender-frame.png")

    def launch(self):
        if self.sequence:
            self.step_sequence()
            return
        mode = "EXEC_DEFAULT" if bpy.app.background else "INVOKE_DEFAULT"
        outcome = bpy.ops.render.render(
            mode, scene=self.scene.name, animation=self.video, write_still=not self.video,
        )
        if "FINISHED" in outcome:
            self.signal = "success"
        if "CANCELLED" in outcome:
            self.signal = "cancelled"
        if outcome.isdisjoint({"RUNNING_MODAL", "FINISHED", "CANCELLED"}):
            raise RuntimeError("Blender не запустил Workbench.")

    def step_sequence(self):
        frame = self.next_frame
        index = frame - self.plan["first"] + 1
        self.scene.frame_set(frame)
        file = self.job / f"blender-draft_{index:06d}.png"
        self.scene.render.filepath = str(file)
        total = self.plan["last"] - self.plan["first"] + 1
        write_json(self.job / "progress.json", {"message": f"Workbench · {index}/{total} кадров"})
        outcome = bpy.ops.render.render("EXEC_DEFAULT", scene=self.scene.name, write_still=True)
        if "FINISHED" not in outcome or not file.is_file():
            raise RuntimeError(f"Workbench не записал кадр {frame}.")
        self.next_frame += 1
        if frame == self.plan["last"]:
            self.signal = "success"

    def result(self):
        if self.signal != "success":
            raise RuntimeError(self.error or "Рендер Blender отменён.")
        if self.video:
            asset = "blender-draft_000001.png" if self.sequence else "blender-draft.mp4"
            if not self.sequence:
                files = list(self.job.glob("draft-*.mp4"))
                if len(files) != 1 or files[0].stat().st_size == 0:
                    raise RuntimeError("Workbench не записал MP4.")
                files[0].replace(self.job / asset)
            return {
                "asset": asset, "sequence": self.sequence, "ae_time": self.plan["ae_time"],
                "clip_start": self.plan["clip_start"], "clip_end": self.plan["clip_end"],
                "fps": self.plan["fps"], "message": "Рендер диапазона готов",
            }
        asset = self.job / "blender-frame.png"
        if not asset.is_file() or asset.stat().st_size == 0:
            raise RuntimeError("Workbench не записал PNG.")
        return {"asset": asset.name, "ae_time": self.plan["ae_time"], "message": "Кадр готов"}

    def dispose(self):
        bpy.data.scenes.remove(self.scene)


class LocalBridge:
    def __init__(self):
        self.id = uuid.uuid4().hex
        self.path = directory()
        self.endpoint = self.path / "blender" / self.id
        self.endpoint.mkdir(parents=True, exist_ok=True)
        self.core = RustCore()
        self.live = LiveBridge(self.endpoint, self.core)
        self.live_preview = LivePreview()
        self.live_view = LiveViewport(self.endpoint)
        self.scene_3d = Scene3D()
        self.render = None
        self.ae = []
        self.pending = None
        self.message = ""
        self.heartbeat = 0.0
        self.job_poll = 0.0
        self.preview_poll = 0.0
        self.preview_ack = {}
        self.alignment_ack = None
        self.advertised_previews = None
        self.seen = set()

    def scene(self):
        return self.render.source if self.render else bpy.context.scene

    def advertise(self, scene):
        alignment = scene_alignment(scene)
        previews = self.previews(scene)
        write_json(self.endpoint / "state.json", {
            "version": VERSION, "id": self.id, "time": time.time(),
            "scene": str(scene.as_pointer()), "name": scene.name, "live": LIVE_VERSION, "live_ref": 1,
            "viewport": int(viewport_available()),
            "previews": previews, "render_range": 1, "scene_3d": 1,
            "fps": scene.render.fps / scene.render.fps_base,
            "alignment": alignment, "alignment_version": 2, "alignment_ack": self.alignment_ack,
        })
        self.advertised_previews = previews

    def previews(self, scene):
        return {
            **{name: getattr(scene.ae_bridge, prop) for name, prop in PREVIEW_PROPERTIES.items()},
            "ack": dict(self.preview_ack),
        }

    def receive_preview_options(self, scene, now):
        if now < self.preview_poll:
            return
        self.preview_poll = now + 0.125
        if len(self.ae) != 1:
            return
        endpoint, info = self.ae[0]
        for name, prop in PREVIEW_PROPERTIES.items():
            command = optional_json(endpoint / f"preview-{name}.json")
            if (not command or command.get("token") == self.preview_ack.get(name)
                    or command.get("host") != self.id or command.get("scene") != str(scene.as_pointer())
                    or command.get("comp") != info.get("comp") or type(command.get("value")) is not bool
                    or abs(time.time() - command.get("time", 0)) > 12):
                continue
            setattr(scene.ae_bridge, prop, command["value"])
            self.preview_ack[name] = command["token"]
        command = optional_json(endpoint / "alignment-set.json")
        if (not command or command.get("version") != 2 or not command.get("token")
                or command["token"] == (self.alignment_ack or {}).get("token")
                or command.get("host") != self.id or command.get("scene") != str(scene.as_pointer())
                or command.get("comp") != info.get("comp") or abs(time.time() - command.get("time", 0)) > 12):
            return
        self.alignment_ack = {"token": command["token"]}
        try:
            self.apply_alignment(scene, command["value"])
        except (ValueError, KeyError) as error:
            self.alignment_ack["error"] = str(error)
            self.advertise(scene)

    def apply_alignment(self, scene, value):
        ae_frame, blender_frame = validated_alignment(value)
        scene_alignment(scene)
        settings = scene.ae_bridge
        settings.align_ae = ae_frame
        settings.align_blender = blender_frame
        self.advertise(scene)
        redraw()

    def start(self, scene, action):
        if action == "sync" and self.live.session:
            raise ValueError("Real-time Sync уже включён.")
        if len(self.ae) != 1:
            raise ValueError("Открой одну панель AE Blender Krutoi Bridge в After Effects.")
        if action == "viewport" and self.ae[0][1].get("viewport") != 1:
            raise ValueError("Обнови панель AE Blender Krutoi Bridge в After Effects.")
        if action == "render" and self.ae[0][1].get("render_range") != 1:
            raise ValueError("Обнови панель AE Blender Krutoi Bridge в After Effects.")
        if self.pending:
            raise ValueError("Предыдущее задание ещё выполняется.")
        if self.scene() != scene:
            raise ValueError("Сделай эту сцену активной в основном окне Blender.")
        self.advertise(scene)
        ae = self.ae[0][0]
        job = ae / "jobs" / uuid.uuid4().hex
        job.mkdir(parents=True)
        command = {
            "version": VERSION, "id": job.name, "ae": ae.name, "blender": self.id,
            "scene": str(scene.as_pointer()), "action": action,
            "scale": int(scene.ae_bridge.scale), "time": time.time(),
        }
        if action == "render":
            settings = scene.ae_bridge
            command["render"] = {"mode": settings.render_mode}
            if settings.render_mode == "frames":
                command["render"].update(first=settings.render_first, last=settings.render_last)
        write_json(job / "launch.json", command)
        self.pending = (job, time.monotonic())
        self.message = "Команда отправлена в After Effects"

    def mark_result(self, job, value):
        write_json(job / "result.json", value)
        self.message = value.get("message", value.get("error", ""))
        redraw()

    def poll_pending(self):
        if not self.pending:
            return
        job, started = self.pending
        if (job / "done.json").is_file():
            done = read_json(job / "done.json")
            self.message = done.get("message", done.get("error", "Готово"))
            self.pending = None
            redraw()
        elif time.monotonic() - started > 35 and not (job / "accepted.json").exists():
            self.message = "After Effects или Blender не принял команду."
            self.pending = None
            redraw()
        elif (job / "progress.json").exists():
            message = read_json(job / "progress.json").get("message", self.message)
            if self.message != message:
                self.message = message
                redraw()

    def claim(self, scene):
        for endpoint, _info in self.ae:
            for job in sorted((endpoint / "jobs").glob("*"), key=lambda path: path.name):
                if job in self.seen:
                    continue
                if (job / "accepted.json").exists() or (job / "done.json").exists():
                    self.seen.add(job)
                    continue
                if not (job / "request.json").exists():
                    continue
                request = read_json(job / "request.json")
                if request["blender"] != self.id or request["ae"] != endpoint.name:
                    self.seen.add(job)
                    continue
                if abs(time.time() - request["prepared"]) > 35:
                    self.seen.add(job)
                    continue
                self.handle(scene, job, request)
                return

    def plan_job(self, scene, request, frame):
        alignment = scene_alignment(scene)
        if "alignment_frames" in request:
            ae_frame, blender_frame = validated_alignment(request["alignment_frames"])
            alignment = {"enabled": True, "ae_frame": ae_frame, "blender_frame": blender_frame}
        if alignment["enabled"] and request.get("alignment") not in (1, 2):
            raise ValueError("Обнови панель After Effects для привязки стартовых кадров.")
        return self.core.plan(request, {
            "scene": str(scene.as_pointer()), "fps": scene.render.fps,
            "fps_base": scene.render.fps_base, "frame": frame,
            "binding": json.loads(scene.ae_bridge.binding or "null"),
            "alignment": alignment,
        })

    def handle(self, scene, job, request):
        write_json(job / "accepted.json", {"time": time.time()})
        self.seen.add(job)
        try:
            if request["action"] == "sync" and self.live.session:
                raise ValueError("Real-time Sync уже включён.")
            plan = self.plan_job(scene, request, scene.frame_current)
            if request["action"] == "viewport":
                save_camera_view(scene, job / VIEWPORT_ASSET)
                self.mark_result(job, {"ok": True, "asset": VIEWPORT_ASSET, "ae_time": plan["ae_time"],
                                       "message": "Снимок вида камеры готов"})
            elif plan["action"] == "sync":
                self.mark_result(job, {"ok": True, **synchronize(scene, plan)})
            elif plan["action"] == "reference":
                result = reference_image(scene, job, plan)
                if self.live.session:
                    self.live.session.local_cursor = scene.frame_current
                    self.live_preview.shown_revision = 0
                self.mark_result(job, {"ok": True, **result})
            else:
                self.render = WorkbenchRender(scene, job, plan)
                write_json(job / "progress.json", {"message": "Workbench рендерит…"})
                self.message = "Workbench рендерит…"
                try:
                    self.render.launch()
                except Exception:
                    self.render.dispose()
                    self.render = None
                    raise
        except Exception as error:
            self.mark_result(job, {"ok": False, "error": str(error)})

    def finish_render(self):
        render = self.render
        if render.sequence and not render.signal and not bpy.app.is_job_running("RENDER"):
            try:
                render.step_sequence()
            except Exception as error:
                render.signal = "error"
                render.error = str(error)
        if not render.signal or bpy.app.is_job_running("RENDER"):
            return
        try:
            response = {"ok": True, **render.result()}
        except Exception as error:
            response = {"ok": False, "error": str(error)}
        if self.render is render:
            self.render = None
        render.dispose()
        self.mark_result(render.job, response)

    def tick(self):
        scene = self.scene()
        if scene is None:
            return
        now = time.monotonic()
        if now - self.heartbeat > 0.9:
            self.advertise(scene)
            previous_ids = [item[0] for item in self.ae]
            observed = list(fresh_states(self.path / "ae"))
            paired = self.live.session.ae if self.live.session else None
            present = {item[0] for item in observed}
            for entry in self.ae:
                # ExtendScript briefly removes the heartbeat before renaming its replacement.
                if (entry[0] not in present and (not observed or entry[0] == paired)
                        and abs(time.time() - entry[1]["time"]) < 3):
                    observed.append(entry)
            self.ae = observed
            if previous_ids != [item[0] for item in self.ae]:
                redraw()
            self.heartbeat = now
        can_edit = not self.render and not bpy.app.is_job_running("RENDER")
        self.receive_preview_options(scene, now)
        previews = self.previews(scene)
        if previews != self.advertised_previews:
            self.advertise(scene)
            redraw()
        if can_edit and upgrade_marker_names(scene):
            redraw()
        if self.live.poll(scene, self.ae, can_edit, previews):
            redraw()
        session = self.live.session
        if can_edit and session and session.ready and previews["ae"]:
            message = self.live_preview.update(scene, session)
            if message and message != self.message:
                self.message = message
                redraw()
        elif can_edit and (not session or not previews["ae"]):
            self.live_preview.hide(scene)
        if can_edit:
            message = self.scene_3d.update(scene, session if session and session.ready and previews["scene3d"] else None)
            if message and message != self.message:
                self.message = message
                redraw()
        epoch = None
        if (can_edit and session and session.ready and session.viewport_peer
                and previews["blender"] and viewport_available()):
            epoch = session.epoch
        message = self.live_view.sync(scene, epoch)
        if message and message != self.message:
            self.message = message
            redraw()
        self.poll_pending()
        if self.render:
            self.finish_render()
        elif can_edit and now >= self.job_poll:
            self.claim(scene)
            self.job_poll = now + 0.25


def timer():
    if _bridge is None:
        return None
    try:
        _bridge.tick()
    except Exception as error:
        if _bridge.message != str(error):
            _bridge.message = str(error)
            redraw()
    return 0.016 if _bridge.live.session else 0.25


def flush_cursor():
    if not _bridge or _bridge.render or bpy.app.is_job_running("RENDER"):
        return None
    session = _bridge.live.session
    scene = _bridge.scene()
    if not session or not session.ready or not scene or str(scene.as_pointer()) != session.scene_key:
        return None
    if scene.frame_current == session.local_cursor:
        return None
    delay = session.last_write + 0.008 - time.monotonic()
    if delay > 0:
        return delay
    try:
        session.publish_local_cursor(scene)
    except (OSError, ValueError):
        pass  # The regular timer retries and handles exchange errors.
    return None


@bpy.app.handlers.persistent
def frame_change_post(scene):
    # Render evaluation can call this on a worker thread.
    if threading.current_thread() is not threading.main_thread() or not _bridge or _bridge.render:
        return
    session = _bridge.live.session
    if (session and session.ready and str(scene.as_pointer()) == session.scene_key
            and scene.frame_current != session.local_cursor
            and not bpy.app.timers.is_registered(flush_cursor)):
        bpy.app.timers.register(flush_cursor, first_interval=0.0)


@bpy.app.handlers.persistent
def render_complete(scene):
    if _bridge and _bridge.render and not _bridge.render.sequence and scene == _bridge.render.scene:
        _bridge.render.signal = "success"


@bpy.app.handlers.persistent
def render_cancel(scene):
    if _bridge and _bridge.render and scene == _bridge.render.scene:
        _bridge.render.signal = "cancelled"


@bpy.app.handlers.persistent
def render_write(scene):
    if not _bridge or not _bridge.render or scene != _bridge.render.scene:
        return
    render = _bridge.render
    if render.video and not render.sequence and time.monotonic() - render.last_progress > 0.5:
        render.last_progress = time.monotonic()
        count = scene.frame_current - render.plan["first"] + 1
        total = render.plan["last"] - render.plan["first"] + 1
        try:
            write_json(render.job / "progress.json", {"message": f"Workbench · {count}/{total} кадров"})
        except OSError:
            pass


class AEB_OT_Send(bpy.types.Operator):
    bl_idname = "aebb.send"
    bl_label = "Команда Krutoi Bridge"
    action: StringProperty()

    def execute(self, context):
        try:
            _bridge.start(context.scene, self.action)
        except (OSError, ValueError) as error:
            self.report({"ERROR"}, str(error))
            return {"CANCELLED"}
        redraw()
        return {"FINISHED"}


class AEB_OT_Jump(bpy.types.Operator):
    bl_idname = "aebb.jump"
    bl_label = "Перейти к маркеру"
    frame: IntProperty()

    def execute(self, context):
        context.scene.frame_set(self.frame)
        return {"FINISHED"}


class AEB_OT_Unlink(bpy.types.Operator):
    bl_idname = "aebb.unlink"
    bl_label = "Сбросить привязку"
    bl_description = "Разрешить синхронизацию с другой композицией"

    def execute(self, context):
        if _bridge.live.session:
            _bridge.live.disable()
        context.scene.ae_bridge.binding = ""
        return {"FINISHED"}


class AEB_OT_Live(bpy.types.Operator):
    bl_idname = "aebb.live"
    bl_label = "Real-time Sync"

    def execute(self, context):
        try:
            if _bridge.live.session:
                _bridge.live.disable()
            else:
                if len(_bridge.ae) != 1 or _bridge.ae[0][1].get("live") != LIVE_VERSION:
                    raise ValueError("Открой обновлённую панель в After Effects.")
                if _bridge.scene() != context.scene or _bridge.render or bpy.app.is_job_running("RENDER"):
                    raise ValueError("Включи Real-time Sync в активной сцене после рендера.")
                endpoint, info = _bridge.ae[0]
                _bridge.live.set(context.scene, endpoint, info, True)
        except (OSError, ValueError) as error:
            self.report({"ERROR"}, str(error))
            return {"CANCELLED"}
        redraw()
        return {"FINISHED"}


class AEB_UL_markers(bpy.types.UIList):
    def draw_item(self, _context, layout, _data, item, _icon, _active_data, _active_prop, _index):
        row = layout.row(align=True)
        swatch = row.row(align=True)
        swatch.enabled = False
        swatch.scale_x = 0.4
        swatch.prop(item, "color", text="")
        row.label(text=item.name)
        jump = row.operator("aebb.jump", text=str(item.frame), emboss=False)
        jump.frame = item.frame


class AEB_PT_Bridge(bpy.types.Panel):
    bl_label = "AE Blender Krutoi Bridge"
    bl_idname = "AEB_PT_bridge"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Krutoi Bridge"

    def draw(self, context):
        layout = self.layout
        state = context.scene.ae_bridge
        count = len(_bridge.ae) if _bridge else 0
        if count == 1:
            endpoint = _bridge.ae[0][1]
            layout.label(text=endpoint.get("name") or "Выбери композицию в AE", icon="LINKED")
        else:
            text = "Открой панель в After Effects" if count == 0 else "Оставь одну панель After Effects"
            layout.label(text=text, icon="UNLINKED")
        area = "Preview Range" if context.scene.use_preview_range else "Диапазон сцены"
        layout.label(text=area, icon="PREVIEW_RANGE")
        layout.label(text=region_summary(context.scene))
        if state.binding:
            binding = json.loads(state.binding)
            row = layout.row(align=True)
            row.label(text=binding["name"])
            row.operator("aebb.unlink", text="", icon="UNLINKED")
        if _bridge and _bridge.message:
            layout.label(text=_bridge.message)


class AEB_PT_Realtime(bpy.types.Panel):
    bl_label = "Реалтайм"
    bl_idname = "AEB_PT_realtime"
    bl_parent_id = "AEB_PT_bridge"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Krutoi Bridge"

    def draw(self, context):
        layout = self.layout
        state = context.scene.ae_bridge
        count = len(_bridge.ae) if _bridge else 0
        live = _bridge.live.session if _bridge else None
        live_row = layout.row()
        live_row.enabled = bool(live or count == 1 and _bridge.ae[0][1].get("live") == LIVE_VERSION)
        live_row.operator("aebb.live", text="Stop Real-time Sync" if live else "Real-time Sync",
                          depress=bool(live), icon="LINKED" if live else "UNLINKED")
        if live and not live.ready:
            layout.label(text="Подключаю Real-time Sync…")
        elif _bridge and _bridge.live.message:
            layout.label(text=_bridge.live.message)
        layout.prop(state, "live_timeline")
        layout.prop(state, "live_ae_reference")
        layout.prop(state, "live_blender_view")
        layout.prop(state, "live_ae_3d")


class AEB_PT_Manual(bpy.types.Panel):
    bl_label = "Рендер"
    bl_idname = "AEB_PT_manual"
    bl_parent_id = "AEB_PT_bridge"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Krutoi Bridge"

    def draw(self, context):
        layout = self.layout
        state = context.scene.ae_bridge
        count = len(_bridge.ae) if _bridge else 0
        live = _bridge.live.session if _bridge else None
        actions = layout.column(align=True)
        actions.enabled = count == 1 and not (_bridge.pending or _bridge.render)
        row = actions.row(align=True)
        row.enabled = not live
        row.operator("aebb.send", text="Синхронизировать таймлайн", icon="TIME").action = "sync"
        render = layout.column(align=True)
        render.prop(state, "render_mode")
        if state.render_mode == "frames":
            render.prop(state, "render_first")
            render.prop(state, "render_last")
        render.prop(state, "scale")
        row = render.row()
        row.enabled = actions.enabled and _bridge.ae[0][1].get("render_range") == 1
        button = row.operator("aebb.send", text="Рендер Blender → AE", icon="RENDER_ANIMATION")
        button.action = "render"


class AEB_PT_Alignment(bpy.types.Panel):
    bl_label = "Стартовый кадр"
    bl_idname = "AEB_PT_alignment"
    bl_parent_id = "AEB_PT_bridge"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Krutoi Bridge"
    bl_options = {"DEFAULT_CLOSED"}

    def draw(self, context):
        settings = context.scene.ae_bridge
        layout = self.layout
        layout.prop(settings, "align_ae")
        layout.prop(settings, "align_blender")


class AEB_PT_Markers(bpy.types.Panel):
    bl_label = "Маркеры"
    bl_idname = "AEB_PT_markers"
    bl_parent_id = "AEB_PT_bridge"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Krutoi Bridge"
    bl_options = {"DEFAULT_CLOSED"}

    @classmethod
    def poll(cls, context):
        return bool(context.scene and context.scene.ae_bridge.markers)

    def draw(self, context):
        state = context.scene.ae_bridge
        layout = self.layout
        layout.template_list("AEB_UL_markers", "", state, "markers", state, "marker_index", rows=5)
        if 0 <= state.marker_index < len(state.markers):
            marker = state.markers[state.marker_index]
            text = f"Время в AE {marker.seconds:.3f} с"
            if marker.duration:
                text += f" · длит. {marker.duration:.3f} с"
            layout.label(text=text)


CLASSES = (
    AEB_ImportedMarker, AEB_SceneSettings, AEB_OT_Send, AEB_OT_Jump, AEB_OT_Unlink,
    AEB_OT_Live, AEB_UL_markers,
    AEB_PT_Bridge, AEB_PT_Realtime, AEB_PT_Manual, AEB_PT_Alignment, AEB_PT_Markers,
)


def register():
    global _bridge
    instance = LocalBridge()
    for cls in CLASSES:
        bpy.utils.register_class(cls)
    bpy.types.Scene.ae_bridge = PointerProperty(type=AEB_SceneSettings)
    _bridge = instance
    bpy.app.handlers.frame_change_post.append(frame_change_post)
    bpy.app.handlers.render_complete.append(render_complete)
    bpy.app.handlers.render_cancel.append(render_cancel)
    bpy.app.handlers.render_write.append(render_write)
    bpy.app.timers.register(timer, first_interval=0.1, persistent=True)


def unregister():
    global _bridge
    if bpy.app.timers.is_registered(timer):
        bpy.app.timers.unregister(timer)
    if bpy.app.timers.is_registered(flush_cursor):
        bpy.app.timers.unregister(flush_cursor)
    bpy.app.handlers.frame_change_post.remove(frame_change_post)
    bpy.app.handlers.render_complete.remove(render_complete)
    bpy.app.handlers.render_cancel.remove(render_cancel)
    bpy.app.handlers.render_write.remove(render_write)
    if _bridge:
        _bridge.live_view.close()
        scene = _bridge.scene()
        if scene:
            _bridge.live_preview.hide(scene)
        if _bridge.live.session:
            _bridge.live.disable()
        (_bridge.endpoint / "state.json").unlink(missing_ok=True)
    _bridge = None
    del bpy.types.Scene.ae_bridge
    for cls in reversed(CLASSES):
        bpy.utils.unregister_class(cls)
