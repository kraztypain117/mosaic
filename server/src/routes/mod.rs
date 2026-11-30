pub mod gifs;
pub mod messages;
pub mod spaces;
pub mod users;

use crate::gateway;
use crate::voice;
use crate::state::AppState;
use axum::{
    extract::DefaultBodyLimit,
    routing::{delete, get, patch, post, put},
    Router,
};
use tower_http::{
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
};

pub fn router(st: AppState) -> Router {
    use messages as m;
    use spaces as sp;
    use users as us;

    // Every request body is capped at 1 MB except the upload routes.
    let upload_limit = DefaultBodyLimit::max(st.cfg.max_upload_bytes() + 64 * 1024);
    let image_limit = DefaultBodyLimit::max(8 * 1024 * 1024 + 64 * 1024);

    let api = Router::new()
        // instance & auth
        .route("/instance", get(us::instance_info))
        .route("/auth/register", post(us::register))
        .route("/auth/login", post(us::login))
        .route("/auth/logout", post(us::logout))
        .route("/gateway", get(gateway::gateway))
        // users
        .route("/users/@me", get(us::me).patch(us::update_me))
        .route("/users/@me/avatar", post(us::upload_avatar).layer(image_limit.clone()).delete(us::delete_avatar))
        .route("/users/@me/sessions", get(us::list_sessions))
        .route("/users/@me/sessions/{id}", delete(us::revoke_session))
        .route("/users/{id}", get(us::get_user))
        // instance admin
        .route("/admin/users", get(us::admin_users))
        .route("/admin/users/{id}", patch(us::admin_update_user))
        .route("/admin/invites", get(us::admin_list_invites).post(us::admin_create_invite))
        // spaces
        .route("/spaces", post(sp::create_space))
        .route("/spaces/{id}", get(sp::get_space).patch(sp::update_space).delete(sp::delete_space))
        .route("/spaces/{id}/icon", post(sp::upload_icon).layer(image_limit.clone()))
        .route("/spaces/{id}/audit-log", get(sp::audit_log))
        .route("/spaces/{id}/invites", get(sp::list_invites).post(sp::create_invite))
        .route("/spaces/{id}/members/@me", delete(sp::leave_space).patch(sp::set_nickname))
        .route("/spaces/{id}/members/{uid}", delete(sp::kick_member))
        .route(
            "/spaces/{id}/members/{uid}/roles/{rid}",
            put(sp::add_member_role).delete(sp::remove_member_role),
        )
        .route("/spaces/{id}/bans", get(sp::list_bans))
        .route("/spaces/{id}/bans/{uid}", put(sp::ban_member).delete(sp::unban_member))
        .route("/spaces/{id}/roles", post(sp::create_role))
        .route("/spaces/{id}/categories", post(sp::create_category))
        .route("/spaces/{id}/channels", post(sp::create_channel))
        .route("/spaces/{id}/emojis", post(sp::upload_emoji).layer(image_limit))
        .route("/spaces/{id}/search", get(m::search))
        .route("/roles/{rid}", patch(sp::update_role).delete(sp::delete_role))
        .route("/categories/{cid}", patch(sp::update_category).delete(sp::delete_category))
        .route("/emojis/{eid}", patch(sp::rename_emoji).delete(sp::delete_emoji))
        .route("/invites/{code}", get(sp::preview_invite).post(sp::accept_invite).delete(sp::delete_invite))
        // channels & messages
        .route("/channels/{cid}", patch(sp::update_channel).delete(sp::delete_channel))
        .route("/channels/{cid}/messages", get(m::list_messages).post(m::send_message))
        .route("/channels/{cid}/typing", post(m::typing))
        .route("/channels/{cid}/ack", post(m::ack))
        .route("/channels/{cid}/pins", get(m::list_pins))
        .route("/channels/{cid}/pins/{mid}", put(m::pin).delete(m::unpin))
        .route("/messages/{mid}", patch(m::edit_message).delete(m::delete_message))
        .route(
            "/messages/{mid}/reactions/{emoji}",
            put(m::add_reaction).delete(m::remove_reaction),
        )
        .route("/attachments", post(m::upload_attachment).layer(upload_limit))
        .route("/gifs/search", get(gifs::search))
        // voice & video
        .route("/channels/{cid}/voice", post(voice::join))
        .route("/voice/@me", patch(voice::update_me).delete(voice::leave))
        .route("/spaces/{id}/voice/{uid}", patch(voice::moderate).delete(voice::kick_from_voice))
        .layer(axum::middleware::from_fn_with_state(st.clone(), crate::security::rate_limit));

    let client_dir = st.cfg.client_dir.clone();
    let spa = ServeDir::new(&client_dir).fallback(ServeFile::new(client_dir.join("index.html")));

    Router::new()
        .nest("/api", api)
        .route("/media/attachments/{id}/{secret}/{filename}", get(m::serve_attachment))
        .route("/media/e/{id}", get(m::serve_emoji))
        .nest_service("/media/avatars", ServeDir::new(st.dir("avatars")))
        .nest_service("/media/icons", ServeDir::new(st.dir("icons")))
        .nest_service("/media/emoji", ServeDir::new(st.dir("emoji")))
        .fallback_service(spa)
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(axum::middleware::from_fn(crate::security::security_headers))
        // Auth is a bearer token, never a cookie, so allowing any origin is safe and
        // lets the desktop app (app://mosaic) talk to any instance.
        .layer(CorsLayer::permissive())
        .with_state(st)
}
