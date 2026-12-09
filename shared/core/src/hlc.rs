//! Hybrid logical clock. Encoded as `<ms:13>-<counter:06>-<node>` so the string form
//! sorts exactly like the struct (SQL comparisons on `hlc` columns rely on this).

use crate::error::{CoreError, Result};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

/// Pushed ops more than this far ahead of the server's wall clock are rejected.
pub const MAX_DRIFT_MS: u64 = 5 * 60 * 1000;
const MAX_COUNTER: u32 = 999_999;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Hlc {
    pub ms: u64,
    pub counter: u32,
    pub node: String,
}

impl Hlc {
    pub fn encode(&self) -> String {
        format!("{:013}-{:06}-{}", self.ms, self.counter, self.node)
    }

    pub fn parse(s: &str) -> Result<Self> {
        let mut parts = s.splitn(3, '-');
        let (Some(ms), Some(ctr), Some(node)) = (parts.next(), parts.next(), parts.next()) else {
            return Err(CoreError::BadHlc(s.into()));
        };
        if ms.len() != 13 || ctr.len() != 6 || node.is_empty() || node.len() > 64 {
            return Err(CoreError::BadHlc(s.into()));
        }
        Ok(Hlc {
            ms: ms.parse().map_err(|_| CoreError::BadHlc(s.into()))?,
            counter: ctr.parse().map_err(|_| CoreError::BadHlc(s.into()))?,
            node: node.into(),
        })
    }
}

impl fmt::Display for Hlc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.encode())
    }
}

impl Serialize for Hlc {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_str(&self.encode())
    }
}

impl<'de> Deserialize<'de> for Hlc {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        Hlc::parse(&s).map_err(serde::de::Error::custom)
    }
}

/// Node id used in HLCs for a device id (UUID without dashes; '-' is the HLC separator).
pub fn node_for(device_id: &str) -> String {
    device_id.replace('-', "")
}

#[derive(Clone, Debug)]
pub struct Clock {
    node: String,
    last_ms: u64,
    counter: u32,
}

impl Clock {
    pub fn new(device_id: &str) -> Self {
        Clock { node: node_for(device_id), last_ms: 0, counter: 0 }
    }

    /// Resume from the last persisted timestamp so restarts never go backwards.
    pub fn resume(device_id: &str, last: Option<&Hlc>) -> Self {
        let mut c = Clock::new(device_id);
        if let Some(h) = last {
            c.last_ms = h.ms;
            c.counter = h.counter;
        }
        c
    }

    pub fn last(&self) -> Hlc {
        Hlc { ms: self.last_ms, counter: self.counter, node: self.node.clone() }
    }

    /// Timestamp a local event.
    pub fn tick(&mut self, wall_ms: u64) -> Hlc {
        if wall_ms > self.last_ms {
            self.last_ms = wall_ms;
            self.counter = 0;
        } else {
            self.counter += 1;
        }
        self.normalize();
        self.last()
    }

    /// Merge a timestamp received from another replica.
    pub fn observe(&mut self, remote: &Hlc, wall_ms: u64) {
        let new_ms = wall_ms.max(self.last_ms).max(remote.ms);
        self.counter = if new_ms == self.last_ms && new_ms == remote.ms {
            self.counter.max(remote.counter) + 1
        } else if new_ms == self.last_ms {
            self.counter + 1
        } else if new_ms == remote.ms {
            remote.counter + 1
        } else {
            0
        };
        self.last_ms = new_ms;
        self.normalize();
    }

    fn normalize(&mut self) {
        if self.counter > MAX_COUNTER {
            self.last_ms += 1;
            self.counter = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_roundtrip_and_ordering() {
        let a = Hlc { ms: 1_700_000_000_000, counter: 5, node: "abc".into() };
        let b = Hlc { ms: 1_700_000_000_000, counter: 12, node: "abc".into() };
        assert_eq!(Hlc::parse(&a.encode()).unwrap(), a);
        assert!(a < b);
        assert!(a.encode() < b.encode(), "string order must match struct order");
    }

    #[test]
    fn monotonic_under_backwards_wall_clock() {
        let mut c = Clock::new("dev");
        let h1 = c.tick(1000);
        let h2 = c.tick(900); // wall clock jumped back (NTP correction)
        let h3 = c.tick(900);
        assert!(h1 < h2 && h2 < h3);
    }

    #[test]
    fn observe_moves_past_remote() {
        let mut c = Clock::new("a");
        c.tick(1000);
        let remote = Hlc { ms: 5000, counter: 7, node: "b".into() };
        c.observe(&remote, 1001);
        let next = c.tick(1002);
        assert!(next > remote);
    }

    #[test]
    fn counter_overflow_rolls_ms() {
        let mut c = Clock::resume("a", Some(&Hlc { ms: 10, counter: MAX_COUNTER, node: "a".into() }));
        let h = c.tick(5);
        assert_eq!((h.ms, h.counter), (11, 0));
    }
}
