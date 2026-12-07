# SPDX-License-Identifier: GPL-3.0-or-later
import time
from hashlib import blake2b

import bpy
import gpu
import imbuf
from .transport import write_json


ASSET = "blender-viewport.png"
LIVE_INTERVAL = 0.05
LIVE_EDGE = 960
STILL_EDGE = 1920
SHADING_PROPERTIES = tuple(
    (prop.identifier, getattr(prop, "is_array", False))
    for prop in bpy.types.View3DShading.bl_rna.properties
    if not prop.is_readonly and prop.type in {"BOOLEAN", "ENUM", "FLOAT", "INT", "STRING"}
)


def available():
    return not bpy.app.background and hasattr(gpu.types, "GPUOffScreen")


def find_view(scene):
    views = []
    for window in bpy.context.window_manager.windows:
        if window.scene != scene:
            continue
        for area in window.screen.areas:
            if area.type != "VIEW_3D":
                continue
            space = area.spaces.active
            if space.region_3d is None:
                continue
            for region in area.regions:
                if region.type == "WINDOW" and region.width > 0 and region.height > 0:
                    views.append((window, area, region))
    if not views:
        raise ValueError("Открой 3D View для превью камеры Blender.")
    return max(views, key=lambda view: (
        view[1].spaces.active.region_3d.view_perspective == "CAMERA",
        view[2].width * view[2].height,
    ))


def image_size(render, longest_edge):
    width = render.resolution_x * render.pixel_aspect_x
    height = render.resolution_y * render.pixel_aspect_y
    scale = min(render.resolution_percentage / 100, longest_edge / max(width, height))
    return max(4, round(width * scale)), max(4, round(height * scale))


def view_settings(space):
    shading = space.shading
    display = []
    for name, array in SHADING_PROPERTIES:
        value = getattr(shading, name)
        display.append(tuple(value) if array else value)
    return (space.clip_start, space.clip_end, *display)


def save_png(pixels, path):
    height, width, _ = pixels.shape
    image = imbuf.new((width, height))
    image.file_type = "PNG"
    with image.with_buffer(write=True) as target:
        target.cast("B")[:] = pixels.cast("B")
    imbuf.write(image, filepath=str(path))
    if not path.is_file() or path.stat().st_size == 0:
        raise RuntimeError("Blender не записал снимок вида камеры.")


class CameraViewport:
    def __init__(self, longest_edge):
        self.longest_edge = longest_edge
        self.buffer = None
        self.capture_key = None
        self.screen = None
        self.space = None
        self.region = None

    def prepare(self, window, area, region, camera, width, height):
        screen = window.screen
        source = area.spaces.active
        key = (window.as_pointer(), screen.as_pointer(), area.as_pointer(), region.as_pointer(),
               camera.as_pointer(), width, height, view_settings(source))
        if key == self.capture_key:
            return
        self.close()
        # draw_view3d changes View3D and region runtime state, including state used for picking.
        # Keep that work in an unassigned Screen whose region has no UI event handlers.
        area_index = list(screen.areas).index(area)
        region_index = list(area.regions).index(region)
        self.screen = screen.copy()
        capture_area = self.screen.areas[area_index]
        self.space = capture_area.spaces.active
        self.region = capture_area.regions[region_index]
        # Blender duplicates a Rendered viewport in Solid mode by default.
        if self.space.shading.type != source.shading.type:
            self.space.shading.type = source.shading.type
        self.space.overlay.show_overlays = False
        self.space.show_gizmo = False
        self.buffer = gpu.types.GPUOffScreen(width, height)
        self.capture_key = key

    def capture(self, scene):
        if not available():
            raise ValueError("Для превью камеры нужно открытое окно Blender.")
        window, area, region = find_view(scene)
        space = area.spaces.active
        camera = (space.camera if space.use_local_camera else scene.camera) or scene.camera
        if not camera or camera.type != "CAMERA":
            raise ValueError("Назначь камеру для превью Blender.")
        width, height = image_size(scene.render, self.longest_edge)
        with bpy.context.temp_override(window=window):
            self.prepare(window, area, region, camera, width, height)
            view_layer = bpy.context.view_layer
            transparent_film = self.space.shading.type == "RENDERED" and not scene.render.film_transparent
            try:
                # Rendered shading takes the world alpha from Film even in the offscreen pass.
                if transparent_film:
                    scene.render.film_transparent = True
                    view_layer.update()
                depsgraph = bpy.context.evaluated_depsgraph_get()
                camera = camera.evaluated_get(depsgraph)
                view = camera.matrix_world.normalized().inverted()
                projection = camera.calc_matrix_camera(depsgraph, x=width, y=height)
                self.buffer.draw_view3d(
                    scene, view_layer, self.space, self.region, view, projection,
                    do_color_management=True, draw_background=False,
                )
            finally:
                if transparent_film:
                    scene.render.film_transparent = False
            with self.buffer.bind():
                pixels = gpu.state.active_framebuffer_get().read_color(0, 0, width, height, 4, 0, "UBYTE")
        return memoryview(pixels)

    def close(self):
        if self.buffer is not None:
            try:
                self.buffer.free()
            except ReferenceError:
                pass  # Blender may already have freed the GPU context of a closed window.
            self.buffer = None
        if self.screen is not None:
            try:
                bpy.data.batch_remove(ids=(self.screen,))
            except ReferenceError:
                pass  # The project may have changed since the capture began.
            self.screen = None
        self.space = None
        self.region = None
        self.capture_key = None


def save_camera_view(scene, output):
    camera = CameraViewport(STILL_EDGE)
    try:
        save_png(camera.capture(scene), output)
    finally:
        camera.close()


class LiveViewport:
    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.camera = CameraViewport(LIVE_EDGE)
        self.epoch = None
        self.active = False
        self.revision = 0
        self.slot = 0
        self.signature = None
        self.visible = None
        self.next_capture = 0
        self.error = None

    def close(self):
        self.camera.close()

    def sync(self, scene, epoch):
        if not epoch:
            self.close()
            self.active = False
            return None
        if self.epoch != epoch or not self.active:
            self.close()
            if self.epoch != epoch:
                self.revision = 0
                self.slot = 0
            self.epoch = epoch
            self.active = True
            self.signature = None
            self.visible = None
            self.next_capture = 0
            self.error = None

        now = time.monotonic()
        if now < self.next_capture:
            return None
        try:
            frame = scene.frame_current
            pixels = self.camera.capture(scene)
            signature = (pixels.shape, blake2b(pixels.cast("B"), digest_size=16).digest())
            if signature != self.signature or not self.visible:
                self.publish(pixels, frame)
                self.signature = signature
            self.error = None
            finished = time.monotonic()
            self.next_capture = max(now + LIVE_INTERVAL, finished + min(0.2, finished - now))
        except PermissionError:
            # AE can briefly hold an older PNG while the footage source reloads.
            self.next_capture = now + LIVE_INTERVAL
        except (ValueError, RuntimeError, ReferenceError, OSError) as error:
            self.close()
            self.next_capture = now + 0.6
            if self.visible is not False:
                self.publish(None, None)
            message = str(error)
            if message != self.error:
                self.error = message
                return message
        return None

    def publish(self, pixels, frame):
        revision = self.revision + 1
        folder = self.endpoint / "live" / self.epoch
        folder.mkdir(parents=True, exist_ok=True)
        name = None
        if pixels is not None:
            name = f"viewport-{1 - self.slot}.png"
            staging = folder / "viewport-staging.png"
            save_png(pixels, staging)
            staging.replace(folder / name)
        write_json(folder / "viewport.json", {
            "epoch": self.epoch, "revision": revision, "asset": name, "frame": frame,
        })
        self.revision = revision
        self.visible = pixels is not None
        if self.visible:
            self.slot = 1 - self.slot
