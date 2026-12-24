//! One vote per connected video receiver, independent of its RTCP report rate.
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

const FRESH: Duration = Duration::from_secs(2);

#[derive(Default, Debug)]
pub(super) struct Health {
    bad_since: Option<Instant>,
    last_bad: Option<Instant>,
}

impl Health {
    pub fn report(&mut self, now: Instant, fraction_lost: u8) {
        // RTCP fraction_lost is measured in units of 1/256.
        if fraction_lost < 8 {
            *self = Self::default();
            return;
        }
        if self
            .last_bad
            .is_none_or(|last| now.saturating_duration_since(last) >= FRESH)
        {
            self.bad_since = Some(now);
        }
        self.last_bad = Some(now);
    }

    fn persistent(&self, now: Instant) -> bool {
        matches!((self.bad_since, self.last_bad), (Some(start), Some(last))
            if last.saturating_duration_since(start) >= Duration::from_millis(500)
                && now.saturating_duration_since(last) < FRESH)
    }
}

#[derive(Debug, Default)]
pub(super) struct Viewers(Mutex<Vec<Weak<Mutex<Health>>>>);

impl Viewers {
    pub fn register(&self, viewer: &Arc<Mutex<Health>>) {
        let mut peers = self.0.lock().unwrap();
        peers.retain(|p| p.strong_count() > 0);
        peers.push(Arc::downgrade(viewer));
    }

    pub fn congested(&self, now: Instant) -> bool {
        let mut total = 0;
        let mut bad = 0;
        for peer in self.0.lock().unwrap().iter().filter_map(Weak::upgrade) {
            total += 1;
            if peer.lock().unwrap().persistent(now) {
                bad += 1;
            }
        }
        bad * 2 > total
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_majority_including_solo_and_departures() {
        let viewers = Viewers::default();
        let now = Instant::now();
        let mut peers = Vec::new();
        assert!(!viewers.congested(now));
        for i in 0..5 {
            let peer = Arc::new(Mutex::new(Health::default()));
            viewers.register(&peer);
            if i == 0 {
                peer.lock().unwrap().report(now, 8);
                peer.lock().unwrap().report(now + Duration::from_secs(1), 8);
            }
            peers.push(peer);
            assert_eq!(viewers.congested(now + Duration::from_secs(1)), i == 0);
        }
        peers[1].lock().unwrap().report(now, 12);
        peers[1]
            .lock()
            .unwrap()
            .report(now + Duration::from_secs(1), 12);
        peers.truncate(3);
        assert!(viewers.congested(now + Duration::from_secs(1)));
        peers.remove(0);
        assert!(!viewers.congested(now + Duration::from_secs(1)));
    }

    #[test]
    fn ignore_bursts_stale_and_recovered_reports() {
        let mut health = Health::default();
        let t = Instant::now();
        health.report(t, 100);
        health.report(t, 100);
        assert!(!health.persistent(t + Duration::from_secs(1)));
        health.report(t + Duration::from_secs(1), 9);
        assert!(health.persistent(t + Duration::from_secs(1)));
        assert!(!health.persistent(t + Duration::from_secs(3)));
        health.report(t + Duration::from_secs(4), 9);
        assert!(!health.persistent(t + Duration::from_secs(4)));
        health.report(t + Duration::from_secs(5), 9);
        health.report(t + Duration::from_secs(5), 7);
        assert!(!health.persistent(t + Duration::from_secs(5)));
    }
}
