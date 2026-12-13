//! Export a self-contained trace. Aliases are local to this file, assigned
//! by first occurrence. No lookup table or absolute timestamp leaves the host.
use super::*;

#[derive(Default)]
pub(in crate::reservation) struct Aliases {
    sessions: HashMap<[u8; 16], [u8; 16]>,
    providers: HashMap<[u8; 16], [u8; 16]>,
    models: HashMap<[u8; 32], [u8; 32]>,
    revisions: HashMap<[u8; 16], [u8; 16]>,
}

fn alias<const N: usize>(map: &mut HashMap<[u8; N], [u8; N]>, id: &mut [u8; N]) {
    let next = map.len() as u64 + 1;
    *id = *map.entry(*id).or_insert_with(|| {
        let mut bytes = [0; N];
        bytes[..8].copy_from_slice(&next.to_le_bytes());
        bytes
    });
}

impl Aliases {
    pub(in crate::reservation) fn session(&mut self, id: &mut [u8; 16]) {
        alias(&mut self.sessions, id);
    }

    pub(in crate::reservation) fn provider(&mut self, id: &mut [u8; 16]) {
        alias(&mut self.providers, id);
    }
    pub(in crate::reservation) fn model(&mut self, id: &mut [u8; 32]) {
        alias(&mut self.models, id);
    }
    pub(in crate::reservation) fn revision(&mut self, rev: &mut ModelRevision) {
        for id in [&mut rev.provider, &mut rev.model].into_iter().flatten() {
            alias(&mut self.revisions, id);
        }
    }
}

impl ModelHistory {
    pub(in crate::reservation) fn retain_window_costs(
        &mut self,
        class: ResourceClass,
        start: u64,
        end: u64,
    ) {
        self.rows
            .retain(|r| r.class == class && r.arrival_ms >= start && r.completed_ms <= end);
    }

    pub fn deidentified(&self) -> Option<Self> {
        if !self.is_valid() {
            return None;
        }
        let mut trace = self.clone();
        let epoch = trace
            .rows
            .iter()
            .map(|r| r.arrival_ms)
            .chain(trace.attempts.iter().map(|a| a.at))
            .min()?;
        let mut ids = Aliases::default();
        for row in &mut trace.rows {
            row.arrival_ms -= epoch;
            row.completed_ms -= epoch;
            row.order = 0;
            ids.provider(&mut row.key.provider);
            ids.model(&mut row.key.fingerprint);
            ids.revision(&mut row.revision);
        }
        let base = trace
            .attempts
            .iter()
            .find_map(signals::Attempt::completion)
            .unwrap_or(1)
            - 1;
        for a in &mut trace.attempts {
            a.deidentify(&mut ids, epoch, base);
        }
        trace.generation = (trace.rows.len().max(trace.attempts.len()) as u64).max(
            trace
                .attempts
                .iter()
                .map(signals::Attempt::last_event)
                .max()
                .unwrap_or(0),
        );
        Some(trace)
    }
}
