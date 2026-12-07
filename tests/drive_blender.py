import argparse
import json
from pathlib import Path
import shutil
import struct
import time
import uuid


parser = argparse.ArgumentParser()
parser.add_argument("exchange", type=Path)
parser.add_argument("plate", type=Path)
args = parser.parse_args()
exchange = args.exchange
endpoint = exchange / "ae" / ("fixture-" + uuid.uuid4().hex)
endpoint.mkdir(parents=True)


def store(path, body):
    source = path.with_suffix(".writing")
    source.write_text(json.dumps(body), encoding="utf-8")
    for attempt in range(10):
        try:
            source.replace(path)
            return
        except PermissionError:
            time.sleep(0.06)
    raise OSError("Could not publish test command.")


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def heartbeat():
    store(endpoint / "state.json", {"time": time.time(), "name": "Fixture AE", "id": endpoint.name, "version": 1})


def wait(predicate, limit=30):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        heartbeat()
        try:
            value = predicate()
            if value:
                return value
        except (FileNotFoundError, PermissionError, ValueError):
            pass
        time.sleep(0.35)
    raise TimeoutError("Blender fixture did not respond.")


host = wait(lambda: next(
    (data for file in (exchange / "blender").glob("*/state.json")
     if abs(time.time() - (data := read(file))["time"]) < 8), None
))
composition = {
    "key": "fixture/after-effects#17", "name": "AE Fixture", "time": 6.0,
    "frame_duration": 1 / 60, "duration": 8, "work_start": 5, "work_duration": 2,
    "width": 640, "height": 360, "pixel_aspect": 1,
}


def send(action, markers=(), plate=False):
    job = endpoint / "jobs" / uuid.uuid4().hex
    job.mkdir(parents=True)
    if plate:
        shutil.copyfile(args.plate, job / "ae-frame.png")
    store(job / "request.json", {
        "version": 1, "blender": host["id"], "ae": endpoint.name, "scene": host["scene"],
        "action": action, "scale": 50, "prepared": time.time(), "comp": composition,
        "markers": list(markers), "palette": {"1": 'FF10"X"CC'},
    })
    result = wait(lambda: read(job / "result.json"), 100)
    store(job / "done.json", result)
    assert result["ok"], result
    print(action, result, flush=True)
    return job, result


def marker(name, second, label):
    return {"name": name, "time": second, "label": label, "duration": 0.2}


try:
    send("sync", [marker("Начало", 5, 2), marker("Акцент", 6, 1), marker("Бит", 6 + 1 / 60, 8)])
    view = wait(lambda: (data if (data := read(exchange / "blender-test-state.json"))["metadata"] else None))
    assert view["preview"] == [True, 120, 167], view
    assert [entry["frame"] for entry in view["metadata"]] == [120, 144, 144], view
    assert abs(view["metadata"][1]["color"][1] - 88 / 255) < 1e-6, view

    composition.update(work_start=5.5, work_duration=1.5)
    send("sync", [marker("Поворот", 6, 1)])
    view = wait(lambda: (data if (data := read(exchange / "blender-test-state.json"))["preview"] == [True, 132, 167] else None))
    assert view["markers"] == [["Маркер Blender", 25], ["Поворот", 144]], view

    composition["time"] = 6.25
    send("reference", plate=True)
    send("reference", plate=True)
    view = wait(lambda: (data if (data := read(exchange / "blender-test-state.json"))["frame"] == 150 else None))
    assert len(view["camera_images"]) == 1, view

    job, still = send("still")
    with (job / still["asset"]).open("rb") as png:
        assert struct.unpack(">II", png.read(24)[16:24]) == (320, 180)
    assert still["ae_time"] == 6.25

    job, draft = send("draft")
    with (job / draft["asset"]).open("rb") as media:
        assert media.read(8)[4:] == b"ftyp"
    assert (draft["clip_start"], draft["clip_end"], draft["fps"]) == (5.5, 7, 24)
    view = read(exchange / "blender-test-state.json")
    assert view["engine_preserved"] and not view["temporary_scenes"], view
    assert view["range"] == [1, 200] and view["frame"] == 150, view
    print("Blender fixture passed all checks.", flush=True)
finally:
    (endpoint / "state.json").unlink(missing_ok=True)
