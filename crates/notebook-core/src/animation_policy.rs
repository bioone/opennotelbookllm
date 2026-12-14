//! Not-shipped optional science-animation worker policy (see
//! docs/decisions/ADR-0004). Test builds only: no route, table, network or
//! worker process.
//!
//! A scene is a constrained, registered description (a function plot with
//! numeric coefficients); expressions are never executed as host code. When the
//! worker is unavailable the plan degrades to `Unavailable` and the rest of the
//! product is untouched.
#![allow(dead_code)]

pub(crate) const MAX_KEYFRAMES: usize = 600;
pub(crate) const MAX_FPS: u32 = 60;
pub(crate) const MAX_DURATION_MS: u64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Form {
    Linear,
    Quadratic,
    Sine,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Scene {
    pub(crate) title: String,
    pub(crate) form: Form,
    pub(crate) a: f64,
    pub(crate) b: f64,
    pub(crate) c: f64,
    pub(crate) x_start: f64,
    pub(crate) x_end: f64,
    pub(crate) keyframes: usize,
    pub(crate) fps: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Plan {
    Ready(Plot),
    Unavailable(&'static str),
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Plot {
    pub(crate) title: String,
    pub(crate) samples: Vec<(f64, f64)>,
    pub(crate) duration_ms: u64,
    pub(crate) fps: u32,
    pub(crate) subtitle: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SceneError {
    UnsupportedExpression,
    CoefficientOutOfRange,
    RangeOutOfRange,
    KeyframesOutOfRange,
    FrameRateOutOfRange,
    DurationOutOfRange,
}

fn finite_in_range(value: f64) -> bool {
    value.is_finite() && value.abs() <= 1_000_000.0
}

/// A registered evaluator; no parsing of arbitrary source text and no host
/// command is ever constructed from the scene.
pub(crate) fn evaluate(form: Form, a: f64, b: f64, c: f64, x: f64) -> f64 {
    match form {
        Form::Linear => a * x + b,
        Form::Quadratic => a * x * x + b * x + c,
        Form::Sine => a * (b * x).sin() + c,
    }
}

pub(crate) fn plan(scene: &Scene, worker_available: bool) -> Result<Plan, SceneError> {
    if !worker_available {
        return Ok(Plan::Unavailable("动画 worker 不可用，未生成媒体"));
    }
    for value in [scene.a, scene.b, scene.c, scene.x_start, scene.x_end] {
        if !finite_in_range(value) {
            return Err(SceneError::CoefficientOutOfRange);
        }
    }
    if scene.x_start >= scene.x_end || scene.x_start.abs() > 1_000.0 || scene.x_end.abs() > 1_000.0 {
        return Err(SceneError::RangeOutOfRange);
    }
    if !(2..=MAX_KEYFRAMES).contains(&scene.keyframes) {
        return Err(SceneError::KeyframesOutOfRange);
    }
    if !(1..=MAX_FPS).contains(&scene.fps) {
        return Err(SceneError::FrameRateOutOfRange);
    }
    let duration_ms = ((scene.keyframes as u64) * 1000) / scene.fps as u64;
    if duration_ms == 0 || duration_ms > MAX_DURATION_MS {
        return Err(SceneError::DurationOutOfRange);
    }
    let step = (scene.x_end - scene.x_start) / (scene.keyframes as f64 - 1.0);
    let samples = (0..scene.keyframes)
        .map(|index| {
            let x = scene.x_start + step * index as f64;
            (x, evaluate(scene.form, scene.a, scene.b, scene.c, x))
        })
        .collect::<Vec<_>>();
    Ok(Plan::Ready(Plot {
        title: scene.title.clone(),
        samples,
        duration_ms,
        fps: scene.fps,
        subtitle: format!("{}：区间 [{}, {}] 的{}函数", scene.title, scene.x_start, scene.x_end, match scene.form {
            Form::Linear => "线性",
            Form::Quadratic => "二次",
            Form::Sine => "正弦",
        }),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scene(form: Form) -> Scene {
        Scene {
            title: "对照曲线".into(),
            form,
            a: 2.0,
            b: 1.0,
            c: 0.0,
            x_start: 0.0,
            x_end: 2.0,
            keyframes: 3,
            fps: 10,
        }
    }

    #[test]
    fn linear_samples_are_exact() {
        let Plan::Ready(plot) = plan(&scene(Form::Linear), true).unwrap() else { panic!("worker expected") };
        assert_eq!(plot.samples, vec![(0.0, 1.0), (1.0, 3.0), (2.0, 5.0)]);
        assert_eq!(plot.duration_ms, 300);
        assert_eq!(plot.fps, 10);
        assert!(plot.subtitle.contains("区间"));
    }

    #[test]
    fn quadratic_and_sine_follow_the_registered_evaluator() {
        let mut value = scene(Form::Quadratic);
        value.a = 1.0;
        value.b = 0.0;
        value.c = 0.0;
        value.x_start = -2.0;
        value.x_end = 2.0;
        value.keyframes = 5;
        let Plan::Ready(plot) = plan(&value, true).unwrap() else { panic!("worker expected") };
        assert_eq!(plot.samples.iter().map(|(_, y)| *y).collect::<Vec<_>>(), vec![4.0, 1.0, 0.0, 1.0, 4.0]);

        let mut sinus = scene(Form::Sine);
        sinus.a = 1.0;
        sinus.b = 1.0;
        sinus.c = 0.0;
        sinus.x_start = 0.0;
        sinus.x_end = std::f64::consts::PI;
        sinus.keyframes = 3;
        let Plan::Ready(plot) = plan(&sinus, true).unwrap() else { panic!("worker expected") };
        assert!((plot.samples[1].1 - 1.0).abs() < 1e-9, "sin(pi/2) = 1");
    }

    #[test]
    fn out_of_contract_inputs_are_refused() {
        let mut value = scene(Form::Linear);
        value.a = f64::INFINITY;
        assert_eq!(plan(&value, true), Err(SceneError::CoefficientOutOfRange));
        let mut value = scene(Form::Linear);
        value.x_end = 0.0;
        assert_eq!(plan(&value, true), Err(SceneError::RangeOutOfRange));
        let mut value = scene(Form::Linear);
        value.keyframes = 1;
        assert_eq!(plan(&value, true), Err(SceneError::KeyframesOutOfRange));
        let mut value = scene(Form::Linear);
        value.fps = 0;
        assert_eq!(plan(&value, true), Err(SceneError::FrameRateOutOfRange));
        let mut value = scene(Form::Linear);
        value.keyframes = 600;
        value.fps = 1;
        assert_eq!(plan(&value, true), Err(SceneError::DurationOutOfRange));
    }

    #[test]
    fn a_missing_worker_degrades_without_failing_the_product() {
        assert_eq!(plan(&scene(Form::Linear), false), Ok(Plan::Unavailable("动画 worker 不可用，未生成媒体")));
    }

    #[test]
    fn the_same_scene_is_deterministic() {
        assert_eq!(plan(&scene(Form::Quadratic), true), plan(&scene(Form::Quadratic), true));
    }
}
