use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::{c_char, CStr, CString};

const PROTOCOL: u32 = 1;
const MAX_FRAME: i32 = 1_048_574;
const DEFAULT_PALETTE: [[u8; 3]; 17] = [
    [170, 170, 170],
    [232, 28, 37],
    [228, 216, 76],
    [169, 203, 199],
    [229, 188, 201],
    [169, 169, 202],
    [231, 193, 158],
    [179, 199, 179],
    [103, 125, 224],
    [74, 164, 76],
    [142, 44, 154],
    [232, 146, 13],
    [127, 69, 42],
    [244, 109, 214],
    [61, 162, 165],
    [168, 150, 119],
    [30, 64, 30],
];

type BridgeResult<T> = Result<T, String>;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Sync,
    Reference,
    Still,
    Viewport,
    Draft,
    Render,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum RenderSelection {
    Current,
    WorkArea,
    Composition,
    Frames { first: i32, last: i32 },
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(default)]
struct Alignment {
    enabled: bool,
    ae_frame: i32,
    blender_frame: i32,
}

#[derive(Deserialize)]
struct Composition {
    key: String,
    name: String,
    frame_duration: f64,
    duration: f64,
    time: f64,
    #[serde(default)]
    display_start: f64,
    display_frame: Option<i32>,
    work_start: f64,
    work_duration: f64,
    width: u32,
    height: u32,
    pixel_aspect: f64,
}

#[derive(Deserialize, Serialize)]
struct SourceMarker {
    name: String,
    time: f64,
    duration: f64,
    label: u8,
}

#[derive(Deserialize)]
struct Request {
    version: u32,
    scene: String,
    action: Action,
    comp: Composition,
    scale: u32,
    #[serde(default)]
    render: Option<RenderSelection>,
    #[serde(default)]
    markers: Vec<SourceMarker>,
    #[serde(default)]
    palette: BTreeMap<u8, String>,
}

#[derive(Deserialize)]
struct Host {
    scene: String,
    fps: u32,
    fps_base: f64,
    frame: i32,
    binding: Option<Binding>,
    #[serde(default)]
    alignment: Alignment,
}

#[derive(Clone, Deserialize, Serialize)]
struct Binding {
    key: String,
    name: String,
}

#[derive(Serialize)]
struct PlacedMarker {
    name: String,
    frame: i32,
    time: f64,
    duration: f64,
    label: u8,
    rgb: [u8; 3],
}

#[derive(Serialize)]
struct OutputSize {
    width: u32,
    height: u32,
    pixel_aspect: f64,
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum Plan {
    Sync {
        binding: Binding,
        first: i32,
        last: i32,
        frame: i32,
        markers: Vec<PlacedMarker>,
        collisions: usize,
        fps: f64,
        work_seconds: f64,
        blender_start: Option<i32>,
    },
    Reference {
        frame: i32,
    },
    Still {
        frame: i32,
        ae_time: f64,
        size: OutputSize,
    },
    Draft {
        first: i32,
        last: i32,
        ae_time: f64,
        clip_start: f64,
        clip_end: f64,
        fps: f64,
        size: OutputSize,
    },
}

struct Timeline {
    display_start: f64,
    display_frame: Option<i32>,
    frame_duration: f64,
    fps: f64,
    alignment: Alignment,
}

impl Timeline {
    fn anchor(&self) -> Option<f64> {
        self.alignment.enabled.then(|| {
            let first = self.display_frame.map_or_else(
                || (self.display_start / self.frame_duration).round(),
                f64::from,
            );
            (f64::from(self.alignment.ae_frame) - first) * self.frame_duration
        })
    }

    fn frame_at(&self, time: f64) -> f64 {
        match self.anchor() {
            Some(anchor) => f64::from(self.alignment.blender_frame) + (time - anchor) * self.fps,
            None => (self.display_start + time) * self.fps,
        }
    }

    fn time_at(&self, frame: i32) -> f64 {
        match self.anchor() {
            Some(anchor) => {
                anchor + (f64::from(frame) - f64::from(self.alignment.blender_frame)) / self.fps
            }
            None => f64::from(frame) / self.fps - self.display_start,
        }
    }

    fn sync_start(&self, time: f64) -> f64 {
        self.anchor().map_or(time, |anchor| time.max(anchor))
    }

    fn ae_range(&self, start: f64, end: f64, duration: f64) -> Option<[f64; 2]> {
        let start = self.sync_start(start).max(0.0);
        let end = end.min(duration);
        if end - start <= 1e-8 {
            return None;
        }
        let fd = self.frame_duration;
        let start = ((start / fd).round() * fd).min((duration - fd).max(0.0));
        let end = ((end / fd).round() * fd).max(start + fd).min(duration);
        Some([start, end])
    }

    fn cursor_at(&self, time: f64, duration: f64) -> Option<f64> {
        if time < -1e-8 || time >= duration - 1e-8 {
            return None;
        }
        let fd = self.frame_duration;
        let last = (duration / fd).round().max(1.0) - 1.0;
        Some((time / fd).round().clamp(0.0, last) * fd)
    }
}

fn checked_frame(value: f64) -> BridgeResult<i32> {
    if (-f64::from(MAX_FRAME)..=f64::from(MAX_FRAME)).contains(&value) {
        Ok(value as i32)
    } else {
        Err("Кадр композиции выходит за диапазон Blender.".into())
    }
}

fn exact_grid(value: f64) -> f64 {
    if (value - value.round()).abs() < 1e-7 {
        value.round()
    } else {
        value
    }
}

fn read_ae_color(value: &str) -> Option<[u8; 3]> {
    // AE stores ARGB. Hex bytes outside quotes alternate with literal bytes inside quotes.
    let mut bytes = value.trim().bytes().peekable();
    let mut color = [0; 4];
    let mut count = 0;
    let mut literal = false;
    while let Some(byte) = bytes.next() {
        if byte == b'"' {
            literal = !literal;
            continue;
        }
        let channel = if literal {
            byte
        } else {
            let high = char::from(byte).to_digit(16)? as u8;
            let low = char::from(bytes.next()?).to_digit(16)? as u8;
            (high << 4) | low
        };
        *color.get_mut(count)? = channel;
        count += 1;
    }
    (count == 4 && !literal).then_some([color[1], color[2], color[3]])
}

fn output_size(comp: &Composition, scale: u32, video: bool) -> OutputSize {
    let dimension = |value: u32| {
        let scaled = (value * scale + 50) / 100;
        if video {
            scaled.max(4).next_multiple_of(2)
        } else {
            scaled.max(4)
        }
    };
    OutputSize {
        width: dimension(comp.width),
        height: dimension(comp.height),
        pixel_aspect: comp.pixel_aspect,
    }
}

fn make_plan(request: Request, host: Host) -> BridgeResult<Plan> {
    if request.version != PROTOCOL {
        return Err("Версии панелей отличаются. Обнови обе части моста.".into());
    }
    if request.scene != host.scene {
        return Err("Активная сцена Blender сменилась. Повтори команду для нужной сцены.".into());
    }
    let comp = &request.comp;
    if comp.key.is_empty()
        || !(0.001..=50.0).contains(&comp.frame_duration)
        || comp.duration <= 0.0
        || comp.work_start < 0.0
        || comp.work_duration <= 0.0
        || comp.work_start + comp.work_duration > comp.duration + 1e-6
        || !(0.0..comp.duration + 1e-6).contains(&comp.time)
        || !(4..=30_000).contains(&comp.width)
        || !(4..=30_000).contains(&comp.height)
        || !(0.01..=100.0).contains(&comp.pixel_aspect)
    {
        return Err("В композиции AE некорректны частота, размеры или рабочий диапазон.".into());
    }
    if !matches!(request.scale, 25 | 50 | 75 | 100) {
        return Err("Выбери масштаб рендера 25, 50, 75 или 100 процентов.".into());
    }
    let fps = f64::from(host.fps) / host.fps_base;
    if !(0.01..=1000.0).contains(&fps) {
        return Err("Частота кадров Blender выходит за поддерживаемый диапазон.".into());
    }
    let mut binding = match host.binding {
        Some(binding) if binding.key == comp.key => binding,
        Some(binding) => {
            return Err(format!(
                "Сцена связана с «{}». Открой эту композицию или отвяжи её в Blender.",
                binding.name
            ));
        }
        None if matches!(request.action, Action::Sync) => Binding {
            key: comp.key.clone(),
            name: comp.name.clone(),
        },
        None => return Err("Сначала нажми «Синхронизировать таймлайн».".into()),
    };
    binding.name.clone_from(&comp.name);
    let timeline = Timeline {
        display_start: comp.display_start,
        display_frame: comp.display_frame,
        frame_duration: comp.frame_duration,
        fps,
        alignment: host.alignment,
    };
    let end = (comp.work_start + comp.work_duration).min(comp.duration);
    let action = match (request.action, request.render) {
        (Action::Render, Some(RenderSelection::Current)) => Action::Still,
        (Action::Render, None) => return Err("Выбери диапазон рендера.".into()),
        (action, _) => action,
    };

    match action {
        Action::Sync => {
            let start = timeline.sync_start(comp.work_start);
            if end - start <= 1e-8 {
                return Err("Рабочая область AE целиком до стартового кадра.".into());
            }
            let first = checked_frame(timeline.frame_at(start).round())?;
            let last = checked_frame((timeline.frame_at(end).round() - 1.0).max(f64::from(first)))?;
            let frame = checked_frame(timeline.frame_at(comp.time).round())?;
            let mut used_frames = std::collections::BTreeSet::new();
            let mut collisions = 0;
            let mut markers = Vec::new();
            for entry in request.markers {
                if entry.time < start - 1e-8 || entry.time >= end - 1e-8 {
                    continue;
                }
                let frame = checked_frame(
                    timeline
                        .frame_at(entry.time)
                        .round()
                        .clamp(f64::from(first), f64::from(last)),
                )?;
                if !used_frames.insert(frame) {
                    collisions += 1;
                }
                let label = entry.label.min(16);
                let rgb = request
                    .palette
                    .get(&label)
                    .and_then(|value| read_ae_color(value))
                    .unwrap_or(DEFAULT_PALETTE[usize::from(label)]);
                markers.push(PlacedMarker {
                    name: entry.name,
                    frame,
                    time: entry.time,
                    duration: entry.duration.max(0.0),
                    label,
                    rgb,
                });
            }
            Ok(Plan::Sync {
                binding,
                first,
                last,
                frame,
                markers,
                collisions,
                fps,
                work_seconds: end - start,
                blender_start: host
                    .alignment
                    .enabled
                    .then_some(host.alignment.blender_frame),
            })
        }
        Action::Reference => Ok(Plan::Reference {
            frame: checked_frame(timeline.frame_at(comp.time).round())?,
        }),
        Action::Still | Action::Viewport => {
            let at = timeline.time_at(host.frame);
            let ae_time = exact_grid(at / comp.frame_duration).round() * comp.frame_duration;
            if ae_time < 0.0 || ae_time >= comp.duration - 1e-8 {
                return Err(
                    "Текущий кадр Blender выходит за композицию AE. Передвинь курсор Blender."
                        .into(),
                );
            }
            Ok(Plan::Still {
                frame: host.frame,
                ae_time,
                size: output_size(comp, request.scale, false),
            })
        }
        Action::Draft | Action::Render => {
            let (first, last, clip_start, clip_end) = match request.render {
                Some(RenderSelection::Frames { first, last }) => {
                    if first > last {
                        return Err("Начальный кадр должен быть не позже конечного.".into());
                    }
                    let first = checked_frame(f64::from(first))?;
                    let last = checked_frame(f64::from(last))?;
                    let clip_start = timeline.time_at(first).max(0.0);
                    let clip_end = timeline.time_at(last + 1).min(comp.duration);
                    if clip_end - clip_start <= 1e-8 {
                        return Err("Диапазон кадров не пересекается с композицией AE.".into());
                    }
                    (first, last, clip_start, clip_end)
                }
                selection => {
                    let (clip_start, clip_end) =
                        if matches!(selection, Some(RenderSelection::Composition)) {
                            (0.0, comp.duration)
                        } else {
                            (comp.work_start, end)
                        };
                    // Cover the complete half-open AE interval, including partial frames at the edges.
                    let first = checked_frame(exact_grid(timeline.frame_at(clip_start)).floor())?;
                    let last = checked_frame(exact_grid(timeline.frame_at(clip_end)).ceil() - 1.0)?;
                    (first, last.max(first), clip_start, clip_end)
                }
            };
            Ok(Plan::Draft {
                first,
                last,
                ae_time: timeline.time_at(first),
                clip_start,
                clip_end,
                fps,
                size: output_size(comp, request.scale, true),
            })
        }
    }
}

fn plan_json(request: &[u8], host: &[u8]) -> BridgeResult<Plan> {
    let request = serde_json::from_slice(request).map_err(|error| format!("Запрос AE: {error}"))?;
    let host =
        serde_json::from_slice(host).map_err(|error| format!("Состояние Blender: {error}"))?;
    make_plan(request, host)
}

#[derive(Deserialize)]
struct LiveClock {
    frame_duration: f64,
    display_start: f64,
    display_frame: Option<i32>,
    duration: f64,
}

#[derive(Deserialize)]
struct LiveMarker {
    time: f64,
    label: u8,
}

#[derive(Deserialize)]
struct LiveProjectionRequest {
    clock: LiveClock,
    fps: f64,
    #[serde(default)]
    alignment: Alignment,
    cursor: Option<f64>,
    range: Option<[f64; 2]>,
    #[serde(default)]
    markers: Vec<LiveMarker>,
    #[serde(default)]
    palette: BTreeMap<u8, String>,
}

#[derive(Serialize)]
struct LiveMarkerPosition {
    frame: Option<i32>,
    ae_time: Option<f64>,
    rgb: [u8; 3],
}

#[derive(Serialize)]
struct LiveProjection {
    ae_cursor: Option<f64>,
    blender_cursor: Option<i32>,
    ae_range: Option<[f64; 2]>,
    blender_range: Option<[i32; 2]>,
    markers: Vec<LiveMarkerPosition>,
}

fn project_live(request: LiveProjectionRequest) -> BridgeResult<LiveProjection> {
    let LiveProjectionRequest {
        clock,
        fps,
        alignment,
        cursor,
        range,
        markers,
        palette,
    } = request;
    if !(0.01..=1000.0).contains(&fps)
        || !(0.001..=50.0).contains(&clock.frame_duration)
        || clock.duration <= 0.0
    {
        return Err("Некорректная частота кадров для живой синхронизации.".into());
    }
    let timeline = Timeline {
        display_start: clock.display_start,
        display_frame: clock.display_frame,
        frame_duration: clock.frame_duration,
        fps,
        alignment,
    };
    let local_cursor = cursor.map(|time| time - clock.display_start);
    let local_range =
        range.map(|[start, end]| [start - clock.display_start, end - clock.display_start]);
    let project_to_blender = |time: f64| checked_frame(timeline.frame_at(time).round()).ok();
    let ae_range =
        local_range.and_then(|[start, end]| timeline.ae_range(start, end, clock.duration));
    let blender_range = local_range.and_then(|[start, end]| {
        let start = timeline.sync_start(start);
        if end - start <= 1e-8 {
            return None;
        }
        let first = project_to_blender(start)?;
        let stop = timeline.frame_at(end).round() - 1.0;
        Some([first, checked_frame(stop.max(f64::from(first))).ok()?])
    });
    let markers = markers
        .into_iter()
        .map(|marker| {
            let time = marker.time - clock.display_start;
            let eligible = time >= timeline.sync_start(time) - 1e-8;
            let label = marker.label.min(16);
            let rgb = palette
                .get(&label)
                .and_then(|value| read_ae_color(value))
                .unwrap_or(DEFAULT_PALETTE[usize::from(label)]);
            LiveMarkerPosition {
                frame: if eligible {
                    project_to_blender(time)
                } else {
                    None
                },
                ae_time: (eligible && time >= -1e-8 && time < clock.duration - 1e-8)
                    .then_some(time.max(0.0)),
                rgb,
            }
        })
        .collect();
    Ok(LiveProjection {
        ae_cursor: local_cursor.and_then(|time| timeline.cursor_at(time, clock.duration)),
        blender_cursor: local_cursor.and_then(project_to_blender),
        ae_range,
        blender_range,
        markers,
    })
}

fn ffi_response<T: Serialize>(result: BridgeResult<T>) -> *mut c_char {
    let body = match result {
        Ok(plan) => serde_json::json!({"ok": true, "plan": plan}),
        Err(error) => serde_json::json!({"ok": false, "error": error}),
    };
    CString::new(body.to_string()).map_or(std::ptr::null_mut(), CString::into_raw)
}

/// # Safety
/// Both arguments must be valid, nul-terminated UTF-8 C strings for the duration of the call.
/// The returned pointer must be released once with aebb_free.
#[no_mangle]
pub unsafe extern "C" fn aebb_plan(request: *const c_char, host: *const c_char) -> *mut c_char {
    let result = std::panic::catch_unwind(|| {
        if request.is_null() || host.is_null() {
            return Err("Неполный запрос моста.".into());
        }
        plan_json(
            unsafe { CStr::from_ptr(request) }.to_bytes(),
            unsafe { CStr::from_ptr(host) }.to_bytes(),
        )
    })
    .unwrap_or_else(|_| Err("Ошибка ядра Rust.".into()));
    ffi_response(result)
}

/// # Safety
/// The request must be a valid, nul-terminated UTF-8 C string for the duration of the call.
/// The returned pointer must be released once with aebb_free.
#[no_mangle]
pub unsafe extern "C" fn aebb_project_live(request: *const c_char) -> *mut c_char {
    let result = std::panic::catch_unwind(|| {
        if request.is_null() {
            return Err("Неполный запрос моста.".into());
        }
        let bytes = unsafe { CStr::from_ptr(request) }.to_bytes();
        let request = serde_json::from_slice(bytes).map_err(|error| error.to_string())?;
        project_live(request)
    })
    .unwrap_or_else(|_| Err("Ошибка ядра Rust.".into()));
    ffi_response(result)
}

/// # Safety
/// The pointer must be null or a live result of aebb_plan.
#[no_mangle]
pub unsafe extern "C" fn aebb_free(value: *mut c_char) {
    if !value.is_null() {
        drop(unsafe { CString::from_raw(value) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(action: Action) -> (Request, Host) {
        (
            Request {
                version: 1,
                scene: "scene".into(),
                action,
                comp: Composition {
                    key: "project#4".into(),
                    name: "Тест".into(),
                    frame_duration: 1.0 / 60.0,
                    duration: 12.0,
                    time: 6.0,
                    display_start: 0.0,
                    display_frame: None,
                    work_start: 5.0,
                    work_duration: 2.0,
                    width: 641,
                    height: 359,
                    pixel_aspect: 1.0,
                },
                scale: 50,
                render: None,
                markers: Vec::new(),
                palette: BTreeMap::new(),
            },
            Host {
                scene: "scene".into(),
                fps: 24,
                fps_base: 1.0,
                frame: 144,
                binding: None,
                alignment: Alignment::default(),
            },
        )
    }

    #[test]
    fn sync_uses_composition_time_and_preserves_collisions_and_labels() {
        let (mut request, mut host) = inputs(Action::Sync);
        for (i, time) in [5.0, 6.0, 6.0 + 1.0 / 60.0, 7.0 - 1.0 / 60.0, 7.0]
            .into_iter()
            .enumerate()
        {
            request.markers.push(SourceMarker {
                name: format!("Точка {i}"),
                time,
                duration: 0.1,
                label: 1,
            });
        }
        request.palette.insert(1, r#"FFE81C"%"#.into());
        let Plan::Sync {
            binding,
            first,
            last,
            markers,
            collisions,
            ..
        } = make_plan(request, host).unwrap()
        else {
            panic!("expected sync plan")
        };
        assert_eq!((first, last, collisions), (120, 167, 1));
        assert_eq!(
            markers.iter().map(|m| m.frame).collect::<Vec<_>>(),
            [120, 144, 144, 167]
        );
        assert_eq!(markers[0].rgb, [232, 28, 37]);
        let (mut request, new_host) = inputs(Action::Sync);
        host = new_host;
        host.binding = Some(binding);
        request.comp.work_start = 5.5;
        request.comp.work_duration = 1.5;
        let Plan::Sync { first, last, .. } = make_plan(request, host).unwrap() else {
            panic!("expected sync plan")
        };
        assert_eq!((first, last), (132, 167));
    }

    #[test]
    fn draft_covers_fractional_rate_and_clip() {
        let (mut request, mut host) = inputs(Action::Draft);
        host.fps_base = 1.001;
        host.binding = Some(Binding {
            key: request.comp.key.clone(),
            name: request.comp.name.clone(),
        });
        request.comp.work_start = 5.01;
        let Plan::Draft {
            first,
            last,
            ae_time,
            clip_start,
            clip_end,
            fps,
            size,
        } = make_plan(request, host).unwrap()
        else {
            panic!("expected draft plan")
        };
        assert_eq!((first, last, size.width, size.height), (120, 168, 322, 180));
        assert!(ae_time <= clip_start && ae_time + f64::from(last - first + 1) / fps >= clip_end);
    }

    #[test]
    fn still_viewport_and_reference_use_same_mapping() {
        let (mut request, mut host) = inputs(Action::Reference);
        host.binding = Some(Binding {
            key: request.comp.key.clone(),
            name: request.comp.name.clone(),
        });
        assert!(matches!(
            make_plan(request, host),
            Ok(Plan::Reference { frame: 144 })
        ));
        for action in [Action::Still, Action::Viewport] {
            (request, host) = inputs(action);
            host.binding = Some(Binding {
                key: request.comp.key.clone(),
                name: request.comp.name.clone(),
            });
            assert!(
                matches!(make_plan(request, host), Ok(Plan::Still { ae_time, .. }) if ae_time == 6.0)
            );
        }
    }

    #[test]
    fn manual_render_covers_requested_frames_and_whole_composition() {
        let plan_for = |selection| {
            let (mut request, mut host) = inputs(Action::Render);
            host.binding = Some(Binding {
                key: request.comp.key.clone(),
                name: request.comp.name.clone(),
            });
            request.comp.display_start = -1.0;
            request.render = Some(selection);
            make_plan(request, host)
        };
        assert!(matches!(
            plan_for(RenderSelection::Composition),
            Ok(Plan::Draft {
                first: -24,
                last: 263,
                clip_start: 0.0,
                clip_end: 12.0,
                ..
            })
        ));
        assert!(matches!(
            plan_for(RenderSelection::Frames { first: 10, last: 100 }),
            Ok(Plan::Draft { first: 10, last: 100, clip_start, clip_end, .. })
                if clip_start == 1.0 + 10.0 / 24.0 && clip_end == 1.0 + 101.0 / 24.0
        ));
        assert!(plan_for(RenderSelection::Frames {
            first: 100,
            last: 10
        })
        .is_err());
        assert!(matches!(
            plan_for(RenderSelection::Current),
            Ok(Plan::Still { frame: 144, .. })
        ));
    }

    #[test]
    fn persisted_frame_113_binding_maps_composition_zero_to_zero() {
        let (mut request, mut host) = inputs(Action::Sync);
        host.binding = Some(
            serde_json::from_str(
                r#"{"key":"project#4","name":"Earlier binding","ae_time":0,"blender_frame":113}"#,
            )
            .unwrap(),
        );
        host.frame = 113;
        request.comp.time = 0.0;
        request.comp.duration = 32.0;
        request.comp.work_start = 0.0;
        request.comp.work_duration = 1540.0 / 60.0;
        request.markers.push(SourceMarker {
            name: "Zero".into(),
            time: 0.0,
            duration: 0.0,
            label: 0,
        });
        let Plan::Sync {
            first,
            last,
            frame,
            markers,
            ..
        } = make_plan(request, host).unwrap()
        else {
            panic!("expected sync plan")
        };
        assert_eq!((first, last, frame, markers[0].frame), (0, 615, 0, 0));
    }

    #[test]
    fn frames_follow_the_displayed_zero_in_a_negative_timecode() {
        let (mut request, mut host) = inputs(Action::Reference);
        request.comp.display_start = -6.0;
        host.binding = Some(Binding {
            key: request.comp.key.clone(),
            name: request.comp.name.clone(),
        });
        assert!(matches!(
            make_plan(request, host),
            Ok(Plan::Reference { frame: 0 })
        ));
    }

    #[test]
    fn live_projection_uses_absolute_time_and_exclusive_range_end() {
        let projection = project_live(LiveProjectionRequest {
            clock: LiveClock {
                frame_duration: 1.0 / 60.0,
                display_start: -4.0,
                display_frame: None,
                duration: 32.0,
            },
            fps: 24.0,
            alignment: Alignment::default(),
            cursor: Some(14.0),
            range: Some([10.0, 18.0]),
            markers: vec![LiveMarker {
                time: 12.0,
                label: 1,
            }],
            palette: BTreeMap::new(),
        })
        .unwrap();
        assert_eq!(projection.ae_cursor, Some(18.0));
        assert_eq!(projection.blender_cursor, Some(336));
        assert_eq!(projection.ae_range, Some([14.0, 22.0]));
        assert_eq!(projection.blender_range, Some([240, 431]));
        assert_eq!(projection.markers[0].ae_time, Some(16.0));
        assert_eq!(projection.markers[0].frame, Some(288));
        assert_eq!(projection.markers[0].rgb, DEFAULT_PALETTE[1]);
    }

    #[test]
    fn sync_aligns_displayed_frame_1500_to_zero_and_clips_the_work_area() {
        let (mut request, mut host) = inputs(Action::Sync);
        request.comp.display_start = 1427.0 / 60.0;
        request.comp.display_frame = Some(1427);
        request.comp.work_start = 0.0;
        request.comp.work_duration = 4.0;
        request.comp.time = 73.0 / 60.0 + 1.0;
        request.markers = [1.0, 73.0 / 60.0, request.comp.time]
            .into_iter()
            .map(|time| SourceMarker {
                name: "Marker".into(),
                time,
                duration: 0.0,
                label: 0,
            })
            .collect();
        host.alignment = Alignment {
            enabled: true,
            ae_frame: 1500,
            blender_frame: 0,
        };
        let Plan::Sync {
            first,
            last,
            frame,
            markers,
            ..
        } = make_plan(request, host).unwrap()
        else {
            panic!("expected AE timeline");
        };
        assert_eq!((first, last, frame), (0, 66, 24));
        assert_eq!(
            markers
                .iter()
                .map(|marker| marker.frame)
                .collect::<Vec<_>>(),
            [0, 24]
        );
    }

    #[test]
    fn projects_blender_frame_1500_at_ae_zero() {
        let projection = project_live(LiveProjectionRequest {
            clock: LiveClock {
                frame_duration: 1.0 / 60.0,
                display_start: 0.0,
                display_frame: Some(0),
                duration: 12.0,
            },
            fps: 24.0,
            alignment: Alignment {
                enabled: true,
                ae_frame: 0,
                blender_frame: 1500,
            },
            cursor: Some(0.5),
            range: Some([-10.0 / 24.0, 1.0]),
            markers: vec![],
            palette: BTreeMap::new(),
        })
        .unwrap();
        assert_eq!(projection.blender_cursor, Some(1512));
        assert_eq!(projection.ae_cursor, Some(0.5));
        assert_eq!(projection.blender_range, Some([1500, 1523]));
        assert_eq!(projection.ae_range, Some([0.0, 1.0]));
    }

    #[test]
    fn checks_scene_before_work_and_decodes_mixed_color() {
        let (request, mut host) = inputs(Action::Sync);
        host.scene = "other".into();
        assert!(make_plan(request, host).is_err());
        assert_eq!(read_ae_color(r#"FF8E","9A"#), Some([142, 44, 154]));
        assert_eq!(read_ae_color("invalid"), None);
    }
}
