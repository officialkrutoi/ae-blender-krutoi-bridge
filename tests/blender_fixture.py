import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import time

import bpy
import imbuf

test_root = Path(os.environ["AE_BLENDER_BRIDGE_DIR"])
package = Path(__file__).resolve().parents[1] / "blender" / "__init__.py"
spec = importlib.util.spec_from_file_location("aeb_test", package, submodule_search_locations=[str(package.parent)])
addon = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = addon
spec.loader.exec_module(addon)

if os.environ.get("AEB_TEST_VIEWPORT"):
    class CameraFixture:
        def capture(self, scene):
            image = imbuf.load(os.environ["AEB_TEST_VIEWPORT"])
            with image.with_buffer() as source:
                body = bytearray(source.cast("B"))
                shape = source.shape
            body[0] = scene.frame_current % 256
            return memoryview(body).cast("B", shape=shape)

        def close(self):
            pass

    sys.modules[spec.name + ".viewport"].CameraViewport = lambda _edge: CameraFixture()
    addon.save_camera_view = lambda _scene, output: shutil.copyfile(os.environ["AEB_TEST_VIEWPORT"], output)
    addon.viewport_available = lambda: True

scene = bpy.context.scene
scene.name = "AE Bridge test · 24 FPS"
scene.render.fps = 24
scene.render.fps_base = 1.0
scene.frame_set(25)
scene.timeline_markers.new("Маркер Blender", frame=25)
scene.frame_start = 1
scene.frame_end = 200
scene.render.resolution_x = 600
scene.render.resolution_y = 300
original_engine = scene.render.engine
cube = bpy.data.objects.get("Cube")
if cube:
    cube.rotation_euler.z = 0.0
    cube.keyframe_insert(data_path="rotation_euler", frame=1)
    cube.rotation_euler.z = 3.14
    cube.keyframe_insert(data_path="rotation_euler", frame=48)
    scene.frame_set(25)
addon.register()
scrub_frames = iter(())


def report():
    global scrub_frames
    if addon._bridge.render:
        return 0.4
    state = {
        "scene": scene.name,
        "markers": [(str(item.name), item.frame) for item in scene.timeline_markers],
        "metadata": [
            {"name": item.name, "frame": item.frame, "duration": item.duration, "color": list(item.color)}
            for item in scene.ae_bridge.markers
        ],
        "binding": scene.ae_bridge.binding,
        "preview": [scene.use_preview_range, scene.frame_preview_start, scene.frame_preview_end],
        "range": [scene.frame_start, scene.frame_end],
        "frame": scene.frame_current,
        "engine_preserved": scene.render.engine == original_engine,
        "temporary_scenes": [s.name for s in bpy.data.scenes if s != scene],
        "live": bool(addon._bridge.live.session and addon._bridge.live.session.ready),
        "epoch": addon._bridge.live.session.epoch if addon._bridge.live.session else None,
        "alignment": addon.scene_alignment(scene),
        "preview_revision": addon._bridge.live_preview.shown_revision,
        "viewport_revision": addon._bridge.live_view.revision,
        "previews": addon._bridge.previews(scene),
        "scene_3d": [(obj.name, obj.type) for obj in scene.objects if "krutoi_ae_layer" in obj],
        "live_reference_visible": any(
            item.show_background_image and item.image and Path(item.image.filepath).name == "ae-live-frame.png"
            for item in scene.camera.data.background_images
        ),
        "message": addon._bridge.message,
        "region_summary": addon.region_summary(scene),
        "camera_images": [
            (item.image.filepath, item.alpha, item.display_depth, list(item.image.pixels[0:4]))
            for item in scene.camera.data.background_images if item.image
        ],
    }
    test_root.mkdir(exist_ok=True, parents=True)
    try:
        addon.write_json(test_root / "blender-test-state.json", state)
    except PermissionError:
        pass  # The Node fixture can briefly hold the previous report open on Windows.
    action_file = test_root / "start-from-blender.json"
    if action_file.exists() and len(addon._bridge.ae) == 1 and not addon._bridge.pending:
        action = addon.read_json(action_file)["action"]
        addon._bridge.start(scene, action)
        action_file.unlink()
    edit_file = test_root / "edit-live-blender.json"
    if edit_file.exists():
        edit = addon.read_json(edit_file)
        edit_file.unlink()
        if "frame" in edit:
            scene.frame_set(edit["frame"])
        if "scrub" in edit:
            scrub_frames = iter(range(*edit["scrub"]))
        if "range" in edit:
            addon.set_preview_range(scene, *edit["range"])
        for name, frame in edit.get("add", []):
            scene.timeline_markers.new(name, frame=frame)
        for name, new_name, frame in edit.get("move", []):
            marker = next(marker for marker in scene.timeline_markers if marker.name == name)
            marker.name, marker.frame = new_name, frame
        for name in edit.get("remove", []):
            marker = next(marker for marker in scene.timeline_markers if marker.name == name)
            scene.timeline_markers.remove(marker)
        if "alignment" in edit:
            scene.ae_bridge.align_ae = edit["alignment"]["ae_frame"]
            scene.ae_bridge.align_blender = edit["alignment"]["blender_frame"]
        if edit.get("live") == "stop":
            addon._bridge.live.disable()
        if edit.get("live") == "start":
            endpoint, info = addon._bridge.ae[0]
            addon._bridge.live.set(scene, endpoint, info, True)
        for key, value in edit.get("previews", {}).items():
            setattr(scene.ae_bridge, addon.PREVIEW_PROPERTIES[key], value)
        if "render" in edit:
            scene.ae_bridge.render_mode = edit["render"]["mode"]
            scene.ae_bridge.render_first = edit["render"].get("first", 10)
            scene.ae_bridge.render_last = edit["render"].get("last", 100)
    if (test_root / "quit-fixture").exists():
        bpy.ops.wm.quit_blender()
        return None
    return 0.4


if bpy.app.background:
    deadline = time.monotonic() + 260
    next_report = 0.0
    while time.monotonic() < deadline and not (test_root / "quit-fixture").exists():
        frame = next(scrub_frames, None)
        if frame is not None:
            scene.frame_set(frame)
        delay = addon.timer()
        if time.monotonic() >= next_report:
            report()
            next_report = time.monotonic() + 0.035
        time.sleep(delay)
    addon.unregister()
else:
    bpy.app.timers.register(report, first_interval=0.25)
