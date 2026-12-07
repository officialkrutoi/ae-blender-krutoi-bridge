# SPDX-License-Identifier: GPL-3.0-or-later
import json
import time
import uuid
from collections import defaultdict

from .transport import read_json, write_json


LEGACY_MARKER_PREFIX = "AE · "
LIVE_VERSION = 1
DEFAULT_ALIGNMENT = {"enabled": False, "ae_frame": 0, "blender_frame": 0}


def validated_alignment(value):
    if not isinstance(value, dict):
        raise ValueError("Укажи стартовые кадры.")
    for key, limit in (("ae_frame", 2_147_483_647), ("blender_frame", 1_048_574)):
        if type(value.get(key)) is not int or not -limit <= value[key] <= limit:
            raise ValueError("Стартовый кадр выходит за допустимый диапазон.")
    return value["ae_frame"], value["blender_frame"]


def scene_alignment(scene):
    settings = scene.ae_bridge
    if settings.alignment:
        legacy = json.loads(settings.alignment)
        settings.align_ae, settings.align_blender = validated_alignment(legacy)
        settings.property_unset("alignment")
    configured = settings.is_property_set("align_ae") or settings.is_property_set("align_blender")
    return {"enabled": configured,
            "ae_frame": settings.align_ae, "blender_frame": settings.align_blender}


def ae_seconds(clock, fps, alignment, frame):
    if not alignment["enabled"]:
        return frame / fps
    first = clock.get("display_frame", round(clock["display_start"] / clock["frame_duration"]))
    anchor = (alignment["ae_frame"] - first) * clock["frame_duration"]
    return clock["display_start"] + anchor + (frame - alignment["blender_frame"]) / fps


def optional_json(path):
    try:
        return read_json(path)
    except (OSError, ValueError):
        return None


def timeline_range(scene):
    if scene.use_preview_range:
        return scene.frame_preview_start, scene.frame_preview_end
    return scene.frame_start, scene.frame_end


def set_preview_range(scene, first, last):
    scene.use_preview_range = True
    scene.frame_preview_end = last
    scene.frame_preview_start = first
    scene.frame_preview_end = last


def region_summary(scene):
    first, last = timeline_range(scene)
    frames = last - first + 1
    milliseconds = round(frames * scene.render.fps_base / scene.render.fps * 1000)
    seconds, fraction = divmod(milliseconds, 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    prefix = f"{hours:02}:" if hours else ""
    return f"{frames} кадр. · {prefix}{minutes:02}:{seconds:02}.{fraction:03}"


def current_markers(scene):
    return {marker.as_pointer(): marker for marker in scene.timeline_markers}


def marker_label(name, fallback="Маркер"):
    # Blender stores up to 63 UTF-8 bytes for the native label.
    return (name or fallback).encode("utf-8")[:63].decode("utf-8", "ignore")


def marker_groups(scene):
    groups = defaultdict(list)
    for marker in scene.timeline_markers:
        groups[marker.name].append(marker)
    return groups


def marker_slots(scene):
    return {
        marker.as_pointer(): (index, len(group))
        for group in marker_groups(scene).values()
        for index, marker in enumerate(group)
    }


def saved_marker_links(scene):
    # TimelineMarker has no persistent custom properties. Store its position
    # among markers with the same label, so identical labels need no suffix.
    groups = marker_groups(scene)
    used = set()
    links = []
    pending = []
    for entry in scene.ae_bridge.markers:
        group = groups[entry.native_name]
        index = entry.native_index
        if len(group) == entry.native_count and 0 <= index < len(group):
            marker = group[index]
            if marker.as_pointer() not in used:
                used.add(marker.as_pointer())
                links.append((entry, marker))
                continue
        pending.append(entry)

    legacy_moves = []
    for entry in pending:
        group = groups[entry.native_name]
        index = entry.native_index
        fewer = len(group) < entry.native_count
        if fewer and index >= len(group):
            continue
        available = [marker for marker in group if marker.as_pointer() not in used]
        preferred = group[index] if 0 <= index < len(group) else None
        if preferred in available and (fewer or preferred.frame == entry.frame):
            marker = preferred
        else:
            marker = next((candidate for candidate in available if candidate.frame == entry.frame), None)
        if marker is not None:
            used.add(marker.as_pointer())
            links.append((entry, marker))
        elif entry.managed and not entry.native_count and entry.native_name.startswith(LEGACY_MARKER_PREFIX):
            legacy_moves.append(entry)

    for entry in legacy_moves:
        available = [marker for marker in groups[entry.native_name] if marker.as_pointer() not in used]
        if len(available) == 1:
            marker = available[0]
            used.add(marker.as_pointer())
            links.append((entry, marker))
    return links


def upgrade_marker_names(scene):
    settings = scene.ae_bridge
    if settings.plain_marker_names or not settings.markers or scene.library is not None:
        return False
    links = [(entry, marker) for entry, marker in saved_marker_links(scene) if entry.frame == marker.frame]
    renamed = False
    for entry, marker in links:
        if entry.managed and marker.name.startswith(LEGACY_MARKER_PREFIX):
            label = marker_label(entry.name)
            if marker.name != label:
                marker.name = label
                renamed = True
    slots = marker_slots(scene)
    for entry, marker in links:
        entry.native_name = marker.name
        entry.native_index, entry.native_count = slots[marker.as_pointer()]
        entry.frame = marker.frame
    settings.plain_marker_names = True
    return renamed


def new_marker_id():
    return "b-" + uuid.uuid4().hex


class LiveSession:
    def __init__(self, path, ae, scene, info, token, core, alignment):
        self.path = path
        self.ae = ae
        self.scene_key = str(scene.as_pointer())
        self.comp = info["comp"]
        self.name = info["name"]
        self.epoch = uuid.uuid4().hex
        self.rebase_from = None
        self.token = token
        self.core = core
        self.alignment = alignment
        self.started = time.monotonic()
        self.last_contact = self.started
        self.ready = False
        self.timeline_ready = False
        self.timeline_active = False
        self.clock = None
        self.fps = None
        self.cursor = None
        self.span = None
        self.local_cursor = None
        self.local_span = None
        self.cursor_source = "ae"
        self.range_source = "ae"
        self.deck = {}
        self.native = {}
        self.blender_marker_times = set()
        self.marker_grid = None
        self.palette = {}
        self.ack = {"cursor": -1, "range": -1, "markers": -1}
        self.channels = {}
        self.poll_markers_at = 0.0
        self.last_write = 0.0
        self.dirty = True
        self.marker_packet = None
        self.previews = None
        self.viewport_peer = info.get("previews") == 1

    def realign(self, alignment):
        # Open a new exchange epoch while retaining the timeline and which side last positioned it.
        self.rebase_from = self.epoch
        self.epoch = uuid.uuid4().hex
        self.alignment = alignment
        self.started = time.monotonic()
        self.ready = False
        self.ack = dict.fromkeys(self.ack, -1)
        self.channels.clear()
        self.marker_packet = None
        self.dirty = True

    def project(self, **data):
        return self.core.project_live({
            "clock": self.clock, "fps": self.fps, "alignment": self.alignment,
            "palette": self.palette, **data,
        })

    def absolute_time(self, frame):
        return ae_seconds(self.clock, self.fps, self.alignment, frame)

    def track(self, uid, marker, managed):
        self.native[uid] = (marker.as_pointer(), marker.name, marker.frame, managed, self.deck[uid]["name"])

    def adopt_existing(self, scene):
        upgrade_marker_names(scene)
        links = {marker.as_pointer(): entry for entry, marker in saved_marker_links(scene)}
        ids = list(self.deck)
        positions = self.project(markers=list(self.deck.values()))["markers"]
        candidates = {}
        origins = {}
        for uid, position in zip(ids, positions):
            marker = self.deck[uid]
            candidates.setdefault((marker["name"], position["frame"]), []).append(uid)
            origins.setdefault((marker["name"], round(marker["time"], 5)), []).append(uid)

        used = set()
        # Match previous imports before looking for equivalent local markers.
        markers = sorted(scene.timeline_markers, key=lambda marker: marker.as_pointer() not in links)
        for native in markers:
            old = links.get(native.as_pointer())
            managed = bool(old and old.managed)
            if old:
                # The earlier manual import records the exact AE time before Blender rounds it.
                base = old.name
                matches = origins.get((base, round(old.seconds + self.clock["display_start"], 5)), [])
                if not matches:
                    matches = candidates.get((base, native.frame), [])
            else:
                matches = candidates.get((native.name, native.frame), [])
            uid = next((candidate for candidate in matches if candidate not in used), None)
            if uid:
                used.add(uid)
                self.track(uid, native, managed)
            elif managed:
                scene.timeline_markers.remove(native)
            else:
                self.add_local(native, old)

    def add_local(self, native, old=None):
        uid = new_marker_id()
        self.deck[uid] = {
            "time": self.absolute_time(native.frame),
            "name": old.name if old and native.name == old.native_name else native.name,
            "duration": old.duration if old else 0.0, "label": old.label if old else 0,
        }
        self.blender_marker_times.add(uid)
        self.track(uid, native, False)

    def observe_markers(self, scene):
        present = current_markers(scene)
        changed = False
        for uid, (pointer, name, frame, managed, _) in list(self.native.items()):
            marker = present.pop(pointer, None)
            if marker is None:
                self.deck.pop(uid, None)
                self.blender_marker_times.discard(uid)
                del self.native[uid]
                changed = True
                continue
            if (marker.name, marker.frame) == (name, frame):
                continue
            entry = self.deck[uid]
            if marker.frame != frame:
                entry["time"] = self.absolute_time(marker.frame)
                self.blender_marker_times.add(uid)
            if marker.name != name:
                entry["name"] = marker.name
            self.track(uid, marker, managed)
            changed = True
        for marker in present.values():
            self.add_local(marker)
            changed = True
        return changed

    def apply_markers(self, scene):
        native = current_markers(scene)
        for uid in self.native.keys() - self.deck.keys():
            pointer, *_ = self.native.pop(uid)
            if pointer in native:
                scene.timeline_markers.remove(native[pointer])

        ids = list(self.deck)
        values = list(self.deck.values())
        projection = self.project(markers=values)["markers"]
        transmitted = {}
        retained_ae = []
        show = []
        for uid, marker, position in zip(ids, values, projection):
            frame = position["frame"]
            if position["ae_time"] is not None:
                transmitted[uid] = {**marker, "time": position["ae_time"]}
            elif uid.startswith("a-"):
                retained_ae.append(uid)
            tracked = self.native.get(uid)
            target = native.get(tracked[0]) if tracked else None
            managed = tracked[3] if tracked else True
            if frame is None:
                if target and managed and uid not in self.blender_marker_times:
                    scene.timeline_markers.remove(target)
                    del self.native[uid]
                continue
            label = marker_label(marker["name"])
            if target is None:
                target = scene.timeline_markers.new(label, frame=frame)
            else:
                if tracked[4] != marker["name"] or (managed and target.name != label):
                    target.name = label
                if target.frame != frame:
                    target.frame = frame
            self.track(uid, target, managed)
            show.append((marker, target, frame, managed, position["rgb"]))

        settings = scene.ae_bridge
        slots = marker_slots(scene)
        settings.markers.clear()
        for marker, target, frame, managed, rgb in sorted(show, key=lambda row: row[2]):
            entry = settings.markers.add()
            entry.name = marker["name"] or target.name
            entry.native_name = target.name
            entry.native_index, entry.native_count = slots[target.as_pointer()]
            entry.frame = frame
            entry.managed = managed
            entry.seconds = marker["time"] - self.clock["display_start"]
            entry.duration = marker["duration"]
            entry.label = marker["label"]
            entry.color = tuple(value / 255 for value in rgb)
        settings.marker_index = min(settings.marker_index, max(0, len(show) - 1))
        settings.plain_marker_names = True
        revision = self.channel("markers")
        self.marker_packet = {
            "epoch": self.epoch, "revision": revision, "markers": transmitted, "retained_ae": retained_ae,
        }

    def receive_markers(self, input, path):
        if input["markers"] <= self.ack["markers"]:
            return False
        packet = optional_json(path / "live-markers-in.json")
        if not packet or packet["epoch"] != self.epoch or packet["revision"] != input["markers"]:
            return False
        for uid, patch in packet["changes"].items():
            if patch["seq"] <= self.ack["markers"]:
                continue
            if patch["deleted"]:
                self.deck.pop(uid, None)
                self.blender_marker_times.discard(uid)
                continue
            source = patch["value"]
            if "time" in patch["fields"]:
                self.blender_marker_times.discard(uid)
            if uid not in self.deck:
                self.deck[uid] = source
            else:
                self.deck[uid].update({name: source[name] for name in patch["fields"]})
        if "palette" in packet:
            self.palette = packet["palette"]
        self.ack["markers"] = packet["revision"]
        return True

    def channel(self, name, value=None):
        revision = self.channels.get(name, {}).get("revision", 0) + 1
        self.channels[name] = {"revision": revision, "ack": self.ack[name], "value": value}
        self.dirty = True
        return revision

    def publish_local_cursor(self, scene):
        frame = scene.frame_current
        if frame == self.local_cursor or self.fps != scene.render.fps / scene.render.fps_base:
            return
        cursor = self.absolute_time(frame)
        projected = self.project(cursor=cursor)["ae_cursor"]
        self.cursor = cursor
        self.cursor_source = "blender"
        self.local_cursor = frame
        self.channel("cursor", projected)
        if self.marker_packet is None:
            self.publish()

    def update_timing(self, scene, input, grid_changed, realigned, timeline, resumed):
        now_cursor = scene.frame_current
        now_span = timeline_range(scene) if timeline else None
        local_cursor = self.local_cursor is not None and not grid_changed and now_cursor != self.local_cursor
        local_span = timeline and self.local_span is not None and not grid_changed and now_span != self.local_span
        reproject = grid_changed or realigned
        ae_cursor = input["cursor"]["seq"] > self.ack["cursor"]
        ae_span = timeline and input["range"]["seq"] > self.ack["range"]
        if ae_cursor:
            self.ack["cursor"] = input["cursor"]["seq"]
            self.cursor = input["cursor"]["value"]
            self.cursor_source = "ae"
        elif local_cursor or self.cursor is None or (reproject and self.cursor_source == "blender"):
            self.cursor = self.absolute_time(now_cursor)
            self.cursor_source = "blender"
        if ae_span:
            self.ack["range"] = input["range"]["seq"]
            self.span = input["range"]["value"]
            self.range_source = "ae"
        elif timeline and (local_span or self.span is None or ((reproject or resumed) and self.range_source == "blender")):
            self.span = [self.absolute_time(now_span[0]), self.absolute_time(now_span[1] + 1)]
            self.range_source = "blender"
        update_span = timeline and (local_span or ae_span or reproject or resumed)
        if local_cursor or ae_cursor or reproject or update_span:
            projection = self.project(cursor=self.cursor, range=self.span if timeline else None)
            if update_span and self.range_source == "ae":
                span = projection["blender_range"]
                if span and (tuple(span) != now_span or not scene.use_preview_range):
                    set_preview_range(scene, *span)
            if self.cursor_source == "ae" and (ae_cursor or reproject):
                frame = projection["blender_cursor"]
                if frame is not None and frame != now_cursor:
                    scene.frame_set(frame)
            if local_cursor or ae_cursor or reproject:
                self.channel("cursor", projection["ae_cursor"] if self.cursor_source == "blender" else None)
            if update_span:
                self.channel("range", projection["ae_range"] if self.range_source == "blender" else None)
        self.local_cursor = scene.frame_current
        if timeline:
            self.local_span = timeline_range(scene)

    def update_markers(self, scene, input, path, resumed):
        grid = (self.clock, self.fps, self.alignment)
        reproject = grid != self.marker_grid
        check = reproject or resumed or time.monotonic() >= self.poll_markers_at or input["markers"] > self.ack["markers"]
        local_change = self.timeline_ready and check and self.observe_markers(scene)
        if check:
            self.poll_markers_at = time.monotonic() + 0.25
        if reproject:
            for uid in self.blender_marker_times:
                self.deck[uid]["time"] = self.absolute_time(self.native[uid][2])
            self.marker_grid = grid
        from_ae = self.receive_markers(input, path)
        if not self.timeline_ready and from_ae:
            self.adopt_existing(scene)
            self.timeline_ready = True
        if self.timeline_ready and (local_change or from_ae or reproject or resumed):
            self.apply_markers(scene)

    def update(self, scene):
        path = self.ae
        input = optional_json(path / "live-in.json")
        if not input or input["epoch"] != self.epoch or input["comp"] != self.comp:
            return self.publish()
        fps = scene.render.fps / scene.render.fps_base
        grid_changed = fps != self.fps or input["clock"] != self.clock
        self.clock, self.fps = input["clock"], fps
        timeline = (self.previews or {}).get("timeline", True) and input.get("timeline", True)
        resumed = timeline and not self.timeline_active
        realigned = not self.ready and self.rebase_from is not None
        if not self.ready:
            scene.ae_bridge.binding = json.dumps({"key": self.comp, "name": self.name}, ensure_ascii=False)
        self.update_timing(scene, input, grid_changed, realigned, timeline, resumed)
        if timeline:
            self.update_markers(scene, input, path, resumed)
        self.timeline_active = timeline
        self.ready = True
        return self.publish()

    def publish(self):
        now = time.monotonic()
        changed = self.dirty
        if not changed and now - self.last_write < 0.9:
            return False
        try:
            if self.marker_packet is not None:
                write_json(self.path / "live-markers-out.json", self.marker_packet)
                self.marker_packet = None
            write_json(self.path / "live-out.json", {
                "enabled": True, "ready": self.ready, "epoch": self.epoch, "ae": self.ae.name,
                "scene": self.scene_key, "comp": self.comp, "token": self.token,
                "channels": self.channels, "time": time.time(),
                "previews": self.previews, "alignment": self.alignment, "rebase_from": self.rebase_from,
            })
        except PermissionError:
            return False  # AE can briefly hold the previous file open on Windows.
        self.dirty = False
        self.last_write = now
        return changed


class LiveBridge:
    def __init__(self, endpoint, core):
        self.endpoint = endpoint
        self.core = core
        self.session = None
        self.last_tokens = {}
        self.toggle_poll = 0.0
        self.message = ""

    def disable(self, ae=None, token=None, message=""):
        if self.session and ae is None:
            ae = self.session.ae.name
        write_json(self.endpoint / "live-out.json", {
            "enabled": False, "ae": ae, "token": token, "message": message,
        })
        self.session = None
        self.message = message

    def set(self, scene, ae, info, enabled, token=None):
        if not enabled:
            self.disable(ae.name, token)
            return
        if not info.get("comp"):
            raise ValueError("Открой композицию в After Effects.")
        binding = json.loads(scene.ae_bridge.binding or "null")
        if binding and binding["key"] != info["comp"]:
            raise ValueError("Открой связанную композицию или отвяжи её в Blender.")
        alignment = scene_alignment(scene)
        if alignment["enabled"] and info.get("alignment") not in (1, 2):
            raise ValueError("Обнови панель After Effects для привязки стартовых кадров.")
        self.session = LiveSession(self.endpoint, ae, scene, info, token, self.core, alignment)
        self.message = ""
        self.session.publish()

    def poll(self, scene, entries, can_edit, previews):
        session = self.session
        if session:
            if session.previews != previews:
                session.previews = previews
                session.dirty = True
            peer = next((entry for entry in entries if entry[0] == session.ae and
                         entry[1].get("live") == LIVE_VERSION), None)
            if str(scene.as_pointer()) != session.scene_key:
                self.disable(message="Real-time Sync остановлен. Активная сцена сменилась.")
                return True
            if peer:
                if peer[1].get("comp") != session.comp:
                    self.disable(message="Real-time Sync остановлен. Композиция сменилась.")
                    return True
                session.last_contact = time.monotonic()
                if can_edit and session.ready:
                    alignment = scene_alignment(scene)
                    if session.alignment != alignment:
                        if alignment["enabled"] and peer[1].get("alignment") not in (1, 2):
                            self.disable(session.ae.name, session.token, "Обнови панель After Effects для привязки стартовых кадров.")
                            return True
                        session.realign(alignment)
            elif time.monotonic() - session.last_contact > 12:
                self.disable(message="After Effects перестал отвечать. Включи Real-time Sync снова.")
                return True
        else:
            peer = entries[0] if len(entries) == 1 and entries[0][1].get("live") == LIVE_VERSION else None
        now = time.monotonic()
        if peer and now >= self.toggle_poll:
            self.toggle_poll = now + 0.125
            ae, info = peer
            command = optional_json(ae / "live-toggle.json")
            if (command and command.get("token") != self.last_tokens.get(ae.name)
                    and abs(time.time() - command.get("time", 0)) < 12
                    and command.get("blender") == self.endpoint.name):
                self.last_tokens[ae.name] = command["token"]
                try:
                    if (command.get("scene") != str(scene.as_pointer()) or command.get("comp") != info.get("comp")):
                        raise ValueError("Композиция или сцена изменилась. Включи синхронизацию снова.")
                    if command["enabled"] and not can_edit:
                        raise ValueError("Дождись завершения текущего задания.")
                    self.set(scene, ae, info, command["enabled"], command["token"])
                except ValueError as error:
                    self.disable(ae.name, command["token"], str(error))
                return True
        if session and not session.ready and time.monotonic() - session.started > 12:
            self.disable(message="After Effects не запустил Real-time Sync.")
            return True
        if session and can_edit:
            return session.update(scene)
        if session:
            session.publish()
        return False
