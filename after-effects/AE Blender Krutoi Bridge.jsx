// SPDX-License-Identifier: GPL-3.0-or-later
(function (thisObject) {
    var options = $.global.__AEBlenderBridgeOptions || {};
    var TITLE = "AE Blender Krutoi Bridge";
    var GLOBAL = options.silent && options.slot ? options.slot : "__AEBlenderBridge";
    var old = $.global[GLOBAL];
    if (old) old.stop();

    function encode(value) {
        function escape(character) {
            if (character === '"') return '\\"';
            if (character === "\\") return "\\\\";
            return "\\u" + ("000" + character.charCodeAt(0).toString(16)).slice(-4);
        }
        if (typeof value === "string") return '"' + value.replace(/[\x00-\x1f"\\]/g, escape) + '"';
        if (typeof value === "number") return isFinite(value) ? String(value) : "null";
        if (typeof value === "boolean" || value === null) return String(value);
        var items = [];
        var index;
        if (Object.prototype.toString.call(value) === "[object Array]") {
            for (index = 0; index < value.length; index += 1) items.push(encode(value[index]));
            return "[" + items.join(",") + "]";
        }
        for (index in value) {
            if (value.hasOwnProperty(index) && typeof value[index] !== "undefined") {
                items.push(encode(index) + ":" + encode(value[index]));
            }
        }
        return "{" + items.join(",") + "}";
    }

    function decode(text) {
        if (typeof JSON !== "undefined" && typeof JSON.parse === "function") return JSON.parse(text);
        var index = 0;
        function fail() { throw new Error("Повреждён файл обмена JSON."); }
        function skip() {
            while (index < text.length && " \t\r\n".indexOf(text.charAt(index)) >= 0) index += 1;
        }
        function consume(character) {
            skip();
            if (text.charAt(index) !== character) return false;
            index += 1;
            return true;
        }
        function stringValue() {
            if (!consume('"')) return fail();
            var value = "";
            var escapes = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\", "/": "/" };
            while (index < text.length) {
                var character = text.charAt(index++);
                if (character === '"') return value;
                if (character === "\\") {
                    var escape = text.charAt(index++);
                    if (escape === "u") {
                        var hex = text.substr(index, 4);
                        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail();
                        index += 4;
                        character = String.fromCharCode(parseInt(hex, 16));
                    } else {
                        if (!escapes.hasOwnProperty(escape)) return fail();
                        character = escapes[escape];
                    }
                } else if (character.charCodeAt(0) < 32) {
                    return fail();
                }
                value += character;
            }
            return fail();
        }
        function parse(depth) {
            if (depth > 40) return fail();
            if (consume("{")) {
                var object = {};
                if (consume("}")) return object;
                do {
                    var key = stringValue();
                    if (!consume(":") || key === "__proto__" || key === "constructor" || key === "prototype") return fail();
                    object[key] = parse(depth + 1);
                } while (consume(","));
                if (!consume("}")) return fail();
                return object;
            }
            if (consume("[")) {
                var values = [];
                if (consume("]")) return values;
                do { values.push(parse(depth + 1)); } while (consume(","));
                if (!consume("]")) return fail();
                return values;
            }
            if (text.charAt(index) === '"') return stringValue();
            if (text.substr(index, 4) === "true") { index += 4; return true; }
            if (text.substr(index, 5) === "false") { index += 5; return false; }
            if (text.substr(index, 4) === "null") { index += 4; return null; }
            var start = index;
            while (index < text.length && "-+0123456789.eE".indexOf(text.charAt(index)) >= 0) index += 1;
            var number = text.slice(start, index);
            if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(number)) return fail();
            return Number(number);
        }
        var result = parse(0);
        skip();
        if (index !== text.length) fail();
        return result;
    }

    function seconds() { return new Date().getTime() / 1000; }
    function path(parent, name) { return parent.fsName + "/" + name; }
    function folder(parent, name) { return new Folder(path(parent, name)); }
    function file(parent, name) { return new File(path(parent, name)); }
    function ensure(directory) {
        if (!directory.exists && !directory.create() && !directory.exists) {
            throw new Error("AE не может создать папку обмена. Проверь разрешение на запись для скриптов.");
        }
        return directory;
    }
    function read(directory, name) {
        var source = file(directory, name);
        if (!source.exists) return null;
        var length = source.length;
        if (length <= 0 || length > 16000000) return null;
        var buffer;
        source.encoding = "UTF-8";
        if (!source.open("r")) return null;
        try { buffer = source.read(); }
        finally { source.close(); }
        if (buffer.charCodeAt(0) === 0xFEFF) buffer = buffer.slice(1);
        return decode(buffer);
    }
    function write(directory, name, value, retryLocked) {
        var target = file(directory, name);
        var temporary = file(directory, name + ".aetmp");
        temporary.encoding = "UTF-8";
        if (!temporary.open("w")) throw new Error("AE не может записать " + name);
        try {
            if (!temporary.write(encode(value))) throw new Error("Ошибка записи " + name);
        } finally { temporary.close(); }
        if ((target.exists && !target.remove()) || !temporary.rename(name)) {
            if (retryLocked) return false;
            throw new Error("AE не может завершить запись " + name);
        }
        return true;
    }
    function id() {
        return new Date().getTime().toString(16) + "-" +
            Math.floor(Math.random() * 0x7fffffff).toString(16) + "-" +
            Math.floor(Math.random() * 0x7fffffff).toString(16);
    }
    function directories(directory) {
        if (!directory.exists) return [];
        var entries = directory.getFiles("*");
        var matches = [];
        for (var i = 0; i < entries.length; i += 1) {
            if (entries[i] instanceof Folder && /^[a-z0-9-]+$/.test(entries[i].name)) matches.push(entries[i]);
        }
        return matches;
    }

    var root = new Folder(options.root || $.getenv("AE_BLENDER_BRIDGE_DIR") ||
        path(Folder.userData, "AE Blender Bridge"));
    var sessionId = id();
    var endpoint;
    var jobs;
    var blender = [];
    var pending = null;
    var doneJobs = {};
    var lastHeartbeat = 0;
    var task = 0;
    var pollDelay = 0;
    var running = false;
    var ui = null;
    var message = "Выбери композицию и сцену.";
    var live = null;
    var liveRequest = null;
    var liveRequestSent = false;
    var liveCapture = null;
    var liveFrameSerial = 0;
    var LIVE_POLL_MS = 16;
    var LIVE_STATIONARY_REFRESH = 0.32;
    var IDLE_POLL_MS = 125;
    var previousCompKey = null;
    var lastJobPoll = 0;
    var LIVE_VERSION = 1;
    var previewRequests = {};
    var alignmentRequest = null;
    var defaultAlignment = {enabled: false, ae_frame: 0, blender_frame: 0};
    var previewNames = ["timeline", "ae", "blender", "scene3d"];
    var liveViewport = { key: null, layer: null, epoch: null, revision: 0, next: 0 };
    var MEDIA_FOLDER = "Krutoi Bridge Media";
    var lastMediaProject = null;

    function activeComp() {
        var active = options.getComp ? options.getComp() : app.project && app.project.activeItem;
        return active instanceof CompItem ? active : null;
    }
    function compKey(comp) {
        var project = app.project.file;
        var projectKey = project ? project.fsName.replace(/\\/g, "/").toLowerCase() : "unsaved-" + sessionId;
        return projectKey + "#" + comp.id;
    }
    function status(text) {
        message = text;
        if (ui) ui.status.text = text;
    }
    function refresh() {
        if (!ui) return;
        ui.connection.text = blender.length === 1 ? "Blender · " + blender[0].name :
            (blender.length > 1 ? "Открыто несколько подключений Blender" : "Ожидаю Blender · N → Krutoi Bridge");
        ui.actions.enabled = blender.length === 1 && !pending;
        ui.sync.enabled = !live && !liveRequest;
        ui.render.enabled = blender.length === 1 && blender[0].render_range === 1 && !pending;
        ui.live.enabled = !liveRequest && Boolean(live || (!pending && blender.length === 1 &&
            blender[0].live === LIVE_VERSION && previousCompKey));
        ui.live.text = live ? "Stop Real-time Sync" : "Real-time Sync";
    }
    function endpoints() {
        var selected = [];
        var paths = directories(folder(root, "blender"));
        for (var i = 0; i < paths.length; i += 1) {
            try {
                var info = read(paths[i], "state.json");
                if (info && info.version === 1 && info.id === paths[i].name &&
                    Math.abs(seconds() - info.time) < 12) selected.push(info);
            } catch (_) { /* A Blender heartbeat can be between writes. */ }
        }
        return selected;
    }

    function previewHost() {
        return live ? live.host : (blender.length === 1 ? blender[0] : null);
    }

    function previewSettings(host) {
        return (live && live.remote.previews) || (host && host.previews) || {};
    }

    function previewMode(name) {
        var request = previewRequests[name];
        var settings = previewSettings(previewHost());
        return request ? request.command.value :
            (typeof settings[name] === "boolean" ? settings[name] : name !== "blender");
    }

    function updatePreviewOptions(comp, key, now) {
        var host = previewHost();
        var settings = previewSettings(host);
        for (var index = 0; index < previewNames.length; index += 1) {
            var name = previewNames[index];
            var request = previewRequests[name];
            if (request) {
                var command = request.command;
                if (!host || command.host !== host.id || command.scene !== host.scene || command.comp !== key ||
                    (settings.ack && settings.ack[name] === command.token) || now - command.time > 12) {
                    delete previewRequests[name];
                } else if (!request.sent) {
                    request.sent = write(endpoint, "preview-" + name + ".json", command, true);
                }
            }
            if (ui) {
                var box = ui.previews[name];
                var enabled = Boolean(comp && host && typeof settings[name] === "boolean" &&
                    (name !== "blender" || host.viewport === 1));
                var value = previewMode(name);
                if (box.enabled !== enabled) box.enabled = enabled;
                if (box.value !== value) box.value = value;
            }
        }
    }

    function setPreviewOption(name, value) {
        var host = previewHost();
        var comp = activeComp();
        if (!comp || !host || !/^(?:timeline|ae|blender|scene3d)$/.test(name) ||
            typeof previewSettings(host)[name] !== "boolean") {
            throw new Error("Открой композицию и обновлённую панель Blender.");
        }
        var command = {host: host.id, scene: host.scene, comp: compKey(comp), value: Boolean(value),
            time: seconds(), token: id()};
        previewRequests[name] = {command: command, sent: false};
        updatePreviewOptions(comp, command.comp, command.time);
    }

    function setAlignment(value) {
        var host = previewHost(), comp = activeComp();
        if (!comp || !host || host.alignment_version !== 2) throw new Error("Открой композицию и обновлённое дополнение Blender.");
        if (pending) throw new Error("Дождись завершения текущего задания.");
        function parseFrame(value, limit) {
            if (!/^\s*-?\d+\s*$/.test(String(value)) || Math.abs(Number(value)) > limit) {
                throw new Error("Укажи допустимые номера стартовых кадров целыми числами.");
            }
            return Number(value);
        }
        var result = {ae_frame: parseFrame(value.ae_frame, 2147483647),
            blender_frame: parseFrame(value.blender_frame, 1048574)};
        var command = {version: 2, host: host.id, scene: host.scene, comp: compKey(comp), value: result,
            token: id(), time: seconds()};
        alignmentRequest = {command: command, sent: false};
        updateAlignment(comp, command.comp, command.time);
    }

    function updateAlignment(comp, key, now) {
        var host = previewHost(), enabled = Boolean(comp && host && host.alignment_version === 2);
        if (alignmentRequest) {
            var command = alignmentRequest.command;
            var ack = host && host.alignment_ack;
            if (ack && ack.token === command.token) {
                if (ack.error) status(ack.error);
                alignmentRequest = null;
            } else if (!enabled || host.id !== command.host || host.scene !== command.scene || key !== command.comp ||
                now - command.time > 12) {
                status("Blender не подтвердил привязку кадров.");
                alignmentRequest = null;
            } else if (!alignmentRequest.sent) {
                alignmentRequest.sent = write(endpoint, "alignment-set.json", command, true);
            }
        }
        if (!ui) return;
        var form = ui.alignment;
        var value = alignmentRequest ? alignmentRequest.command.value : (enabled ? host.alignment : defaultAlignment);
        var identity = encode([host && host.id, host && host.scene]);
        var firstAE = String(value.ae_frame), firstBlender = String(value.blender_frame);
        if (identity !== form.identity || firstAE !== form.aeSaved) form.ae.text = firstAE;
        if (identity !== form.identity || firstBlender !== form.blenderSaved) form.blender.text = firstBlender;
        form.identity = identity;
        form.aeSaved = firstAE;
        form.blenderSaved = firstBlender;
        form.controls.enabled = enabled && !pending;
    }

    function renderSelection(value) {
        if (!value || !/^(?:current|work_area|composition|frames)$/.test(value.mode)) {
            throw new Error("Выбери диапазон рендера.");
        }
        if (value.mode !== "frames") return {mode: value.mode};
        if (!/^-?\d+$/.test(String(value.first)) || !/^-?\d+$/.test(String(value.last))) {
            throw new Error("Введи начальный и конечный кадр Blender целыми числами.");
        }
        var first = Number(value.first), last = Number(value.last);
        if (first > last) throw new Error("Начальный кадр должен быть не позже конечного.");
        return {mode: value.mode, first: first, last: last};
    }
    function palette() {
        var version = String(app.version).split("x")[0];
        var prefs = new Folder(Folder.userData.fsName + "/Adobe/After Effects/" + version);
        var colors = {};
        var files = prefs.exists ? prefs.getFiles("*Prefs-indep-general.txt") : [];
        if (files.length === 0) return colors;
        var pref = files[0];
        pref.encoding = "BINARY";
        if (!pref.open("r")) return colors;
        try {
            var inPalette = false;
            for (var lines = 0; lines < 30000 && !pref.eof; lines += 1) {
                var line = pref.readln();
                if (/^\s*\[/.test(line)) {
                    if (inPalette) break;
                    inPalette = /Label Preference Color Section/.test(line);
                }
                var color = inPalette && line.match(/"Label Color ID 2 # (\d+)"\s*=\s*(.+)$/);
                if (color) colors[color[1]] = color[2].replace(/\s+$/, "");
            }
        } finally { pref.close(); }
        return colors;
    }
    function snapshot(launch, comp) {
        var result = {
            version: 1, blender: launch.blender, ae: sessionId, scene: launch.scene, alignment: 2,
            action: launch.action, scale: launch.scale,
            comp: {
                key: compKey(comp), name: comp.name, time: comp.time, duration: comp.duration,
                frame_duration: comp.frameDuration, display_start: comp.displayStartTime,
                display_frame: displayFrameOrigin(comp), work_start: comp.workAreaStart,
                work_duration: comp.workAreaDuration, width: comp.width, height: comp.height,
                pixel_aspect: comp.pixelAspect
            }
        };
        if (alignmentRequest) {
            var change = alignmentRequest.command;
            if (change.host === launch.blender && change.scene === launch.scene && change.comp === result.comp.key) {
                result.alignment_frames = change.value;
            }
        }
        if (launch.action === "render") result.render = renderSelection(launch.render);
        if (launch.action === "sync") {
            var markers = comp.markerProperty;
            result.markers = [];
            result.palette = palette();
            for (var k = 1; markers && k <= markers.numKeys; k += 1) {
                var value = markers.keyValue(k);
                result.markers.push({
                    name: value.comment, time: markers.keyTime(k),
                    duration: value.duration, label: value.label || 0
                });
            }
        }
        return result;
    }
    function errorText(error) { return error.message || String(error); }

    function durationLabel(duration) {
        function pad(value, size) { return ("000" + value).slice(-size); }
        var milliseconds = Math.max(0, Math.round(duration * 1000));
        var totalSeconds = Math.floor(milliseconds / 1000);
        var hours = Math.floor(totalSeconds / 3600);
        var minutes = Math.floor(totalSeconds / 60) % 60;
        return (hours ? hours + ":" : "") + pad(minutes, 2) + ":" +
            pad(totalSeconds % 60, 2) + "." + pad(milliseconds % 1000, 3);
    }

    function refreshRegion(comp) {
        if (!ui) return;
        var label = comp ? "Work Area · " + Math.round(comp.workAreaDuration / comp.frameDuration) +
            " кадр. · " + durationLabel(comp.workAreaDuration) : "Work Area · открой композицию";
        if (ui.region.text !== label) ui.region.text = label;
    }

    function sameTime(left, right) { return Math.abs(left - right) < 1e-7; }
    function displayFrameOrigin(comp) {
        var first = typeof comp.displayStartFrame === "number" ? comp.displayStartFrame :
            Math.round(comp.displayStartTime / comp.frameDuration);
        if (typeof FramesCountType !== "undefined" && app.project.framesCountType === FramesCountType.FC_START_1) {
            first += 1;
        }
        return first;
    }
    function markerTimeKey(time) { return String(Math.round(time * 10000000)); }
    function markerSignature(row) { return "$" + encode([row.name, row.duration, row.label]); }
    function nativeMarkers(comp) {
        var prop = comp.markerProperty;
        var rows = [];
        for (var index = 1; prop && index <= prop.numKeys; index += 1) {
            var time = prop.keyTime(index);
            var value = prop.keyValue(index);
            rows.push({ time: time, name: value.comment, duration: value.duration,
                label: value.label || 0, index: index });
        }
        return rows;
    }

    function identifyMarkers(rows, baseline) {
        var atTime = {}, bySignature = {}, used = {}, matched = {};
        var uid, row, index, signature;
        for (uid in baseline) {
            if (baseline.hasOwnProperty(uid)) atTime[markerTimeKey(baseline[uid].time)] = uid;
        }
        for (index = 0; index < rows.length; index += 1) {
            row = rows[index];
            uid = atTime[markerTimeKey(row.time)];
            if (uid) { row.uid = uid; used[uid] = true; }
        }
        for (uid in baseline) {
            if (!baseline.hasOwnProperty(uid) || used[uid]) continue;
            signature = markerSignature(baseline[uid]);
            if (!bySignature[signature]) bySignature[signature] = [];
            bySignature[signature].push(uid);
        }
        for (index = 0; index < rows.length; index += 1) {
            row = rows[index];
            if (!row.uid) {
                var candidates = bySignature[markerSignature(row)];
                row.uid = candidates && candidates.length ? candidates.shift() : "a-" + id();
            }
            matched[row.uid] = row;
        }
        return matched;
    }

    function addedFields(old, row, offsetChanged) {
        if (!old) return ["time", "name", "duration", "label"];
        var fields = [];
        if (offsetChanged || !sameTime(row.time, old.time)) fields.push("time");
        if (row.name !== old.name) fields.push("name");
        if (!sameTime(row.duration, old.duration)) fields.push("duration");
        if (row.label !== old.label) fields.push("label");
        return fields;
    }

    function captureMarkerChanges(state, comp, initial, offsetChanged) {
        var old = state.markers;
        var current = identifyMarkers(nativeMarkers(comp), old);
        var changes = {}, uid;
        var altered = initial;
        for (uid in old) {
            if (old.hasOwnProperty(uid) && !current[uid]) {
                changes[uid] = { deleted: true };
                altered = true;
            }
        }
        if (initial) {
            for (uid in state.ops) {
                if (state.ops.hasOwnProperty(uid) && !current[uid]) changes[uid] = {deleted: true};
            }
        }
        for (uid in current) {
            if (!current.hasOwnProperty(uid)) continue;
            var row = current[uid];
            var fields = addedFields(old[uid], row, offsetChanged);
            var outstanding = state.ops[uid];
            if ((fields.length || initial) && outstanding && !outstanding.deleted) {
                for (var i = 0; i < outstanding.fields.length; i += 1) {
                    var field = outstanding.fields[i], found = false;
                    for (var j = 0; j < fields.length; j += 1) if (fields[j] === field) found = true;
                    if (!found) fields.push(field);
                }
            }
            if (!fields.length) continue;
            changes[uid] = {
                deleted: false, fields: fields,
                value: { time: row.time + state.clock.display_start, name: row.name,
                    duration: row.duration, label: row.label }
            };
            altered = true;
        }
        state.markers = current;
        if (altered) {
            state.markerSeq += 1;
            for (uid in changes) {
                if (!changes.hasOwnProperty(uid)) continue;
                changes[uid].seq = state.markerSeq;
                state.ops[uid] = changes[uid];
            }
        }
        state.markerPoll = seconds() + 0.25;
    }

    function markerPlacements(comp, packet, state, retained) {
        var output = {}, occupied = {}, queued = [], uid, source, old;
        for (uid in retained) {
            if (retained.hasOwnProperty(uid)) occupied[markerTimeKey(retained[uid].time)] = true;
        }
        for (uid in packet) {
            if (!packet.hasOwnProperty(uid)) continue;
            source = packet[uid];
            old = state.markers[uid];
            var last = state.placements[uid];
            var keep = old && (sameTime(old.time, source.time) ||
                (last && sameTime(last.wanted, source.time) && sameTime(last.time, old.time)));
            if (keep && !occupied[markerTimeKey(old.time)]) {
                output[uid] = { wanted: source.time, time: old.time };
                occupied[markerTimeKey(old.time)] = true;
            } else queued.push(uid);
        }
        var step = comp.frameDuration / 16;
        for (var index = 0; index < queued.length; index += 1) {
            uid = queued[index];
            source = packet[uid];
            for (var attempt = 0; attempt <= queued.length * 2 + 32; attempt += 1) {
                var turn = attempt % 2 ? 1 : -1;
                var t = source.time + Math.ceil(attempt / 2) * turn * step;
                if (t < Math.max(0, state.markerStart || 0) - 1e-8 || t >= comp.duration ||
                    occupied[markerTimeKey(t)]) continue;
                occupied[markerTimeKey(t)] = true;
                output[uid] = { wanted: source.time, time: t };
                break;
            }
            if (!output[uid]) throw new Error("Не удалось разместить маркеры с совпавшим временем.");
        }
        return output;
    }

    function applyLiveMarkers(comp, state, packet) {
        var prop = comp.markerProperty;
        var old = state.markers, remove = [], edits = [], expected = {};
        var markers = packet.markers, retained = packet.retained_ae || [];
        for (var index = 0; index < retained.length; index += 1) {
            if (old[retained[index]]) expected[retained[index]] = old[retained[index]];
        }
        var layout = markerPlacements(comp, markers, state, expected);
        var uid, before;
        for (uid in old) {
            if (old.hasOwnProperty(uid) && !expected[uid] && (!layout[uid] || !sameTime(layout[uid].time, old[uid].time))) {
                remove.push(old[uid].index);
            }
        }
        for (uid in layout) {
            if (!layout.hasOwnProperty(uid)) continue;
            before = old[uid];
            var marker = markers[uid], time = layout[uid].time;
            var row = {time: time, name: marker.name, label: marker.label, duration: marker.duration};
            expected[uid] = row;
            if (!addedFields(before, row, false).length) continue;
            var value = before ? prop.keyValue(before.index) : new MarkerValue(row.name);
            value.comment = row.name;
            value.duration = row.duration;
            value.label = row.label;
            edits.push({time: time, value: value});
        }
        if (remove.length || edits.length) {
            app.beginUndoGroup("Krutoi Bridge · Маркеры");
            try {
                remove.sort(function (a, b) { return b - a; });
                for (index = 0; index < remove.length; index += 1) prop.removeKey(remove[index]);
                for (index = 0; index < edits.length; index += 1) {
                    prop.setValueAtTime(edits[index].time, edits[index].value);
                }
            } finally { app.endUndoGroup(); }
        }
        state.markers = identifyMarkers(nativeMarkers(comp), expected);
        state.placements = layout;
    }

    function writeLiveSample(state, dirty) {
        if (state.timelineEnabled && state.sentMarkers !== state.markerSeq) {
            if (!write(endpoint, "live-markers-in.json", {
                epoch: state.epoch, revision: state.markerSeq, changes: state.ops, palette: state.palette
            }, true)) return;
            state.sentMarkers = state.markerSeq;
        }
        if (dirty || state.dirty || state.sentInput !== state.markerSeq) {
            if (!write(endpoint, "live-in.json", {
                epoch: state.epoch, comp: state.key, clock: state.clock, cursor: state.cursor,
                range: state.range, markers: state.markerSeq, timeline: state.timelineEnabled
            }, true)) return;
            state.sentInput = state.markerSeq;
            state.dirty = false;
        }
    }

    function observeLiveCursor(state, time) {
        if (state.nativeCursor !== undefined && sameTime(time, state.nativeCursor)) return;
        state.cursor = {seq: state.cursor.seq + 1, value: time};
        state.nativeCursor = time;
        state.dirty = true;
    }

    function applyWorkArea(comp, range) {
        if (!range || (sameTime(comp.workAreaStart, range[0]) &&
            sameTime(comp.workAreaDuration, range[1] - range[0]))) return;
        app.beginUndoGroup("Krutoi Bridge · Work Area");
        try {
            var currentEnd = comp.workAreaStart + comp.workAreaDuration;
            if (range[0] + comp.frameDuration > currentEnd) {
                comp.workAreaDuration = range[1] - comp.workAreaStart;
            }
            comp.workAreaStart = range[0];
            comp.workAreaDuration = range[1] - range[0];
        } finally { app.endUndoGroup(); }
    }

    function applyLiveTiming(comp, state, channels, syncTimeline) {
        var cursor = channels.cursor;
        if (cursor && cursor.revision > state.seen.cursor && cursor.ack >= state.cursor.seq) {
            if (typeof cursor.value === "number" && !sameTime(comp.time, cursor.value)) comp.time = cursor.value;
            state.nativeCursor = comp.time + state.clock.display_start;
            state.seen.cursor = cursor.revision;
        }
        if (!syncTimeline) return;
        var area = channels.range;
        if (area && area.revision > state.seen.range && area.ack >= state.range.seq) {
            applyWorkArea(comp, area.value);
            state.nativeRange = [comp.workAreaStart + state.clock.display_start,
                comp.workAreaStart + comp.workAreaDuration + state.clock.display_start];
            state.seen.range = area.revision;
        }
    }

    function exchangeLive(comp, key) {
        var host = blender.length === 1 && blender[0].live === LIVE_VERSION ? blender[0] : null;
        if (live) {
            host = live.host;
            for (var index = 0; index < blender.length; index += 1) {
                if (blender[index].id === host.id) { host = blender[index]; break; }
            }
        }
        var directory = host && folder(folder(root, "blender"), host.id);
        var remote = directory && read(directory, "live-out.json");
        if (!remote && live) remote = live.remote;
        if (liveRequest && (remote && remote.token === liveRequest.token || seconds() - liveRequest.time > 12)) {
            if (remote && remote.message) status(remote.message);
            liveRequest = null;
        }
        var matches = comp && remote && remote.enabled && remote.ae === sessionId && remote.comp === key &&
            remote.scene === host.scene && Math.abs(seconds() - remote.time) < 12;
        if (!matches || (liveRequest && !liveRequest.enabled)) {
            if (live && remote && remote.message) status(remote.message);
            live = null;
            return;
        }
        if (!live || live.epoch !== remote.epoch) {
            var previous = live && live.epoch === remote.rebase_from ? live : null;
            var acknowledged = previous && previous.remote.channels || {};
            live = {
                epoch: remote.epoch, key: key, host: host, clock: null, cursor: {seq: -1}, range: {seq: -1},
                nativeCursor: previous && (previous.cursor.seq < 0 ||
                    acknowledged.cursor && previous.cursor.seq <= acknowledged.cursor.ack) ?
                    previous.nativeCursor : undefined,
                nativeRange: previous && (previous.range.seq < 0 ||
                    acknowledged.range && previous.range.seq <= acknowledged.range.ack) ?
                    previous.nativeRange : undefined,
                markers: previous ? previous.markers : {}, ops: previous ? previous.ops : {},
                placements: previous ? previous.placements : {}, markerSeq: -1, sentMarkers: -1, sentInput: -1,
                markerPoll: 0, seen: {cursor: 0, range: 0, markers: 0}, palette: palette(), dirty: true,
                contentVersion: 0, projectRevision: app.project.revision, nextPreview: 0
            };
        }
        live.host = host;
        live.remote = remote;
        var initial = !live.clock;
        var clock = {duration: comp.duration, frame_duration: comp.frameDuration,
            display_start: comp.displayStartTime, display_frame: displayFrameOrigin(comp)};
        var offsetChanged = !initial && !sameTime(clock.display_start, live.clock.display_start);
        var dirty = initial || offsetChanged || clock.duration !== live.clock.duration ||
            clock.frame_duration !== live.clock.frame_duration || clock.display_frame !== live.clock.display_frame;
        live.clock = clock;
        var alignment = remote.alignment || defaultAlignment;
        live.markerStart = alignment.enabled ? (alignment.ae_frame - clock.display_frame) * clock.frame_duration : -Infinity;
        observeLiveCursor(live, comp.time + clock.display_start);
        var syncTimeline = previewMode("timeline");
        var resumed = syncTimeline && !live.timelineEnabled;
        if (syncTimeline !== live.timelineEnabled) dirty = true;
        live.timelineEnabled = syncTimeline;
        var canApplyTimeline = syncTimeline && (!remote.previews || remote.previews.timeline !== false);
        var channels = remote.channels || {};
        var markerChannel = channels.markers;
        if (syncTimeline) {
            var span = [comp.workAreaStart + clock.display_start, comp.workAreaStart + comp.workAreaDuration + clock.display_start];
            if (!live.nativeRange || !sameTime(span[0], live.nativeRange[0]) || !sameTime(span[1], live.nativeRange[1])) {
                live.range = {seq: live.range.seq + 1, value: span};
                live.nativeRange = span;
                dirty = true;
            }
            if (canApplyTimeline && markerChannel) {
                for (var uid in live.ops) {
                    if (live.ops.hasOwnProperty(uid) && live.ops[uid].seq <= markerChannel.ack) delete live.ops[uid];
                }
            }
            var markerOffsetChanged = live.markerOffset !== undefined && !sameTime(clock.display_start, live.markerOffset);
            if (resumed || markerOffsetChanged || seconds() > live.markerPoll ||
                (canApplyTimeline && markerChannel && markerChannel.revision > live.seen.markers)) {
                captureMarkerChanges(live, comp, live.markerSeq < 0, markerOffsetChanged);
                live.markerOffset = clock.display_start;
            }
        }
        if (dirty) live.dirty = true;
        writeLiveSample(live, dirty);
        applyLiveTiming(comp, live, channels, canApplyTimeline);
        if (canApplyTimeline && markerChannel && markerChannel.revision > live.seen.markers && markerChannel.ack >= live.markerSeq) {
            var packet = read(directory, "live-markers-out.json");
            if (packet && packet.epoch === live.epoch && packet.revision === markerChannel.revision) {
                applyLiveMarkers(comp, live, packet);
                live.seen.markers = packet.revision;
            }
        }
    }

    function toggleLive() {
        if (liveRequest) throw new Error("Дождись ответа Blender.");
        var comp = activeComp();
        if (!comp) throw new Error("Открой композицию в After Effects.");
        blender = endpoints();
        if (!live && (blender.length !== 1 || blender[0].live !== LIVE_VERSION)) {
            throw new Error("Открой обновлённое дополнение " + TITLE + " в Blender.");
        }
        var host = live ? live.host : blender[0], key = compKey(comp);
        var command = { enabled: !live, token: id(), time: seconds(), blender: host.id,
            scene: host.scene, comp: key };
        liveRequest = command;
        liveRequestSent = false;
        refresh();
    }

    function completePng(source) {
        var length = source.exists ? source.length : 0;
        if (length < 45) return false;
        source.encoding = "BINARY";
        if (!source.open("r")) return false;
        try {
            if (!source.seek(length - 12, 0)) return false;
            return source.read(12) === String.fromCharCode(0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130);
        } finally { source.close(); }
    }

    function lastFrame(comp) {
        return Math.max(0, Math.round(comp.duration / comp.frameDuration) - 1);
    }

    function clampFrame(comp, frame) {
        return Math.max(0, Math.min(lastFrame(comp), Math.round(frame)));
    }

    function liveFrameAt(comp) {
        var duration = comp.frameDuration;
        var frame = clampFrame(comp, comp.time / duration);
        return { time: frame * duration, number: frame + displayFrameOrigin(comp),
            key: [frame, duration, comp.width, comp.height, comp.pixelAspect, live.contentVersion].join("/") };
    }

    function observeCompositionChanges() {
        if (live && live.projectRevision !== app.project.revision) {
            live.projectRevision = app.project.revision;
            live.contentVersion += 1;
        }
    }

    function livePreviewAvailable(comp) {
        return comp && live && live.remote.ready && live.host.live_ref === 1 && previewMode("ae");
    }

    function finishLiveCapture(comp) {
        if (!liveCapture) return;
        var capture = liveCapture;
        var failed = capture.ticket && capture.ticket._hasException === true;
        if (capture.ticket && capture.ticket._isReady === false && !failed) return;
        if (!capture.settledAt) capture.settledAt = seconds();
        if (!failed && !completePng(capture.png)) {
            if (seconds() - capture.settledAt < 5) return;
            failed = true;
        }
        var paired = livePreviewAvailable(comp) && live.epoch === capture.epoch;
        var currentKey = paired ? liveFrameAt(comp).key : null;
        // A completed frame can still be useful while the cursor is moving.
        // Keep the displayed frame if the cursor has already returned to it.
        var improvesPreview = paired &&
            (currentKey !== live.previewKey || currentKey === capture.frame.key);
        if (improvesPreview && !failed) {
            if (!write(capture.directory, "preview.json", {
                epoch: capture.epoch, revision: capture.revision,
                ae_time: capture.frame.time, ae_frame: capture.frame.number
            }, true)) return;
            live.previewKey = capture.frame.key;
            liveCapture = null;
            var stale = capture.directory.getFiles("frame-*.png");
            for (var index = 0; index < stale.length; index += 1) {
                var previous = stale[index];
                if (previous instanceof File && previous.name !== capture.png.name &&
                    /^frame-[0-9]+\.png$/.test(previous.name)) previous.remove();
            }
        } else {
            if (capture.png.exists) capture.png.remove();
            if (paired && failed && currentKey === capture.frame.key) {
                live.previewKey = capture.frame.key;
                status("After Effects не подготовил живой референс для этого кадра.");
            }
        }
        liveCapture = null;
    }

    function startLiveCapture(comp) {
        if (!livePreviewAvailable(comp)) {
            if (live) live.previewKey = null;
            return;
        }
        if (liveCapture || pending) return;
        var frame = liveFrameAt(comp);
        var now = seconds();
        if (live.previewKey === frame.key && now < live.nextPreview) return;
        live.nextPreview = now + LIVE_STATIONARY_REFRESH;
        if (typeof comp.saveFrameToPng !== "function") {
            if (live.previewKey !== frame.key) status("Быстрый экспорт PNG недоступен в этой версии After Effects.");
            live.previewKey = frame.key;
            return;
        }
        var directory = ensure(folder(ensure(folder(endpoint, "live")), live.epoch));
        var revision = ++liveFrameSerial;
        var png = file(directory, "frame-" + revision + ".png");
        try {
            var ticket = comp.saveFrameToPng(frame.time, png);
            liveCapture = { epoch: live.epoch, revision: revision, frame: frame, png: png,
                directory: directory, ticket: ticket, settledAt: 0 };
        } catch (error) {
            live.previewKey = frame.key;
            live.nextPreview = now + 0.75;
            if (png.exists) png.remove();
            status("Живой референс: " + errorText(error));
        }
    }

    function refreshScrub(comp) {
        if (!ui) return;
        ui.scrub.enabled = Boolean(comp && lastFrame(comp) > 0);
        if (!comp) {
            if (ui.scrubLabel.text !== "Перемотка · открой композицию") {
                ui.scrubLabel.text = "Перемотка · открой композицию";
            }
            return;
        }
        var maximum = Math.max(1, lastFrame(comp));
        var frame = clampFrame(comp, comp.time / comp.frameDuration);
        var label = "Перемотка · кадр " + (frame + displayFrameOrigin(comp));
        if (ui.scrub.maxvalue !== maximum) ui.scrub.maxvalue = maximum;
        if (Math.round(ui.scrub.value) !== frame) ui.scrub.value = frame;
        if (ui.scrubLabel.text !== label) ui.scrubLabel.text = label;
    }

    function seekLiveFrame(index) {
        if (running || !isFinite(index)) return;
        var comp = activeComp();
        if (!comp) return;
        running = true;
        try {
            var time = clampFrame(comp, index) * comp.frameDuration;
            if (!sameTime(comp.time, time)) comp.time = time;
            if (live && live.remote.ready && !liveRequest && compKey(comp) === live.key) {
                if (live.clock.duration === comp.duration && live.clock.frame_duration === comp.frameDuration &&
                    sameTime(live.clock.display_start, comp.displayStartTime)) {
                    observeLiveCursor(live, comp.time + live.clock.display_start);
                    writeLiveSample(live, false);
                }
                announce(comp, live.key, seconds());
                observeCompositionChanges();
                finishLiveCapture(comp);
                startLiveCapture(comp);
            }
            refreshScrub(comp);
        } catch (error) { status(errorText(error)); }
        finally { running = false; }
    }

    function finish(job, result) {
        write(job, "done.json", result);
        doneJobs[job.name] = true;
        if (pending && pending.job.name === job.name) pending = null;
        status(result.ok ? result.message : result.error);
        refresh();
    }
    function dispatchRequest(job, comp, request) {
        if (request.action === "reference") {
            var png = file(job, "ae-frame.png");
            if (typeof comp.saveFrameToPng !== "function") {
                throw new Error("Эта версия After Effects не поддерживает быстрый экспорт кадра.");
            }
            var render = comp.saveFrameToPng(request.comp.time, png);
            if (render && typeof render.wait === "function") render.wait();
            if (!png.exists || !png.length) throw new Error("After Effects не записал PNG.");
        }
        request.prepared = seconds();
        write(job, "request.json", request);
        pending = { job: job, comp: comp, request: request, since: seconds() };
        status("Команда передана в Blender…");
        refresh();
    }
    function begin(job, launch) {
        try {
            if (launch.version !== 1 || launch.ae !== sessionId || launch.id !== job.name ||
                !/^(?:sync|reference|still|viewport|draft|render)$/.test(launch.action)) {
                throw new Error("Команда несовместима с этой версией моста.");
            }
            var comp = activeComp();
            if (!comp) throw new Error("Открой композицию в After Effects.");
            var request = snapshot(launch, comp);
            if (launch.action === "reference") {
                status("After Effects готовит референс…");
                if (liveCapture) {
                    pending = { job: job, comp: comp, request: request, waitingForCapture: true };
                    refresh();
                    return;
                }
            }
            dispatchRequest(job, comp, request);
        } catch (error) {
            finish(job, { ok: false, error: errorText(error) });
        }
    }

    function bridgeMediaTag(action) {
        return "[AE Blender Bridge " + action + " v1]";
    }

    function taggedLayer(comp, tag) {
        for (var index = 1; index <= comp.numLayers; index += 1) {
            var candidate = comp.layer(index);
            if (candidate instanceof AVLayer && candidate.comment === tag) return candidate;
        }
        return null;
    }

    function mediaFolder() {
        var project = app.project;
        for (var index = 1; index <= project.numItems; index += 1) {
            var item = project.item(index);
            if (item instanceof FolderItem && item.name === MEDIA_FOLDER &&
                item.parentFolder.id === project.rootFolder.id) return item;
        }
        return project.items.addFolder(MEDIA_FOLDER);
    }

    function organizeMedia(comp) {
        if (!comp || (options.silent && options.getComp)) return;
        var project = app.project;
        var identity = project.file ? project.file.fsName : comp.id;
        if (identity === lastMediaProject) return;
        var assets = [];
        for (var index = 1; index <= project.numItems; index += 1) {
            var item = project.item(index);
            if (item instanceof FootageItem && /^\[AE Blender Bridge (?:still|draft|viewport|live-viewport) v1\]$/.test(item.comment)) {
                assets.push(item);
            }
        }
        if (assets.length) {
            var destination = mediaFolder();
            for (var i = 0; i < assets.length; i += 1) {
                if (assets[i].parentFolder.id !== destination.id) assets[i].parentFolder = destination;
            }
        }
        lastMediaProject = identity;
    }

    function fitLayer(layer, footage, comp, preserveAspect) {
        var group = layer.property("ADBE Transform Group");
        var anchor = group.property("ADBE Anchor Point");
        var scale = group.property("ADBE Scale");
        if (!anchor.numKeys && !anchor.expressionEnabled) {
            var anchorValue = [footage.width / 2, footage.height / 2];
            if (layer.threeDLayer) anchorValue.push(anchor.value[2]);
            anchor.setValue(anchorValue);
        }
        if (!scale.numKeys && !scale.expressionEnabled) {
            var scaleValue = [100 * comp.width / footage.width, 100 * comp.height / footage.height];
            if (preserveAspect) {
                var fit = Math.min(scaleValue[0] * comp.pixelAspect, scaleValue[1]);
                scaleValue = [fit, fit];
            }
            if (layer.threeDLayer) scaleValue.push(scale.value[2]);
            scale.setValue(scaleValue);
        }
    }

    function hideLiveViewport() {
        var layer = liveViewport.layer;
        try {
            if (layer && layer.comment === bridgeMediaTag("live-viewport") && layer.enabled) layer.enabled = false;
        } catch (_) { liveViewport.layer = null; }
    }

    function showLiveViewport(comp, asset, tag) {
        var layer = taggedLayer(comp, tag);
        var footage = layer && layer.source;
        if (footage instanceof FootageItem && footage.comment === tag && footage.usedIn.length === 1) {
            footage.replace(asset);
        } else {
            footage = app.project.importFile(new ImportOptions(asset));
            try {
                footage.comment = tag;
                footage.name = "Превью Blender · " + comp.name;
                footage.parentFolder = mediaFolder();
                footage.pixelAspect = 1;
                if (layer) layer.replaceSource(footage, false);
                else {
                    layer = comp.layers.add(footage);
                    layer.name = "Blender · живое превью";
                    layer.comment = tag;
                }
            } catch (error) {
                if (footage.usedIn.length === 0) footage.remove();
                throw error;
            }
        }
        var source = footage.mainSource;
        if (source.hasAlpha) {
            if (source.alphaMode !== AlphaMode.STRAIGHT) source.alphaMode = AlphaMode.STRAIGHT;
            if (source.invertAlpha) source.invertAlpha = false;
        }
        // The guide is visible in the AE editor but excluded from PNGs sent back to Blender.
        layer.guideLayer = true;
        layer.startTime = 0;
        layer.inPoint = 0;
        layer.outPoint = comp.duration;
        fitLayer(layer, footage, comp, true);
        layer.enabled = true;
        liveViewport.layer = layer;
    }

    function updateLiveViewport(comp, key, now) {
        var tag = bridgeMediaTag("live-viewport");
        if (liveViewport.key !== key) {
            hideLiveViewport();
            liveViewport = {key: key, layer: comp && taggedLayer(comp, tag), epoch: null, revision: 0, next: 0};
        }
        if (!comp || !live || !live.remote.ready || live.host.viewport !== 1 || !previewMode("blender")) {
            hideLiveViewport();
            return;
        }
        if (liveViewport.epoch !== live.epoch) {
            hideLiveViewport();
            liveViewport.epoch = live.epoch;
            liveViewport.revision = 0;
            liveViewport.next = 0;
        }
        if (now < liveViewport.next) return;
        liveViewport.next = now + 0.05;
        var directory = folder(folder(folder(folder(root, "blender"), live.host.id), "live"), live.epoch);
        var packet = read(directory, "viewport.json");
        if (!packet || packet.epoch !== live.epoch || !(packet.revision > liveViewport.revision)) return;
        if (packet.asset === null) {
            hideLiveViewport();
        } else {
            if (!/^viewport-[01]\.png$/.test(packet.asset)) return;
            var asset = file(directory, packet.asset);
            if (!asset.exists) return;
            showLiveViewport(comp, asset, tag);
        }
        liveViewport.revision = packet.revision;
    }

    function importAsset(job, request, comp, result) {
        var viewport = request.action === "viewport";
        var still = request.action === "still" || viewport ||
            (request.action === "render" && request.render.mode === "current");
        var name = viewport ? "Blender · снимок камеры" : (still ? "Blender · рендер кадра" : "Blender · рендер диапазона");
        var tag = bridgeMediaTag(viewport ? "viewport" : (still ? "still" : "draft"));
        var sequence = !still && result.sequence === true;
        var expected = viewport ? "blender-viewport.png" :
            (still ? "blender-frame.png" : (sequence ? "blender-draft_000001.png" : "blender-draft.mp4"));
        var asset = file(job, expected);
        if (result.asset !== expected || !asset.exists) throw new Error("Файл Blender ещё недоступен.");
        var current = app.project.itemByID(comp.id);
        if (!current || !(current instanceof CompItem) || compKey(comp) !== request.comp.key) {
            throw new Error("Исходная композиция изменилась во время передачи.");
        }
        var start = still ? result.ae_time : result.clip_start;
        var end = still ? Math.min(comp.duration, start + comp.frameDuration) : Math.min(comp.duration, result.clip_end);
        if (!(start >= 0 && end > start)) throw new Error("Превью выходит за текущую длительность композиции.");
        app.beginUndoGroup(name);
        var footage = null;
        var layer = null;
        var oldFootage = null;
        var added = false;
        try {
            var importOptions = new ImportOptions(asset);
            if (sequence) importOptions.sequence = true;
            footage = app.project.importFile(importOptions);
            footage.comment = tag;
            footage.parentFolder = mediaFolder();
            if (viewport) footage.pixelAspect = 1;
            if (!still && Math.abs(footage.frameRate - result.fps) > 0.00001) {
                footage.mainSource.conformFrameRate = result.fps;
            }
            layer = taggedLayer(comp, tag);
            if (!layer) {
                layer = comp.layers.add(footage);
                layer.name = name;
                layer.comment = tag;
                added = true;
            } else {
                oldFootage = layer.source;
                layer.replaceSource(footage, false);
                if (viewport && (layer.name === "Blender · скриншот" || layer.name === "Blender · вид камеры")) {
                    layer.name = name;
                }
            }
            fitLayer(layer, footage, comp, viewport);
            layer.startTime = result.ae_time;
            layer.inPoint = start;
            layer.outPoint = end;
            if (still) {
                comp.time = start;
                if (live && live.key === request.comp.key) live.nativeCursor = comp.time + comp.displayStartTime;
            }
            if (oldFootage && oldFootage.comment === tag && oldFootage.usedIn.length === 0) oldFootage.remove();
        } catch (error) {
            if (added && layer) layer.remove();
            else if (oldFootage && layer && layer.source === footage) layer.replaceSource(oldFootage, false);
            if (footage && footage.usedIn.length === 0) footage.remove();
            throw error;
        } finally { app.endUndoGroup(); }
    }

    function updatePending() {
        var current = pending;
        if (current.waitingForCapture) {
            if (liveCapture) return;
            try { dispatchRequest(current.job, current.comp, current.request); }
            catch (error) { finish(current.job, { ok: false, error: errorText(error) }); }
            return;
        }
        if (current.outcome) {
            finish(current.job, current.outcome);
            return;
        }
        var result = read(current.job, "result.json");
        if (result) {
            if (!result.ok) {
                finish(current.job, result);
                return;
            }
            try {
                var action = current.request.action;
                if (action === "still" || action === "viewport" || action === "draft" || action === "render") {
                    importAsset(current.job, current.request, current.comp, result);
                    result.message = action === "viewport" ? "Снимок Blender в композиции" :
                        (result.asset === "blender-frame.png" ? "Рендер кадра в композиции" : "Рендер диапазона в композиции");
                }
            } catch (error) {
                result = { ok: false, error: errorText(error) };
            }
            current.outcome = result;
            finish(current.job, result);
            return;
        }
        var accepted = read(current.job, "accepted.json");
        if (!accepted && seconds() - current.since > 38) {
            finish(current.job, { ok: false, error: "Blender не принял команду. Проверь активную сцену." });
            return;
        }
        if (accepted && seconds() - accepted.time > 90) {
            var host = read(folder(folder(root, "blender"), current.request.blender), "state.json");
            if (!host || seconds() - host.time > 90) {
                finish(current.job, { ok: false, error: "Соединение с Blender прервалось." });
                return;
            }
        }
        var progress = read(current.job, "progress.json");
        if (progress) status(progress.message);
    }
    function incoming() {
        var list = directories(jobs);
        for (var i = 0; i < list.length; i += 1) {
            var job = list[i];
            if (doneJobs[job.name]) continue;
            if (file(job, "done.json").exists) { doneJobs[job.name] = true; continue; }
            var launch = read(job, "launch.json");
            if (!launch) continue;
            if (Math.abs(seconds() - launch.time) > 35) {
                finish(job, { ok: false, error: "Команда устарела. Отправь её снова." });
                continue;
            }
            begin(job, launch);
            return;
        }
    }
    function announce(comp, key, now) {
        if (now - lastHeartbeat <= 0.85 && key === previousCompKey) return;
        if (write(endpoint, "state.json", {
            version: 1, id: sessionId, time: now, name: comp ? comp.name : "",
            comp: key, live: LIVE_VERSION, viewport: 1, previews: 1, render_range: 1, alignment: 2
        }, true)) {
            blender = endpoints();
            previousCompKey = key;
            lastHeartbeat = now;
            refresh();
        }
    }

    function sceneLayerDescription(layer, time) {
        var row = {id: layer.id, name: layer.name};
        if (typeof CameraLayer !== "undefined" && layer instanceof CameraLayer) {
            row.kind = "camera";
            return row;
        }
        if (typeof ParametricMeshType !== "undefined" && layer.parametricMeshOptions) {
            var names = ["Cube", "Sphere", "Plane", "Cylinder", "Cone", "Torus"];
            var fields = [["Width", "Height", "Depth"], ["Radius", "Sides"], ["Width", "Length"],
                ["Radius", "Height", "Sides", "TopCap", "BottomCap"],
                ["TopRadius", "BottomRadius", "Height", "Sides", "TopCap", "BottomCap"],
                ["RingRadius", "PipeRadius", "RingSides", "PipeSides"]];
            for (var index = 0; index < names.length; index += 1) {
                var name = names[index];
                if (layer.parametricMeshType !== ParametricMeshType[name.toUpperCase()]) continue;
                var group = layer.parametricMeshOptions;
                row.kind = name.toLowerCase();
                row.parameters = [];
                for (var field = 0; field < fields[index].length; field += 1) {
                    row.parameters.push(group.property("ADBE " + name + fields[index][field] + "Strm").valueAtTime(time, false));
                }
                return row;
            }
        }
        if (typeof ThreeDModelLayer !== "undefined" && layer instanceof ThreeDModelLayer) {
            var file = layer.source && layer.source.file;
            if (!file || !/\.(?:glb|gltf|obj|fbx)$/i.test(file.name)) return null;
            var bounds = layer.sourceRectAtTime(time, false);
            row.kind = "model";
            row.path = file.fsName;
            row.rect = [bounds.left, bounds.top, bounds.width, bounds.height];
            return row;
        }
        if (layer.threeDLayer && layer.nullLayer) {
            row.kind = "empty";
            return row;
        }
        return null;
    }

    function sceneLayerTimes(comp, layer, camera, fps) {
        var groups = [];
        for (var current = layer; current; current = current.parent) {
            groups.push(current.property("ADBE Transform Group"));
        }
        if (camera) groups.push(layer.property("ADBE Camera Options Group"));
        var animated = false;
        for (var i = 0; i < groups.length && !animated; i += 1) {
            var group = groups[i];
            for (var j = 1; group && j <= group.numProperties; j += 1) {
                if (group.property(j).isTimeVarying) { animated = true; break; }
            }
        }
        if (!animated) return [comp.time];
        var first = Math.max(0, layer.inPoint);
        var last = Math.min(comp.duration, layer.outPoint) - comp.frameDuration;
        if (!(last > first)) return [comp.time];
        var step = Math.max(comp.frameDuration, fps > 0 ? 1 / fps : 0);
        var times = [first];
        for (var time = first + step; time + 0.00001 < last; time += step) times.push(time);
        times.push(last);
        return times;
    }

    function sceneLayerSamples(comp, layer, camera, fps) {
        var times = sceneLayerTimes(comp, layer, camera, fps);
        var zoom = camera && layer.property("ADBE Camera Options Group").property("ADBE Camera Zoom");
        var output = [];
        app.beginUndoGroup("Krutoi Bridge · 3D из AE");
        var temporary;
        try {
            temporary = comp.duplicate();
            var helper = temporary.layers.addText("");
            helper.enabled = false;
            helper.moveToEnd();
            var text = helper.property("ADBE Text Properties").property("ADBE Text Document");
            for (var start = 0; start < times.length; start += 64) {
                var batch = times.slice(start, start + 64);
                // World-space point differences preserve the layer scale and its parent transforms.
                text.expression = "var L=thisComp.layer(" + layer.index + ");var ts=" + encode(batch) +
                    ";var result=[];for(var i=0;i<ts.length;i++){var t=ts[i];" +
                    "var p=L.toWorld([0,0,0],t);var x=sub(L.toWorld([1,0,0],t),p);" +
                    "var y=sub(L.toWorld([0,1,0],t),p);var z=sub(L.toWorld([0,0,1],t),p);" +
                    "result.push(p.concat(x,y,z).join(','));}result.join(';');";
                var values = text.valueAtTime(comp.time, false).text.split(";");
                if (text.expressionError) throw new Error(text.expressionError);
                if (values.length !== batch.length) {
                    throw new Error("After Effects не вернул положение слоя " + layer.name + ".");
                }
                for (var index = 0; index < batch.length; index += 1) {
                    var components = values[index].split(",");
                    if (components.length !== 12) throw new Error("Неполные 3D-координаты слоя " + layer.name + ".");
                    var sample = [batch[index]];
                    for (var col = 0; col < components.length; col += 1) {
                        var value = Number(components[col]);
                        if (!isFinite(value)) throw new Error("Не удалось вычислить 3D-координаты слоя " + layer.name + ".");
                        sample.push(value);
                    }
                    if (camera) sample.push(zoom.valueAtTime(batch[index], false));
                    output.push(sample);
                }
            }
        } finally {
            try { if (temporary) temporary.remove(); } finally { app.endUndoGroup(); }
        }
        return output;
    }

    function updateScene3D(comp, now) {
        if (!comp || !live || !live.remote.ready || live.host.scene_3d !== 1 ||
            !previewMode("scene3d") || liveCapture || pending) return;
        var state = live.scene3d;
        if (!state) state = live.scene3d = {next: 0, revision: 0, layers: [], known: {}, retryAt: {}, dirty: false};
        if (now < state.next) return;
        state.next = now + 0.25;
        if (!state.dirty) {
            for (var index = 1; index <= comp.numLayers; index += 1) {
                var layer = comp.layer(index);
                var layerKey = "layer-" + layer.id;
                if (state.known[layerKey] || now < state.retryAt[layerKey]) continue;
                var row = null;
                try {
                    row = sceneLayerDescription(layer, comp.time);
                    if (!row) continue;
                    row.samples = sceneLayerSamples(comp, layer, row.kind === "camera", live.host.fps);
                    state.layers.push(row);
                    state.dirty = true;
                    state.known[layerKey] = true;
                    delete state.retryAt[layerKey];
                } catch (error) {
                    state.retryAt[layerKey] = now + 5;
                    status("3D из AE · " + errorText(error));
                }
                break;
            }
        }
        if (!state.dirty) return;
        var directory = ensure(folder(ensure(folder(endpoint, "live")), live.epoch));
        if (write(directory, "scene-3d.json", {version: 1, epoch: live.epoch, comp: live.key,
            name: comp.name, width: comp.width, height: comp.height, display_start: comp.displayStartTime,
            revision: state.revision + 1, layers: state.layers}, true)) {
            state.revision += 1;
            state.dirty = false;
        }
    }

    function tick() {
        if (running) return;
        running = true;
        try {
            var now = seconds(), comp = activeComp(), key = comp ? compKey(comp) : "";
            announce(comp, key, now);
            var wasLive = live, wasRequested = liveRequest;
            if (liveRequest && !liveRequestSent) {
                liveRequestSent = write(endpoint, "live-toggle.json", liveRequest, true);
            }
            exchangeLive(comp, key);
            updatePreviewOptions(comp, key, now);
            updateAlignment(comp, key, now);
            if (wasLive !== live || wasRequested !== liveRequest) refresh();
            refreshRegion(comp);
            refreshScrub(comp);
            observeCompositionChanges();
            finishLiveCapture(comp);
            if (now - lastJobPoll >= 0.3) {
                lastJobPoll = now;
                if (pending) updatePending();
                else incoming();
            }
            var beforeScene = app.project.revision;
            updateScene3D(comp, now);
            if (live && live.projectRevision === beforeScene) live.projectRevision = app.project.revision;
            startLiveCapture(comp);
            var beforeGuide = app.project.revision;
            updateLiveViewport(comp, key, now);
            organizeMedia(comp);
            // The bridge's guide and Project-folder housekeeping do not affect exported pixels.
            if (live && live.projectRevision === beforeGuide) live.projectRevision = app.project.revision;
        } catch (error) { status(errorText(error)); }
        finally { running = false; }
    }
    function launch(action, scale, selection) {
        if (action === "sync" && (live || liveRequest)) throw new Error("Real-time Sync уже включён.");
        if (pending || running) throw new Error("Дождись предыдущего задания.");
        running = true;
        try {
            blender = endpoints();
            if (blender.length !== 1) throw new Error("Нужна одна активная сцена с дополнением " + TITLE + ".");
            var host = blender[0];
            if (action === "viewport" && host.viewport !== 1) {
                throw new Error("Открой обновлённый Blender с поддержкой снимков вьюпорта.");
            }
            if (action === "render" && host.render_range !== 1) {
                throw new Error("Обнови дополнение Krutoi Bridge в Blender.");
            }
            var render = action === "render" ? renderSelection(selection) : null;
            var job = ensure(folder(jobs, id()));
            var command = {
                version: 1, id: job.name, ae: sessionId, blender: host.id, scene: host.scene,
                action: action, scale: Number(scale), time: seconds()
            };
            if (render) command.render = render;
            write(job, "launch.json", command);
            begin(job, command);
            return job.fsName;
        } finally {
            running = false;
        }
    }
    function stop() {
        if (task) app.cancelTask(task);
        task = 0;
        pollDelay = 0;
        hideLiveViewport();
        if (liveCapture && (!liveCapture.ticket || liveCapture.ticket._isReady === true) &&
            liveCapture.png.exists) liveCapture.png.remove();
        if (endpoint) {
            var state = file(endpoint, "state.json");
            if (state.exists) state.remove();
        }
    }

    function scheduleTick() {
        var delay = live || liveRequest || liveCapture ? LIVE_POLL_MS : IDLE_POLL_MS;
        if (delay === pollDelay) return;
        if (task) app.cancelTask(task);
        task = app.scheduleTask("$.global[" + encode(GLOBAL) + "].scheduledTick()", delay, true);
        pollDelay = delay;
    }

    function scheduledTick() {
        if (!task) return;
        tick();
        if (task) scheduleTick();
    }

    function build(panel) {
        panel.orientation = "column";
        panel.alignChildren = ["fill", "top"];
        panel.spacing = 7;
        panel.margins = 12;
        panel.minimumSize.width = 245;
        var connection = panel.add("statictext", undefined, "Ожидаю Blender…", { truncate: "end" });
        var region = panel.add("statictext", undefined, "Work Area · открой композицию");
        var line = panel.add("statictext", undefined, message, {multiline: true});
        line.preferredSize = [270, 34];
        var tabs = panel.add("tabbedpanel");
        tabs.alignChildren = ["fill", "fill"];
        var realtime = tabs.add("tab", undefined, "Реалтайм");
        realtime.orientation = "column";
        realtime.alignChildren = ["fill", "top"];
        var liveButton = realtime.add("button", undefined, "Real-time Sync");
        liveButton.onClick = function () {
            try { toggleLive(); }
            catch (error) { status(errorText(error)); }
        };
        var previewBoxes = {
            timeline: realtime.add("checkbox", undefined, "Таймлайн и маркеры"),
            ae: realtime.add("checkbox", undefined, "Вид AE → Blender"),
            blender: realtime.add("checkbox", undefined, "Вид Blender → AE"),
            scene3d: realtime.add("checkbox", undefined, "3D и камеры AE → Blender")
        };
        function changePreviewOption() {
            try { setPreviewOption(this.previewName, this.value); }
            catch (error) { status(errorText(error)); }
        }
        for (var index = 0; index < previewNames.length; index += 1) {
            var name = previewNames[index];
            previewBoxes[name].previewName = name;
            previewBoxes[name].onClick = changePreviewOption;
        }
        var manual = tabs.add("tab", undefined, "Рендер");
        manual.orientation = "column";
        manual.alignChildren = ["fill", "top"];
        tabs.selection = realtime;
        var actions = manual.add("group");
        actions.orientation = "column";
        actions.alignChildren = ["fill", "top"];
        var syncButton = actions.add("button", undefined, "Синхронизировать таймлайн");
        syncButton.onClick = function () {
            try { launch("sync", 50); }
            catch (error) { status(errorText(error)); }
        };
        var render = manual.add("panel", undefined, "Рендер · Workbench");
        render.orientation = "column";
        render.alignChildren = ["fill", "top"];
        var modes = ["current", "work_area", "composition", "frames"];
        var mode = render.add("dropdownlist", undefined,
            ["Текущий кадр", "Рабочая область AE", "Вся композиция AE", "Диапазон кадров Blender"]);
        mode.selection = 0;
        var frames = render.add("group");
        frames.add("statictext", undefined, "С");
        var first = frames.add("edittext", undefined, "10");
        first.characters = 6;
        frames.add("statictext", undefined, "по");
        var last = frames.add("edittext", undefined, "100");
        last.characters = 6;
        frames.visible = false;
        mode.onChange = function () {
            frames.visible = mode.selection.index === 3;
            panel.layout.layout(true);
            panel.layout.resize();
        };
        var controls = render.add("group");
        controls.add("statictext", undefined, "Разрешение");
        var scale = controls.add("dropdownlist", undefined, ["25%", "50%", "75%", "100%"]);
        scale.selection = 1;
        var renderButton = render.add("button", undefined, "Рендер Blender → AE");
        renderButton.onClick = function () {
            try {
                launch("render", parseInt(scale.selection.text, 10),
                    {mode: modes[mode.selection.index], first: first.text, last: last.text});
            } catch (error) { status(errorText(error)); }
        };
        var scrubLabel = manual.add("statictext", undefined, "Перемотка · открой композицию");
        var scrub = manual.add("slider", undefined, 0, 0, 1);
        scrub.enabled = false;
        scrub.onChanging = scrub.onChange = function () { seekLiveFrame(this.value); };

        var alignmentTab = tabs.add("tab", undefined, "Стартовый кадр");
        alignmentTab.orientation = "column";
        alignmentTab.alignChildren = ["fill", "top"];
        var alignment = {controls: alignmentTab};
        var aeFrame = alignmentTab.add("group");
        aeFrame.add("statictext", undefined, "Начальный кадр After Effects");
        alignment.ae = aeFrame.add("edittext", undefined, "0");
        alignment.ae.characters = 8;
        var blenderFrame = alignmentTab.add("group");
        blenderFrame.add("statictext", undefined, "Начальный кадр Blender");
        alignment.blender = blenderFrame.add("edittext", undefined, "0");
        alignment.blender.characters = 8;
        alignment.ae.onChange = alignment.blender.onChange = function () {
            try { setAlignment({ae_frame: alignment.ae.text, blender_frame: alignment.blender.text}); }
            catch (error) {
                this.text = this === alignment.ae ? alignment.aeSaved : alignment.blenderSaved;
                status(errorText(error));
            }
        };
        panel.onResizing = panel.onResize = function () { this.layout.resize(); };
        panel.onClose = stop;
        ui = { connection: connection, actions: actions, status: line, region: region, live: liveButton,
            sync: syncButton, scrub: scrub, scrubLabel: scrubLabel,
            render: renderButton, previews: previewBoxes, alignment: alignment };
        panel.layout.layout(true);
        return panel;
    }

    try {
        ensure(root);
        endpoint = ensure(folder(ensure(folder(root, "ae")), sessionId));
        jobs = ensure(folder(endpoint, "jobs"));
        $.global[GLOBAL] = { tick: tick, scheduledTick: scheduledTick, stop: stop,
            launch: launch, toggleLive: toggleLive, endpoint: endpoint.fsName };
        if (options.silent) $.global[GLOBAL].inspect = function () {
            return {message: message, live: !!live, channels: live ? live.seen : null, peers: blender.length};
        };
        if (options.silent) $.global[GLOBAL].seekLiveFrame = seekLiveFrame;
        if (options.silent) $.global[GLOBAL].setPreviewOption = setPreviewOption;
        if (options.silent) $.global[GLOBAL].setAlignment = setAlignment;
        var window = options.silent ? null : build(
            thisObject instanceof Panel ? thisObject : new Window("palette", TITLE, undefined, { resizeable: true })
        );
        tick();
        if (!options.manual) scheduleTick();
        if (window instanceof Window) { window.center(); window.show(); }
    } catch (error) {
        stop();
        if (options.silent) throw error;
        alert(TITLE + "\n" + errorText(error));
    }
})(this);
