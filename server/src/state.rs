use crate::{config::Config, hub::Hub, voice::Media};
use rusqlite::Connection;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub struct AppState {
    db: Arc<Mutex<Connection>>,
    pub cfg: Arc<Config>,
    pub hub: Arc<Hub>,
    pub limiter: Arc<RateLimiter>,
    pub media: Arc<Media>,
    pub http: reqwest::Client,
}

impl AppState {
    pub fn new(conn: Connection, cfg: Config, media: Media) -> Self {
        Self {
            db: Arc::new(Mutex::new(conn)),
            cfg: Arc::new(cfg),
            hub: Arc::new(Hub::default()),
            limiter: Arc::new(RateLimiter::default()),
            media: Arc::new(media),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .user_agent("mosaic-server")
                .build()
                .expect("http client"),
        }
    }

    /// Lock the database. Never hold the guard across an `.await`.
    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn dir(&self, sub: &str) -> std::path::PathBuf {
        self.cfg.data_dir.join(sub)
    }
}

/// Fixed-window rate limiter keyed by arbitrary strings.
#[derive(Default)]
pub struct RateLimiter {
    windows: Mutex<HashMap<String, (u32, Instant)>>,
}

impl RateLimiter {
    /// Returns true if the action is allowed.
    pub fn check(&self, key: &str, max: u32, window: Duration) -> bool {
        let mut map = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if map.len() > 50_000 {
            map.retain(|_, (_, start)| now.duration_since(*start) < Duration::from_secs(3600));
        }
        let entry = map.entry(key.to_string()).or_insert((0, now));
        if now.duration_since(entry.1) >= window {
            *entry = (0, now);
        }
        entry.0 += 1;
        entry.0 <= max
    }

    pub fn reset(&self, key: &str) {
        self.windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(key);
    }
}
