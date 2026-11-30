//! Cross-cutting protections: real client IP behind proxies, per-IP rate
//! limiting, security headers, and the allow-list of inline media types.

use crate::error::AppError;
use crate::state::AppState;
use axum::{
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, HeaderValue},
    middleware::Next,
    response::{IntoResponse, Response},
};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

/// The client's IP. `X-Forwarded-For` is trusted only when the direct peer is a
/// local/private address (a reverse proxy on the same host, LAN or Docker
/// network); otherwise anyone could spoof it to dodge rate limits. Without this,
/// every user behind a proxy shares one IP and one attacker can lock everyone out.
pub fn client_ip(peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    let ip = peer.ip();
    if !is_local(ip) {
        return ip;
    }
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        // Rightmost entry = added by the proxy we trust; earlier ones are client-supplied.
        .and_then(|v| v.rsplit(',').next())
        .and_then(|s| s.trim().parse().ok())
        .or_else(|| headers.get("x-real-ip").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse().ok()))
        .unwrap_or(ip)
}

fn is_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // unique local
                || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback() || v4.is_private())
        }
    }
}

/// Global per-IP request budget for the API (in addition to per-action limits).
pub async fn rate_limit(
    State(st): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let ip = client_ip(peer, req.headers());
    if !st.limiter.check(&format!("ip:{ip}"), 600, Duration::from_secs(60)) {
        return AppError::too_many().into_response();
    }
    next.run(req).await
}

const APP_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
    img-src 'self' data: blob: https://*.tenor.com; media-src 'self' blob: https://*.tenor.com; \
    connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; \
    frame-ancestors 'none'; manifest-src 'self'; worker-src 'self'";

/// Uploaded files can never run script, even if a browser decided to render one.
const MEDIA_CSP: &str = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";

pub async fn security_headers(req: Request, next: Next) -> Response {
    let is_media = req.uri().path().starts_with("/media/");
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    // Don't leak attachment/invite URLs to sites people click through to.
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=()"),
    );
    h.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
    if is_media {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(MEDIA_CSP));
        h.insert("cross-origin-resource-policy", HeaderValue::from_static("cross-origin"));
    } else {
        let html = h
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.starts_with("text/html"));
        if html {
            h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(APP_CSP));
        }
    }
    res
}

/// Media types that are safe to display inline. Anything else (HTML, SVG, PDF,
/// scripts, unknown) is served as a download. The client-supplied type is only
/// ever matched against this list after normalisation.
pub fn inline_media_type(content_type: &str) -> Option<&'static str> {
    let base = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    Some(match base.as_str() {
        "image/png" => "image/png",
        "image/jpeg" => "image/jpeg",
        "image/gif" => "image/gif",
        "image/webp" => "image/webp",
        "image/avif" => "image/avif",
        "video/mp4" => "video/mp4",
        "video/webm" => "video/webm",
        "video/ogg" => "video/ogg",
        "video/quicktime" => "video/quicktime",
        "audio/mpeg" => "audio/mpeg",
        "audio/ogg" => "audio/ogg",
        "audio/wav" | "audio/x-wav" | "audio/wave" => "audio/wav",
        "audio/webm" => "audio/webm",
        "audio/flac" | "audio/x-flac" => "audio/flac",
        "audio/mp4" | "audio/x-m4a" | "audio/aac" => "audio/mp4",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn svg_and_html_are_never_inline() {
        assert_eq!(inline_media_type("image/svg+xml"), None);
        assert_eq!(inline_media_type("image/svg+xml; charset=utf-8"), None);
        assert_eq!(inline_media_type("text/html"), None);
        assert_eq!(inline_media_type("IMAGE/PNG"), Some("image/png"));
        assert_eq!(inline_media_type("image/png;x=1"), Some("image/png"));
    }

    #[test]
    fn forwarded_for_only_trusted_from_local_peers() {
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", HeaderValue::from_static("6.6.6.6, 203.0.113.9"));
        let public: SocketAddr = "198.51.100.1:5000".parse().unwrap();
        let proxy: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        assert_eq!(client_ip(public, &h), public.ip());
        assert_eq!(client_ip(proxy, &h), "203.0.113.9".parse::<IpAddr>().unwrap());
    }
}
