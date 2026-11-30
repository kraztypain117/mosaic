//! Snowflake-style 63-bit IDs: milliseconds since the Mosaic epoch in the high
//! bits, a per-millisecond sequence in the low 22 bits. IDs sort by creation time,
//! which lets message pagination use `id < before`.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// 2026-01-01T00:00:00Z
const EPOCH_MS: i64 = 1_767_225_600_000;

static STATE: Mutex<(i64, i64)> = Mutex::new((0, 0));

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn new_id() -> i64 {
    let mut st = STATE.lock().unwrap_or_else(|e| e.into_inner());
    let mut ms = now_ms() - EPOCH_MS;
    if ms < st.0 {
        ms = st.0; // clock went backwards; stay monotonic
    }
    if ms == st.0 {
        st.1 += 1;
        if st.1 >= (1 << 22) {
            ms += 1;
            st.1 = 0;
        }
    } else {
        st.1 = 0;
    }
    st.0 = ms;
    (ms << 22) | st.1
}

/// Parse an ID sent by a client as a string (JS can't hold 63-bit ints exactly).
pub fn parse(s: &str) -> Option<i64> {
    s.trim().parse::<i64>().ok().filter(|v| *v > 0)
}

pub fn random_code(len: usize) -> String {
    use rand::Rng;
    const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_are_increasing() {
        let mut last = 0;
        for _ in 0..10_000 {
            let id = new_id();
            assert!(id > last);
            last = id;
        }
    }
}
