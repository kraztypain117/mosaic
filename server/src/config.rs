use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Registration {
    /// Anyone who can reach the server can create an account.
    Open,
    /// An instance invite or a valid space invite code is required.
    Invite,
    /// Only the first account (the owner) can be created; admins add others.
    Closed,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct Config {
    /// Address and port to listen on.
    pub bind: String,
    /// Display name of this instance.
    pub instance_name: String,
    /// Where the database and uploaded files live.
    pub data_dir: PathBuf,
    /// Built web client (client/dist). Served at `/`.
    pub client_dir: PathBuf,
    pub registration: Registration,
    /// If false, only instance admins can create spaces.
    pub allow_space_creation: bool,
    pub max_upload_mb: u64,
    pub max_emoji_kb: u64,
    pub max_emoji_per_space: i64,
    /// Optional Tenor API key enabling GIF search. Leave empty to disable.
    pub tenor_api_key: Option<String>,
    /// UDP port carrying all voice and video. Open/forward it in your firewall.
    pub media_port: u16,
    /// Interface to bind the media port on.
    pub media_bind_ip: std::net::IpAddr,
    /// Where clients send voice/video: an IP address, a hostname (e.g. a dynamic
    /// DNS name like myhome.duckdns.org — re-resolved every 5 minutes), or "auto"
    /// (looks up this network's public IP, re-checked every 5 minutes). If unset,
    /// the default network interface's address is used: right for a VPS with a
    /// public IP or LAN-only use, wrong behind a home router or in Docker.
    pub public_ip: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "0.0.0.0:8080".into(),
            instance_name: "Mosaic".into(),
            data_dir: "./data".into(),
            client_dir: "./client/dist".into(),
            registration: Registration::Invite,
            allow_space_creation: true,
            max_upload_mb: 25,
            max_emoji_kb: 512,
            max_emoji_per_space: 200,
            tenor_api_key: None,
            media_port: 50000,
            media_bind_ip: std::net::IpAddr::from([0, 0, 0, 0]),
            public_ip: None,
        }
    }
}

impl Config {
    pub fn load(path: &Path) -> anyhow::Result<Self> {
        if !path.exists() {
            tracing::warn!(
                "config file {} not found; using defaults (run with --init to create one)",
                path.display()
            );
            let mut cfg = Self::default();
            cfg.apply_env();
            return Ok(cfg);
        }
        let text = std::fs::read_to_string(path)?;
        let mut cfg: Config = toml::from_str(&text)?;
        cfg.apply_env();
        if cfg.tenor_api_key.as_deref().is_some_and(|k| k.trim().is_empty()) {
            cfg.tenor_api_key = None;
        }
        Ok(cfg)
    }

    /// Environment variables override the file (handy in containers):
    /// MOSAIC_BIND, MOSAIC_DATA_DIR, MOSAIC_CLIENT_DIR, MOSAIC_REGISTRATION, MOSAIC_TENOR_API_KEY.
    fn apply_env(&mut self) {
        if let Ok(v) = std::env::var("MOSAIC_BIND") {
            self.bind = v;
        }
        if let Ok(v) = std::env::var("MOSAIC_DATA_DIR") {
            self.data_dir = v.into();
        }
        if let Ok(v) = std::env::var("MOSAIC_CLIENT_DIR") {
            self.client_dir = v.into();
        }
        if let Ok(v) = std::env::var("MOSAIC_REGISTRATION") {
            match v.as_str() {
                "open" => self.registration = Registration::Open,
                "invite" => self.registration = Registration::Invite,
                "closed" => self.registration = Registration::Closed,
                other => tracing::warn!("ignoring unknown MOSAIC_REGISTRATION={other}"),
            }
        }
        if let Some(v) = std::env::var("MOSAIC_INSTANCE_NAME").ok().filter(|v| !v.trim().is_empty()) {
            self.instance_name = v.trim().chars().take(64).collect();
        }
        if let Ok(v) = std::env::var("MOSAIC_TENOR_API_KEY") {
            self.tenor_api_key = Some(v);
        }
        if let Some(v) = std::env::var("MOSAIC_PUBLIC_IP").ok().filter(|v| !v.trim().is_empty()) {
            self.public_ip = Some(v.trim().to_string());
        }
        if let Ok(v) = std::env::var("MOSAIC_MEDIA_PORT") {
            match v.parse() {
                Ok(port) => self.media_port = port,
                Err(_) => tracing::warn!("ignoring invalid MOSAIC_MEDIA_PORT={v}"),
            }
        }
    }

    pub fn write_default(path: &Path) -> anyhow::Result<()> {
        let body = toml::to_string_pretty(&Self::default())?;
        let text = format!(
            "# Mosaic server configuration\n\
             # registration: \"open\" | \"invite\" | \"closed\"\n\
             # tenor_api_key = \"...\"  # optional, enables GIF search\n\
             # public_ip = \"auto\"  # where clients send voice/video: an IP, a dynamic-DNS hostname, or \"auto\"\n\n{body}"
        );
        std::fs::write(path, text)?;
        Ok(())
    }

    pub fn max_upload_bytes(&self) -> usize {
        (self.max_upload_mb * 1024 * 1024) as usize
    }
}
