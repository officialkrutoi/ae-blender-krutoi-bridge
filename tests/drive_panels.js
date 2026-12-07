// Exercise the real JSX file protocol with Blender and an emulated AE scripting DOM.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");

const exchange = path.resolve(process.argv[2]);
const plate = path.resolve(process.argv[3]);
const src = fs.readFileSync(path.join(__dirname, "../after-effects/AE Blender Krutoi Bridge.jsx"), "utf8");

class Directory {
    constructor(name) { this.fsName = path.resolve(name); this.name = path.basename(this.fsName); }
    get exists() { return fs.existsSync(this.fsName); }
    create() { fs.mkdirSync(this.fsName); return true; }
    getFiles(mask) {
        return fs.readdirSync(this.fsName, { withFileTypes: true })
            .filter(entry => mask === "*" || entry.name.endsWith(mask.slice(1)))
            .map(entry => new (entry.isDirectory() ? Directory : LocalFile)(path.join(this.fsName, entry.name)));
    }
}
Directory.userData = new Directory(exchange);

class LocalFile {
    constructor(name) { this.fsName = path.resolve(name); this.name = path.basename(this.fsName); }
    get exists() { return fs.existsSync(this.fsName); }
    get length() { return this.exists ? fs.statSync(this.fsName).size : 0; }
    open(mode) { this.mode = mode; this.position = 0; return true; }
    close() { return true; }
    write(body) { fs.writeFileSync(this.fsName, body); return true; }
    seek(position, mode) {
        if (mode !== 0 || position < 0 || position > this.length) return false;
        this.position = position;
        return true;
    }
    read(length) {
        if (this.encoding !== "BINARY") return fs.readFileSync(this.fsName, "utf8").slice(0, length);
        const bytes = fs.readFileSync(this.fsName).subarray(this.position, this.position + length);
        this.position += bytes.length;
        return bytes.toString("latin1");
    }
    rename(name) {
        try { fs.renameSync(this.fsName, path.join(path.dirname(this.fsName), name)); return true; }
        catch (error) { if (["EBUSY", "EPERM"].includes(error.code)) return false; throw error; }
    }
    remove() {
        try { fs.unlinkSync(this.fsName); return true; }
        catch (error) { if (["EBUSY", "EPERM", "ENOENT"].includes(error.code)) return false; throw error; }
    }
}

class TestMarker {
    constructor(comment, label = 0, duration = 0) {
        this.comment = comment;
        this.label = label;
        this.duration = duration;
    }
}

class CompositionMarkers {
    constructor() { this.keys = []; }
    get numKeys() { return this.keys.length; }
    keyTime(index) { return this.keys[index - 1].time; }
    keyValue(index) { return Object.assign(new TestMarker(""), this.keys[index - 1].value); }
    removeKey(index) { this.keys.splice(index - 1, 1); }
    setValueAtTime(time, value) {
        const index = this.keys.findIndex(key => Math.abs(key.time - time) < 1e-8);
        const key = { time, value };
        if (index < 0) this.keys.push(key);
        else this.keys[index] = key;
        this.keys.sort((a, b) => a.time - b.time);
    }
    find(name) { return this.keys.find(key => key.value.comment === name); }
}

class Composition {
    constructor() {
        this.id = 1;
        this.name = "AE Mock";
        this.time = 6;
        this.duration = 8;
        this.frameDuration = 1 / 60;
        this.displayStartTime = 0;
        this._workAreaStart = 5;
        this.workAreaDuration = 2;
        this.width = 640;
        this.height = 360;
        this.pixelAspect = 1;
        this.activeCaptures = 0;
        this.maxActiveCaptures = 0;
        const times = [4, 5, 6, 6 + 1 / 60, 7];
        this.markerProperty = new CompositionMarkers();
        times.forEach((time, index) => this.markerProperty.setValueAtTime(
            time, new TestMarker("Метка " + (index + 1), index + 1, 0.1)));
        this.stack = [];
        this.layers = { add: footage => {
            const layer = new AVLayer(footage, this.stack);
            this.stack.unshift(layer);
            return layer;
        } };
    }
    get numLayers() { return this.stack.length; }
    get workAreaStart() { return this._workAreaStart; }
    set workAreaStart(value) {
        this._workAreaStart = Math.min(value, this._workAreaStart + this.workAreaDuration - this.frameDuration);
    }
    layer(index) { return this.stack[index - 1]; }
    saveFrameToPng(_time, destination) {
        const ticket = { _isReady: false, _hasException: false };
        const pixels = this.previewPlate || plate;
        this.activeCaptures += 1;
        this.maxActiveCaptures = Math.max(this.maxActiveCaptures, this.activeCaptures);
        ticket.wait = () => {
            if (ticket._isReady) return;
            fs.copyFileSync(pixels, destination.fsName);
            ticket._isReady = true;
            this.activeCaptures -= 1;
        };
        setTimeout(ticket.wait, 200);
        return ticket;
    }
}

class AVLayer {
    constructor(source, stack) {
        this.source = source;
        this.stack = stack;
        this.source.usedIn.push(this);
        this._inPoint = 0;
        this.outPoint = 8;
        this.anchor = { setValue: value => { this.anchor.value = value; } };
        this.scale = { setValue: value => { this.scale.value = value; } };
    }
    get inPoint() { return this._inPoint; }
    set inPoint(value) { this.outPoint += value - this._inPoint; this._inPoint = value; }
    property() { return { property: name => name === "ADBE Anchor Point" ? this.anchor : this.scale }; }
    replaceSource(footage) { this.source.usedIn = []; this.source = footage; this.source.usedIn = [this]; }
    remove() { this.stack.splice(this.stack.indexOf(this), 1); this.source.usedIn = []; }
}

const comp = new Composition();
const items = [];
class FolderItem {
    constructor(name, parentFolder) {
        this.name = name;
        this.parentFolder = parentFolder;
        this.id = items.length + 1;
    }
}
const rootFolder = new FolderItem("Root", null);
const AlphaMode = { IGNORE: 1, STRAIGHT: 2 };
class FootageItem {
    constructor(file, sequence) {
        this.usedIn = [];
        this.mainSource = { hasAlpha: false, alphaMode: AlphaMode.IGNORE, invertAlpha: false };
        this.replacements = 0;
        this.parentFolder = rootFolder;
        this.readFile(file, sequence);
    }
    readFile(file, sequence) {
        assert.ok(file.exists);
        this.file = file;
        if (file.name === "blender-viewport.png" || /^viewport-[01]\.png$/.test(file.name)) {
            const png = fs.readFileSync(file.fsName);
            this.width = png.readUInt32BE(16);
            this.height = png.readUInt32BE(20);
            this.mainSource.hasAlpha = png[25] === 4 || png[25] === 6;
        } else {
            this.width = 320;
            this.height = 180;
        }
        this.frameRate = file.name.endsWith(".mp4") || sequence ? 24 : 0;
    }
    replace(file) {
        this.readFile(file, false);
        this.replacements += 1;
    }
    remove() { items.splice(items.indexOf(this), 1); }
}
const project = {
    file: new LocalFile(path.join(exchange, "fixture.aep")),
    activeItem: comp,
    revision: 1,
    rootFolder,
    get numItems() { return items.length; },
    item: index => items[index - 1],
    items: { addFolder: name => {
        const folder = new FolderItem(name, rootFolder);
        folder.id += 1;
        items.push(folder);
        return folder;
    } },
    itemByID: () => comp,
    importFile: ({ file, sequence }) => {
        const footage = new FootageItem(file, sequence);
        items.push(footage);
        return footage;
    }
};

const legacyAsset = new FootageItem(new LocalFile(plate), false);
legacyAsset.comment = "[AE Blender Bridge still v1]";
items.push(legacyAsset);
const env = {
    app: { project, version: "26.3x87", beginUndoGroup() {}, endUndoGroup() {} },
    Folder: Directory, File: LocalFile, CompItem: Composition, AVLayer, FolderItem, FootageItem, AlphaMode,
    ImportOptions: class { constructor(file) { this.file = file; } },
    MarkerValue: TestMarker,
    Window: class {}, __AEBlenderBridgeOptions: { root: exchange, silent: true, manual: true }
};
env.$ = { global: env, getenv: () => "" };
vm.runInNewContext(src, env, { filename: "AE Blender Krutoi Bridge.jsx" });
const panel = env.__AEBlenderBridge;
const pause = delay => new Promise(resolve => setTimeout(resolve, delay));

async function wait(read, seconds = 30) {
    for (let until = Date.now() + seconds * 1000; Date.now() < until;) {
        panel.tick();
        const value = read();
        if (value) return value;
        await pause(250);
    }
    throw new Error("Timed out waiting for the fixture");
}

function readJSON(file) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

async function outgoing(action, selection) {
    const job = panel.launch(action, 50, selection);
    const result = await wait(() => readJSON(path.join(job, "done.json")));
    assert.ok(result.ok, JSON.stringify(result));
    console.log("AE → Blender", action, result.message);
    return result;
}

(async () => {
    assert.equal(legacyAsset.parentFolder.name, "Krutoi Bridge Media");
    const hosts = path.join(exchange, "blender");
    await wait(() => fs.existsSync(hosts) && fs.readdirSync(hosts).some(id => {
        const state = readJSON(path.join(hosts, id, "state.json"));
        return state && Math.abs(Date.now() / 1000 - state.time) < 10;
    }));
    comp.time = 0;
    comp.workAreaStart = 0;
    comp.workAreaDuration = 2;
    const zero = await outgoing("sync");
    assert.deepEqual([zero.first, zero.last], [0, 47]);
    await wait(() => {
        const state = readJSON(path.join(exchange, "blender-test-state.json"));
        return state && state.preview[0] && state.preview[1] === 0 && state.frame === 0;
    });
    comp.time = 6;
    comp.workAreaDuration = 7;
    comp.workAreaStart = 5;
    comp.workAreaDuration = 2;
    await outgoing("sync");
    const sent = path.join(exchange, "start-from-blender.json");
    fs.writeFileSync(sent, JSON.stringify({ action: "reference" }));
    await wait(() => {
        const state = readJSON(path.join(exchange, "blender-test-state.json"));
        const jobs = path.join(panel.endpoint, "jobs");
        return state && state.camera_images.some(image => image[0].endsWith("ae-frame.png")) &&
            fs.readdirSync(jobs).some(job => typeof readJSON(path.join(jobs, job, "done.json"))?.frame === "number");
    });
    console.log("Blender → AE requested the camera reference");
    await outgoing("render", { mode: "current" });
    assert.equal(comp.stack.length, 1);
    assert.equal(comp.stack[0].inPoint, 6);
    assert.ok(Math.abs(comp.stack[0].outPoint - 6 - 1 / 60) < 1e-8);
    const layer = comp.stack[0];
    await outgoing("still");
    assert.equal(comp.stack.length, 1);
    assert.strictEqual(comp.stack[0], layer);
    await outgoing("draft");
    assert.equal(comp.stack.length, 2);
    assert.deepEqual([comp.stack[0].startTime, comp.stack[0].inPoint, comp.stack[0].outPoint], [5, 5, 7]);
    comp.displayStartTime = -5;
    comp.workAreaStart = 4.9;
    comp.workAreaDuration = 0.2;
    const early = await outgoing("draft");
    assert.equal(early.sequence, true);
    assert.equal(comp.stack.length, 2);
    assert.equal(comp.stack[0].inPoint, 4.9);
    assert.ok(Math.abs(comp.stack[0].outPoint - 5.1) < 1e-8);
    comp.displayStartTime = 0;
    const clip = await outgoing("render", { mode: "frames", first: 144, last: 147 });
    assert.ok(Math.abs(clip.clip_start - 6) < 1e-8 && Math.abs(clip.clip_end - 148 / 24) < 1e-8);
    assert.equal(comp.stack.length, 2);
    comp.workAreaStart = 0;
    comp.workAreaDuration = 0.2;
    comp.duration = 0.25;
    comp.time = 0;
    const entire = await outgoing("render", { mode: "composition" });
    assert.equal(entire.clip_start, 0);
    assert.equal(entire.clip_end, 0.25);
    assert.equal(comp.stack.length, 2);
    comp.duration = 8;
    comp.time = 6;
    if (process.env.AEB_TEST_VIEWPORT) {
        comp.displayStartTime = 0;
        const screenshot = await outgoing("viewport");
        assert.equal(screenshot.asset, "blender-viewport.png");
        const cameraLayer = comp.stack.find(layer => layer.name === "Blender · снимок камеры");
        assert.ok(cameraLayer);
        assert.equal(cameraLayer.source.pixelAspect, 1);
        assert.equal(cameraLayer.scale.value[0], cameraLayer.scale.value[1]);
        assert.ok(Math.abs(cameraLayer.outPoint - cameraLayer.inPoint - 1 / 60) < 1e-8);
        const initialViewport = cameraLayer.source;
        fs.writeFileSync(sent, JSON.stringify({ action: "viewport" }));
        await wait(() => {
            const viewportLayer = comp.stack.find(layer => layer.name === "Blender · снимок камеры");
            return viewportLayer === cameraLayer && viewportLayer.source !== initialViewport;
        });
        assert.ok(comp.stack.includes(layer), "The Workbench still stays separate");
    }
    comp.displayStartTime = 0;
    comp.duration = 32;
    comp.time = 0;
    comp.workAreaStart = 0;
    comp.workAreaDuration = 2;
    const report = () => readJSON(path.join(exchange, "blender-test-state.json"));
    async function editBlender(edit) {
        const target = path.join(exchange, "edit-live-blender.json");
        fs.writeFileSync(target + ".tmp", JSON.stringify(edit));
        fs.renameSync(target + ".tmp", target);
        await wait(() => !fs.existsSync(target));
    }
    panel.toggleLive();
    await wait(() => report()?.live && report().region_summary === "48 кадр. · 00:02.000");
    assert.equal(report().previews.timeline, true, "The timeline option defaults to enabled");
    await wait(() => comp.markerProperty.find("Маркер Blender"));
    const firstPreview = await wait(() => {
        const state = report();
        return state?.preview_revision && state.camera_images.some(image => image[0].endsWith("ae-live-frame.png"))
            ? state : null;
    });
    assert.equal(firstPreview.camera_images.find(image => image[0].endsWith("ae-live-frame.png"))[2], "BACK");
    if (process.env.AEB_TEST_3D) {
        const fixture = JSON.parse(fs.readFileSync(process.env.AEB_TEST_3D, "utf8").replace(/^\uFEFF/, ""));
        const blenderRoot = path.join(exchange, "blender");
        const liveOut = readJSON(path.join(blenderRoot, fs.readdirSync(blenderRoot)[0], "live-out.json"));
        const destination = path.join(panel.endpoint, "live", liveOut.epoch, "scene-3d.json");
        const publish = (revision, layers) => {
            fs.writeFileSync(destination + ".tmp", JSON.stringify({
                ...fixture, epoch: liveOut.epoch, comp: liveOut.comp, revision, layers,
            }));
            fs.renameSync(destination + ".tmp", destination);
        };
        assert.equal(firstPreview.previews.scene3d, true);
        publish(1, fixture.layers.slice(0, 2));
        await wait(() => report()?.scene_3d.length === 2);
        assert.ok(report().scene_3d.some(([name, type]) => name === "AE animated camera" && type === "CAMERA"));
        panel.setPreviewOption("scene3d", false);
        await wait(() => report()?.previews.scene3d === false);
        publish(2, fixture.layers);
        panel.seekLiveFrame(12);
        await wait(() => report()?.frame === 5);
        assert.equal(report().scene_3d.length, 2, "3D imports pause while cursor sync is active");
        panel.setPreviewOption("scene3d", true);
        await wait(() => report()?.scene_3d.length === fixture.layers.length);
        console.log("The live 3D switch controls new imports independently of the cursor");
    }
    const liveFile = firstPreview.camera_images[0][0];
    if (process.env.AEB_TEST_AE_EDIT) {
        const unchangedTime = comp.time;
        const initialPixel = firstPreview.camera_images[0][3];
        comp.previewPlate = process.env.AEB_TEST_AE_EDIT;
        project.revision += 1;
        await wait(() => report()?.camera_images[0][3][1] > 0.9 && report()?.camera_images[0][3][0] < 0.1);
        assert.equal(comp.time, unchangedTime);
        comp.previewPlate = plate;
        await wait(() => JSON.stringify(report()?.camera_images[0][3]) === JSON.stringify(initialPixel));
        assert.equal(comp.time, unchangedTime, "A stationary frame refresh also catches edits without a revision change");
        const fileTime = fs.statSync(liveFile).mtimeMs;
        const revision = report().preview_revision;
        await wait(() => report()?.preview_revision > revision);
        assert.equal(fs.statSync(liveFile).mtimeMs, fileTime, "Identical pixels should not replace the camera image");
        console.log("The reference updates at a fixed AE playhead and skips identical image replacements");
    }
    panel.setPreviewOption("ae", false);
    await wait(() => !report()?.previews.ae && !report()?.live_reference_visible);
    if (process.env.AEB_TEST_VIEWPORT) {
        await editBlender({ previews: { blender: true } });
        const liveLayer = await wait(() => comp.stack.find(layer => layer.guideLayer && layer.enabled));
        const footage = liveLayer.source;
        assert.equal(footage.parentFolder.name, "Krutoi Bridge Media");
        assert.ok(footage.mainSource.hasAlpha, "The viewport PNG has an alpha channel");
        assert.equal(footage.mainSource.alphaMode, AlphaMode.STRAIGHT);
        footage.mainSource.alphaMode = AlphaMode.IGNORE;
        footage.mainSource.invertAlpha = true;
        comp.time = 1;
        await wait(() => footage.replacements > 0);
        assert.strictEqual(liveLayer.source, footage);
        assert.equal(footage.mainSource.alphaMode, AlphaMode.STRAIGHT);
        assert.equal(footage.mainSource.invertAlpha, false);
        const folder = path.dirname(footage.file.fsName);
        assert.ok(fs.readdirSync(folder).filter(name => /^viewport-[01]\.png$/.test(name)).length <= 2);
        panel.setPreviewOption("blender", false);
        await wait(() => !report()?.previews.blender && !liveLayer.enabled);
    }
    await editBlender({ previews: { ae: true } });
    await wait(() => report()?.live_reference_visible);
    assert.ok(items.every(item => !(item instanceof FootageItem) ||
        item.parentFolder.name === "Krutoi Bridge Media"));
    console.log("The live image switches work independently and Blender assets share one folder");
    // A briefly absent heartbeat cannot break an otherwise live pair.
    fs.unlinkSync(path.join(panel.endpoint, "state.json"));
    await pause(1300);
    assert.ok(report().live);
    panel.tick();
    for (const second of [10, 14, 18]) {
        const previous = report().preview_revision;
        comp.time = second;
        await wait(() => report()?.frame === second * 24 && report().preview_revision > previous &&
            report().message === "Референс AE · кадр " + second * 60);
    }
    assert.equal(report().camera_images[0][0], liveFile);
    assert.ok(fs.readdirSync(path.dirname(liveFile)).filter(name => /^frame-\d+\.png$/.test(name)).length <= 1);
    for (const frame of [240, 480, 120, 0]) {
        panel.seekLiveFrame(frame);
        assert.equal(comp.time, frame / 60);
        const target = frame * 24 / 60;
        const deadline = Date.now() + 2000;
        while (report().frame !== target && Date.now() < deadline) await pause(15);
        assert.equal(report().frame, target, "A panel scrub event must reach Blender without an AE timer tick");
    }
    console.log("The panel scrub callback sends forward and reverse cursor changes without AE timer ticks");
    const seenDuringDrag = new Set();
    const started = Date.now();
    const beforeDrag = report().preview_revision;
    for (let frame = 0; Date.now() - started < 1250; frame += 1) {
        comp.time = (360 + frame) / 60;
        panel.tick();
        const view = report();
        if (view?.preview_revision > beforeDrag) seenDuringDrag.add(view.preview_revision);
        await pause(16);
    }
    assert.ok(seenDuringDrag.size >= 2, "Ready frames must arrive before the drag stops");
    const settledFrame = Math.round(comp.time * 60);
    await wait(() => report()?.message === "Референс AE · кадр " + settledFrame);
    assert.equal(comp.maxActiveCaptures, 1, "The preview stays latest-only");
    console.log("Continuous scrub publishes", seenDuringDrag.size, "intermediate frames before the cursor stops");
    const intermediateTimes = new Set();
    const first = 108, last = 216;
    await editBlender({ scrub: [first, last + 1, 2] });
    for (let until = Date.now() + 5000; comp.time !== last / 24 && Date.now() < until;) {
        panel.tick();
        if (comp.time >= first / 24 && comp.time < last / 24) intermediateTimes.add(comp.time);
        await pause(16);
    }
    assert.ok(intermediateTimes.size >= 2, "AE must follow the Blender cursor while it is moving");
    assert.equal(comp.time, last / 24);
    await wait(() => report()?.message === "Референс AE · кадр " + last / 24 * 60);
    console.log("AE follows", intermediateTimes.size, "intermediate Blender cursor positions");
    comp.time = 18 + 1 / 60;
    comp.workAreaDuration = 18;
    comp.workAreaStart = 10;
    comp.workAreaDuration = 8;
    comp.markerProperty.setValueAtTime(14, new TestMarker("Живой AE", 1, 0.5));
    await wait(() => report()?.preview[1] === 240 && report().preview[2] === 431 &&
        report().metadata.some(mark => mark.name === "Живой AE" && mark.frame === 336 && mark.duration === 0.5));
    assert.ok(report().markers.some(mark => mark[0] === "Живой AE" && mark[1] === 336));
    assert.equal(comp.time, 18 + 1 / 60, "A foreign rounded cursor must not echo back");
    await editBlender({
        frame: 336, range: [480, 719], add: [["Живой Blender", 288], ["Сосед", 288]],
        move: [["Живой AE", "AE · Новый", 360]],
    });
    await wait(() => Math.abs(comp.time - 14) < 1e-8 &&
        Math.abs(comp.workAreaStart - 20) < 1e-8 && Math.abs(comp.workAreaDuration - 10) < 1e-8 &&
        comp.markerProperty.find("Живой Blender") && comp.markerProperty.find("Сосед") &&
        comp.markerProperty.find("AE · Новый"));
    assert.equal(comp.markerProperty.find("AE · Новый").time, 15);
    assert.equal(comp.markerProperty.find("AE · Новый").value.label, 1);
    assert.ok(Math.abs(comp.markerProperty.find("Живой Blender").time - 12) < 0.002);
    assert.notEqual(comp.markerProperty.find("Живой Blender").time, comp.markerProperty.find("Сосед").time);
    await editBlender({ remove: ["Сосед"] });
    await wait(() => !comp.markerProperty.find("Сосед"));
    assert.ok(comp.markerProperty.find("Живой Blender"));
    await editBlender({ live: "stop" });
    await wait(() => report() && !report().live);
    comp.time = 19;
    await wait(() => report()?.frame === 336);
    await editBlender({ live: "start" });
    await wait(() => report()?.live && report().frame === 456);
    assert.equal(comp.markerProperty.keys.filter(key => key.value.comment === "Живой Blender").length, 1);
    let activeBlenderView;
    let beforeBlenderView;
    if (process.env.AEB_TEST_VIEWPORT) {
        await editBlender({ previews: { blender: true } });
        activeBlenderView = await wait(() => comp.stack.find(layer => layer.guideLayer && layer.enabled));
        beforeBlenderView = report().viewport_revision;
    }
    panel.setPreviewOption("timeline", false);
    await wait(() => report()?.previews.timeline === false);
    const syncedRange = report().preview;
    const beforeTimelinePause = report().preview_revision;
    comp.workAreaStart = 21;
    comp.workAreaDuration = 7;
    comp.markerProperty.setValueAtTime(17, new TestMarker("Локальный AE", 2, 0));
    panel.seekLiveFrame(1200);
    await wait(() => report()?.frame === 480 && report().preview_revision > beforeTimelinePause);
    assert.deepEqual(report().preview, syncedRange);
    assert.ok(!report().markers.some(mark => mark[0] === "Локальный AE"));
    if (activeBlenderView) {
        await wait(() => report()?.viewport_revision > beforeBlenderView);
        assert.ok(activeBlenderView.enabled, "The Blender view stays live with the timeline option off");
    }
    await editBlender({ frame: 504, range: [120, 239], add: [["Локальный Blender", 180]] });
    await wait(() => comp.time === 21 && report()?.markers.some(mark => mark[0] === "Локальный Blender"));
    assert.equal(comp.workAreaStart, 21);
    assert.equal(comp.workAreaDuration, 7);
    assert.ok(!comp.markerProperty.find("Локальный Blender"));
    assert.deepEqual(report().preview, [true, 120, 239]);
    panel.toggleLive();
    await wait(() => report() && !report().live);
    panel.seekLiveFrame(900);
    assert.equal(comp.time, 15, "Manual scrubbing works with Real-time Sync stopped");
    await editBlender({ live: "start" });
    await wait(() => report()?.live && report().frame === 360);
    assert.deepEqual(report().preview, [true, 120, 239]);
    assert.equal(comp.workAreaStart, 21);
    assert.ok(!comp.markerProperty.find("Локальный Blender"));
    await editBlender({ previews: { timeline: true } });
    await wait(() => report()?.previews.timeline && report().preview[1] === 504 &&
        report().preview[2] === 671 && report().markers.some(mark => mark[0] === "Локальный AE") &&
        comp.markerProperty.find("Локальный Blender"));
    panel.toggleLive();
    await wait(() => report() && !report().live);
    console.log("Live timeline option, independent cursor and references, local scrubbing and marker edits passed");

    comp.duration = 70;
    comp.displayStartTime = 1427 / 60;
    comp.displayStartFrame = 1427;
    comp.workAreaStart = 0;
    comp.workAreaDuration = 5;
    const anchor = (1500 - 1427) / 60;
    comp.time = anchor;
    comp.markerProperty.setValueAtTime(1, new TestMarker("До привязки AE", 2, 0));
    comp.markerProperty.setValueAtTime(anchor, new TestMarker("На старте AE", 4, 0));
    comp.markerProperty.setValueAtTime(anchor + 2, new TestMarker("После старта AE", 2, 0.25));
    const fromAE = {ae_frame: 1500, blender_frame: 0};
    assert.throws(() => panel.setAlignment({ ...fromAE, ae_frame: "1500.5" }));
    panel.setAlignment(fromAE);
    await wait(() => report()?.alignment.ae_frame === 1500);
    const alignedSync = await outgoing("sync");
    assert.deepEqual([alignedSync.first, alignedSync.last], [0, 90]);
    await wait(() => report()?.frame === 0 && report().markers.some(mark => mark[0] === "После старта AE" && mark[1] === 48));
    assert.ok(!report().markers.some(mark => mark[0] === "До привязки AE"));
    await editBlender({ frame: 24 });
    const alignedStill = await outgoing("render", { mode: "current" });
    assert.ok(Math.abs(alignedStill.ae_time - anchor - 1) < 1e-8);

    comp.time = anchor;
    panel.toggleLive();
    await wait(() => report()?.live && report().frame === 0 && report().preview[2] === 90);
    const firstEpoch = report().epoch;
    await editBlender({ alignment: { ...fromAE, blender_frame: 15 } });
    await wait(() => report()?.live && report().epoch !== firstEpoch && report().frame === 15 &&
        report().preview[1] === 15 && report().preview[2] === 105 &&
        report().markers.some(mark => mark[0] === "После старта AE" && mark[1] === 63));
    // Both fields can be committed before Blender has acknowledged the previous change.
    panel.setAlignment({ ...fromAE, ae_frame: 1505 });
    panel.setAlignment(fromAE);
    await wait(() => report()?.live && report().alignment.ae_frame === 1500 &&
        report().frame === 0 && report().preview[1] === 0 && report().preview[2] === 90);
    const alignedEpoch = report().epoch;
    assert.equal(comp.workAreaStart, 0, "Re-aligning preserves an AE-authored work area in AE");
    comp.time = anchor + 0.5;
    comp.workAreaStart = anchor + 0.5;
    comp.workAreaDuration = 3;
    comp.markerProperty.setValueAtTime(anchor + 1.5, new TestMarker("Правка AE", 6, 0.25));
    await wait(() => report()?.frame === 12 && report().preview[1] === 12 && report().preview[2] === 83 &&
        report().markers.some(mark => mark[0] === "Правка AE" && mark[1] === 36));
    await editBlender({ frame: 24, range: [0, 47], add: [["У начала Blender", 2]],
        move: [["Правка AE", "Сдвинут в Blender", 42]] });
    await wait(() => Math.abs(comp.time - anchor - 1) < 1e-8 &&
        Math.abs(comp.workAreaStart - anchor) < 1e-8 && Math.abs(comp.workAreaDuration - 2) < 1e-8 &&
        comp.markerProperty.find("У начала Blender") && comp.markerProperty.find("Сдвинут в Blender"));
    assert.ok(Math.abs(comp.markerProperty.find("Сдвинут в Blender").time - anchor - 1.75) < 1e-8);

    const laterAnchor = anchor + 0.2;
    panel.setAlignment({ae_frame: 1512, blender_frame: 0});
    await wait(() => report()?.live && report().epoch !== alignedEpoch &&
        Math.abs(comp.time - laterAnchor - 1) < 1e-8 && Math.abs(comp.workAreaStart - laterAnchor) < 1e-8 &&
        Math.abs((comp.markerProperty.find("У начала Blender")?.time ?? -1) - laterAnchor - 2 / 24) < 1e-8 &&
        report().markers.some(mark => mark[0] === "После старта AE" && mark[1] === 43));
    assert.deepEqual(report().preview, [true, 0, 47]);
    assert.equal(report().frame, 24);
    assert.ok(report().markers.some(mark => mark[0] === "У начала Blender" && mark[1] === 2));
    assert.ok(report().markers.some(mark => mark[0] === "Сдвинут в Blender" && mark[1] === 42));
    assert.ok(Math.abs(comp.markerProperty.find("Сдвинут в Blender").time - laterAnchor - 1.75) < 1e-8);
    assert.equal(comp.markerProperty.keys.filter(key => key.value.comment === "У начала Blender").length, 1);
    assert.ok(comp.markerProperty.find("На старте AE"), "An AE original excluded by the new start survives");
    assert.ok(!report().markers.some(mark => mark[0] === "На старте AE"), "Its stale Blender copy is removed");

    comp.time = 0.5;
    comp.workAreaStart = 0.5;
    comp.workAreaDuration = 3;
    await wait(() => report()?.frame === -22 && report().preview[2] === 49);
    const beforeReverse = report().epoch;
    await editBlender({ alignment: {ae_frame: 1427, blender_frame: 1500} });
    await wait(() => report()?.live && report().epoch !== beforeReverse && report().frame === 1512 &&
        report().preview[1] === 1512 && report().preview[2] === 1583 &&
        report().markers.some(mark => mark[0] === "На старте AE" && mark[1] === 1529) &&
        !comp.markerProperty.find("У начала Blender"));
    assert.ok(report().markers.some(mark => mark[0] === "У начала Blender" && mark[1] === 2));
    await editBlender({ frame: 1506, range: [1490, 1523],
        add: [["До привязки Blender", 1499], ["На старте Blender", 1500], ["После старта Blender", 1512]] });
    await wait(() => Math.abs(comp.time - 0.25) < 1e-8 && Math.abs(comp.workAreaDuration - 1) < 1e-8 &&
        comp.markerProperty.find("После старта Blender"));
    assert.equal(comp.workAreaStart, 0);
    assert.deepEqual(report().preview, [true, 1490, 1523]);
    assert.equal(comp.markerProperty.find("На старте Blender").time, 0);
    assert.equal(comp.markerProperty.find("После старта Blender").time, 0.5);
    assert.ok(!comp.markerProperty.find("До привязки Blender"));
    comp.time = 0.75;
    await wait(() => report()?.frame === 1518);
    panel.toggleLive();
    await wait(() => report() && !report().live);
    const manual = await outgoing("sync");
    assert.deepEqual([manual.first, manual.last], [1500, 1523]);
    await wait(() => report()?.frame === 1518);
    console.log("Live and manual share the start pair; re-alignment preserves each side's edited regions and markers");
    console.log("JSX adapter and real Blender passed exchange in both directions");
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => panel.stop());
