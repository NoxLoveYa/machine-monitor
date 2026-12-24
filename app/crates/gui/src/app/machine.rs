//! The dock of the machine on the stage: its load of the last five minutes, and the rest about it.

use std::rc::Rc;

use slint::{ComponentHandle, Image, Model, ModelRc, VecModel};

use super::{App, Focus, on, sync_model, words};
use crate::{
    Fact, Gauge, MainWindow, NowUi, Tokens,
    draw::graph,
    protocol::{Job, Machine},
};

/// What a graph was drawn from: its values, its size and whether the theme is dark.
type Drawn = (Vec<Option<f64>>, (i32, i32), bool);

#[derive(Default)]
pub(crate) struct MachineState {
    /// The size of a graph, in pixels.
    size: (i32, i32),
    drawn: Vec<Drawn>,
    gauges: Rc<VecModel<Gauge>>,
    graphs: Rc<VecModel<Image>>,
    facts: Rc<VecModel<Fact>>,
}

fn fact(label: &str, value: impl Into<slint::SharedString>) -> Fact {
    Fact {
        label: label.into(),
        value: value.into(),
    }
}

/// "412 GB", "1.8 TB", "7.5 GB".
fn size(gb: f64) -> String {
    match gb {
        1000.0.. => format!("{:.1} TB", gb / 1000.0),
        100.0.. => format!("{gb:.0} GB"),
        _ => format!("{} GB", (gb * 10.0).round() / 10.0),
    }
}

/// What a machine measures: the figure, and its line. One it never measured is left out.
fn gauges(machine: &Machine) -> Vec<(Gauge, Vec<Option<f64>>)> {
    let cores = machine
        .cores
        .map(|n| words::count(n as usize, "core", "cores"));
    let memory = match (machine.memory_used_gb, machine.memory_gb) {
        (Some(used), Some(all)) => Some(format!("{} of {}", size(used), size(all))),
        (None, Some(all)) => Some(size(all)),
        _ => None,
    };
    let gpu = machine.facts.iter().find(|f| f.label == "GPU");
    let gpu = gpu.and_then(|f| f.value.split(',').next().map(str::to_owned));
    let history = &machine.history;
    let all = [
        ("Processor", machine.cpu, &history.cpu, cores),
        ("Memory", machine.memory, &history.memory, memory),
        ("Graphics", machine.gpu, &history.gpu, gpu),
    ];
    let measured = all.into_iter().filter(|(_, now, _, _)| now.is_some());
    let rows = measured.map(|(name, now, line, of)| {
        let gauge = Gauge {
            name: name.into(),
            value: format!("{} %", now.unwrap_or(0.0).round()).into(),
            of: of.unwrap_or_default().into(),
        };
        (gauge, line.clone())
    });
    rows.collect()
}

fn facts(machine: &Machine, waiting: &[&Job]) -> Vec<Fact> {
    let mut facts = Vec::new();
    let has = |label: &str| machine.facts.iter().any(|f| f.label.starts_with(label));
    if !has("Disk")
        && let Some(free) = machine.disk_free_gb
    {
        let of = machine.disk_gb.map(|gb| format!(" of {}", size(gb)));
        let text = format!("{} free{}", size(free), of.unwrap_or_default());
        facts.push(fact("Disk", text));
    }
    let battery = machine.battery.map(|b| format!("battery {} %", b.round()));
    let battery = battery.unwrap_or_default();
    if !has("Power") {
        let from = match machine.power.as_deref() {
            Some("ac") => "Plugged in",
            Some("battery") => "On battery",
            _ => "",
        };
        let text = words::join(&[from, &battery]);
        if !text.is_empty() {
            facts.push(fact("Power", text));
        }
    }
    // The graphs say the cores.
    let told = machine.facts.iter().filter(|f| f.label != "Cores");
    facts.extend(told.map(|f| {
        let text = match f.label.as_str() {
            "Power" => words::join(&[&f.value, &battery]),
            _ => f.value.clone(),
        };
        fact(&f.label, text)
    }));
    // Last, because its screen shows them, too.
    for (i, job) in waiting.iter().enumerate() {
        let label = if i == 0 { "Waits for it" } else { "" };
        facts.push(fact(label, words::join(&[&job.title, &job.why])));
    }
    facts
}

impl App {
    pub(super) fn wire_machine(&self, window: &MainWindow) {
        let ui = window.global::<NowUi<'_>>();
        {
            let s = self.state.borrow();
            ui.set_gauges(ModelRc::from(s.machine.gauges.clone()));
            ui.set_graphs(ModelRc::from(s.machine.graphs.clone()));
            ui.set_facts(ModelRc::from(s.machine.facts.clone()));
        }
        on!(self, ui, on_graph_sized, |a, width, height| {
            let mut s = a.state.borrow_mut();
            let changed = s.machine.size != (width, height);
            s.machine.size = (width, height);
            drop(s);
            if changed {
                a.refresh_machine();
            }
        });
    }

    pub(super) fn refresh_machine(&self) {
        let Some(window) = self.window.upgrade() else {
            return;
        };
        let dark = window.global::<Tokens<'_>>().get_dark();
        let scale = window.window().scale_factor();
        let mut state = self.state.borrow_mut();
        let s = &mut *state;
        let Focus::Machine(id) = &s.focus else {
            return;
        };
        let Some(machine) = s.machine(id) else {
            return;
        };
        let waiting: Vec<&Job> = machine.waiting.iter().filter_map(|id| s.job(id)).collect();
        let facts = facts(machine, &waiting);
        let (gauges, lines): (Vec<_>, Vec<_>) = gauges(machine).into_iter().unzip();
        let none = format!(
            "{}. Its load is drawn here again once it answers.",
            machine.words.trim_end_matches('.')
        );
        let dock = &mut s.machine;
        let graphs = dock.graphs.clone();
        while graphs.row_count() > lines.len() {
            graphs.remove(graphs.row_count() - 1);
        }
        dock.drawn.truncate(graphs.row_count());
        let size @ (width, height) = dock.size;
        for (i, line) in lines.into_iter().enumerate() {
            let key = (line, size, dark);
            if dock.drawn.get(i) == Some(&key) {
                continue;
            }
            let image = match size {
                (1.., 1..) => graph::draw(&key.0, width as usize, height as usize, scale, dark),
                _ => Image::default(),
            };
            if i < graphs.row_count() {
                graphs.set_row_data(i, image);
                dock.drawn[i] = key;
            } else {
                graphs.push(image);
                dock.drawn.push(key);
            }
        }
        let (gauge_model, fact_model) = (dock.gauges.clone(), dock.facts.clone());
        drop(state);
        window.global::<NowUi<'_>>().set_no_gauges(none.into());
        sync_model(&gauge_model, gauges);
        sync_model(&fact_model, facts);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol;

    #[test]
    fn a_machine_without_facts_still_says_what_it_has() {
        let machine = Machine {
            disk_free_gb: Some(412.0),
            disk_gb: Some(2000.0),
            power: Some("battery".into()),
            battery: Some(63.4),
            ..Machine::default()
        };
        let of = |facts: Vec<Fact>| -> Vec<String> {
            let lines = facts.iter().map(|f| format!("{}: {}", f.label, f.value));
            lines.collect()
        };
        assert_eq!(
            of(facts(&machine, &[])),
            [
                "Disk: 412 GB free of 2.0 TB",
                "Power: On battery, battery 63 %"
            ]
        );
        let told = Machine {
            facts: vec![protocol::Fact {
                label: "Disk C:".into(),
                value: "412 GB free".into(),
            }],
            power: None,
            battery: None,
            ..machine
        };
        assert_eq!(of(facts(&told, &[])), ["Disk C:: 412 GB free"]);
    }

    #[test]
    fn only_what_is_measured_has_a_graph() {
        let machine = Machine {
            cpu: Some(29.6),
            cores: Some(16.0),
            ..Machine::default()
        };
        let gauges = gauges(&machine);
        assert_eq!(gauges.len(), 1);
        assert_eq!(
            (gauges[0].0.value.as_str(), gauges[0].0.of.as_str()),
            ("30 %", "16 cores")
        );
    }
}
