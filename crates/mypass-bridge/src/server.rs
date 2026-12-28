//! The app-side loopback server the native messaging host connects to.
//!
//! Hardening, in the order a hostile local process meets it: the listener binds `127.0.0.1` only
//! (never a wildcard, never a name that resolves), a connection beyond the cap is closed before a
//! byte is read, a connection must deliver its first complete frame (and every later frame, once
//! started) within a deadline so a stalled client cannot hold a slot, inbound frames are capped,
//! no request is served before the connection has completed a `hello` exchange, and every request
//! carries the endpoint token, compared in constant time. Malformed framing closes the connection;
//! nothing here panics on input, and nothing logs a token or a request body.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::{prelude::BASE64_STANDARD as B64, Engine};
use serde::Deserialize;
use zeroize::{Zeroize, Zeroizing};

use crate::codec::{encode_frame, FrameReader, HEADER_LEN, MAX_FRAME_BYTES};
use crate::endpoint::{
    generate_token, hello_proof, tokens_equal, Endpoint, EndpointStore, Handshake,
};
use crate::protocol::{message_type, Request, Response, WireCardNumber, WirePassword};

/// A peer nonce is 16 random bytes: 24 base64 characters with padding.
const NONCE_CHARS: usize = 24;
const NONCE_BYTES: usize = 16;
/// How often a blocked read wakes to check the shutdown flag and the deadlines.
const POLL: Duration = Duration::from_millis(100);

/// Limits of the server.
#[derive(Debug, Clone)]
pub struct ServerConfig {
    /// Simultaneous connections; the next one is closed unread.
    pub max_connections: usize,
    /// Largest inbound frame.
    pub max_frame: usize,
    /// Absolute time from accept within which a connection must complete the hello and send a
    /// request carrying the right token. Nothing resets it. After that, a half-received frame must
    /// also finish within this time; an authenticated connection may otherwise idle.
    pub first_frame_deadline: Duration,
    /// Time allowed for a write to a peer that does not read.
    pub write_timeout: Duration,
    /// Pause after a failed `accept`, so a persistent error cannot spin the listener.
    pub accept_backoff: Duration,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            max_connections: 16,
            max_frame: MAX_FRAME_BYTES,
            first_frame_deadline: Duration::from_secs(10),
            write_timeout: Duration::from_secs(5),
            accept_backoff: Duration::from_millis(50),
        }
    }
}

/// Answers one authenticated request.
pub type Handler = Arc<dyn Fn(Request) -> Response + Send + Sync>;

/// Failures of `start`.
#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    /// The loopback listener could not be created.
    #[error("bind failed: {0}")]
    Bind(String),
    /// The endpoint record could not be published.
    #[error("endpoint store: {0}")]
    Endpoint(String),
    /// The listener was bound and the record published, but the accept thread could not be
    /// started (the record is withdrawn again).
    #[error("worker thread: {0}")]
    Worker(String),
}

struct Shared {
    cfg: ServerConfig,
    token: Zeroizing<String>,
    handler: Handler,
    shutdown: AtomicBool,
    active: AtomicUsize,
    next_id: AtomicU64,
    conns: Mutex<HashMap<u64, TcpStream>>,
}

/// Releases the connection slot and forgets the stream, also when the thread panics.
struct ConnGuard {
    shared: Arc<Shared>,
    id: u64,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.shared
            .conns
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.id);
        self.shared.active.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The running server.
pub struct LoopbackServer {
    shared: Arc<Shared>,
    endpoints: Arc<EndpointStore>,
    published: Endpoint,
    addr: SocketAddr,
    listener: Mutex<Option<JoinHandle<()>>>,
}

impl LoopbackServer {
    /// Binds `127.0.0.1` on an ephemeral port, makes a fresh token and publishes the endpoint.
    ///
    /// # Errors
    /// `Bind` when the listener fails, `Endpoint` when the record cannot be stored.
    pub fn start(
        cfg: ServerConfig,
        endpoints: Arc<EndpointStore>,
        handler: Handler,
    ) -> Result<Self, ServerError> {
        let listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
            .map_err(|e| ServerError::Bind(e.to_string()))?;
        let addr = listener
            .local_addr()
            .map_err(|e| ServerError::Bind(e.to_string()))?;
        let token = generate_token();
        let started_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| i64::try_from(d.as_secs()).ok())
            .unwrap_or(0);
        let published = Endpoint {
            port: addr.port(),
            token: token.clone(),
            pid: std::process::id(),
            started_at,
        };
        endpoints
            .save(&published)
            .map_err(|e| ServerError::Endpoint(e.to_string()))?;
        let shared = Arc::new(Shared {
            cfg,
            token: Zeroizing::new(token),
            handler,
            shutdown: AtomicBool::new(false),
            active: AtomicUsize::new(0),
            next_id: AtomicU64::new(0),
            conns: Mutex::new(HashMap::new()),
        });
        let accept_shared = Arc::clone(&shared);
        let handle = std::thread::Builder::new()
            .name("bridge-accept".into())
            .spawn(move || accept_loop(&listener, &accept_shared))
            .map_err(|e| accept_spawn_failed(&endpoints, &published, &e))?;
        Ok(Self {
            shared,
            endpoints,
            published,
            addr,
            listener: Mutex::new(Some(handle)),
        })
    }

    /// The listening port.
    #[must_use]
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    /// The address the listener is bound to (always `127.0.0.1`).
    #[must_use]
    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    /// The record this server published.
    #[must_use]
    pub fn endpoint(&self) -> Endpoint {
        self.published.clone()
    }

    /// Connections currently held.
    #[must_use]
    pub fn active_connections(&self) -> usize {
        self.shared.active.load(Ordering::SeqCst)
    }

    /// Stops accepting, closes every connection and clears the stored endpoint when, and only when,
    /// it is still the one this server published (a newer launch's record is left alone).
    pub fn shutdown(&self) {
        if self.shared.shutdown.swap(true, Ordering::SeqCst) {
            return;
        }
        // Wake the blocking accept so the listener thread sees the flag.
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_secs(1));
        let handle = self
            .listener
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(h) = handle {
            let _ = h.join();
        }
        for stream in self
            .shared
            .conns
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .values()
        {
            let _ = stream.shutdown(Shutdown::Both);
        }
        clear_if_ours(&self.endpoints, &self.published);
    }
}

/// The accept thread could not be spawned after the record was published: withdraw the record
/// and name the failure a worker failure (the listener itself was fine).
fn accept_spawn_failed(
    endpoints: &EndpointStore,
    published: &Endpoint,
    e: &std::io::Error,
) -> ServerError {
    clear_if_ours(endpoints, published);
    ServerError::Worker(e.to_string())
}

/// Clears the stored record only when it is still the one this server published. `Endpoint`
/// equality compares the token with `tokens_equal`.
fn clear_if_ours(endpoints: &EndpointStore, published: &Endpoint) {
    if let Ok(Some(stored)) = endpoints.load() {
        if stored == *published {
            let _ = endpoints.clear();
        }
    }
}

impl Drop for LoopbackServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn accept_loop(listener: &TcpListener, shared: &Arc<Shared>) {
    for incoming in listener.incoming() {
        if shared.shutdown.load(Ordering::SeqCst) {
            return;
        }
        let Ok(stream) = incoming else {
            std::thread::sleep(shared.cfg.accept_backoff);
            continue;
        };
        let loopback = stream.peer_addr().is_ok_and(|p| p.ip().is_loopback());
        if !loopback || shared.active.load(Ordering::SeqCst) >= shared.cfg.max_connections {
            drop(stream);
            continue;
        }
        let Ok(registered) = stream.try_clone() else {
            continue;
        };
        let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
        shared.active.fetch_add(1, Ordering::SeqCst);
        shared
            .conns
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id, registered);
        let accepted_at = Instant::now();
        let guard = ConnGuard {
            shared: Arc::clone(shared),
            id,
        };
        let conn_shared = Arc::clone(shared);
        // A failed spawn drops the closure and with it the guard, which frees the slot.
        let _ = std::thread::Builder::new()
            .name("bridge-conn".into())
            .spawn(move || {
                let _guard = guard;
                serve(stream, &conn_shared, accepted_at);
            });
    }
}

enum Flow {
    Continue,
    Close,
}

/// Where a connection is in its handshake. Only `Authenticated` connections may idle.
/// The frame cap of a connection that has not sent its hello yet.
const PRE_HELLO_MAX_FRAME: usize = 4096;

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    New,
    HelloDone,
    Authenticated,
}

fn serve(mut stream: TcpStream, shared: &Shared, accepted_at: Instant) {
    let min_timeout = Duration::from_millis(1);
    if stream
        .set_write_timeout(Some(shared.cfg.write_timeout))
        .is_err()
    {
        return;
    }
    let _ = stream.set_nodelay(true);
    // An overflowing deadline closes the connection at once instead of panicking.
    let Some(deadline) = accepted_at.checked_add(shared.cfg.first_frame_deadline) else {
        return;
    };
    // Until the hello is done the only legal frame is the hello itself, so a peer that has not
    // proved anything can make the server buffer 4 KiB, not the full frame cap.
    let mut reader = FrameReader::new(shared.cfg.max_frame.min(PRE_HELLO_MAX_FRAME));
    let mut state = State::New;
    // Authenticated connections: when the currently half-received frame began.
    let mut partial_since: Option<Instant> = None;
    let mut fed: usize = 0;
    let mut consumed: usize = 0;
    let mut buf = Zeroizing::new(vec![0u8; 16 * 1024]);
    loop {
        if shared.shutdown.load(Ordering::SeqCst) {
            return;
        }
        // Checked on every iteration, successful reads included, so a trickle cannot outlive it.
        let timeout = if state == State::Authenticated {
            if partial_since.is_some_and(|t| t.elapsed() >= shared.cfg.first_frame_deadline) {
                return;
            }
            POLL
        } else {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return;
            }
            remaining.min(POLL)
        };
        if stream
            .set_read_timeout(Some(timeout.max(min_timeout)))
            .is_err()
        {
            return;
        }
        let n = match stream.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => continue,
            Err(_) => return,
        };
        let Some(chunk) = buf.get_mut(..n) else {
            return;
        };
        fed = fed.saturating_add(n);
        let decoded = reader.feed_zeroizing(chunk);
        chunk.zeroize();
        let frames = match decoded {
            Ok(f) => f,
            Err(_) => {
                send(&mut stream, &error("frame too large"));
                return;
            }
        };
        if !frames.is_empty() {
            partial_since = None;
        }
        for frame in &frames {
            consumed = consumed.saturating_add(frame.len().saturating_add(HEADER_LEN));
        }
        if fed > consumed && partial_since.is_none() {
            partial_since = Some(Instant::now());
        }
        for frame in frames {
            if matches!(
                handle_frame(&mut stream, shared, &frame, &mut state),
                Flow::Close
            ) {
                return;
            }
        }
        if state != State::New {
            reader.set_max(shared.cfg.max_frame);
        }
    }
}

// The derived, internally tagged Request materialises escaped strings in an intermediate
// enum buffer. Decode the password request directly so the string goes into WirePassword
// immediately. serde_json still uses its own scratch space to unescape JSON strings.
// The card requests below follow the same rule for the card number.
#[derive(Deserialize)]
struct PasswordRequest {
    token: String,
    password: WirePassword,
    pairing: Option<String>,
}

fn decode_password_request(frame: &[u8]) -> Option<Request> {
    let request: PasswordRequest = serde_json::from_slice(frame).ok()?;
    Some(Request::UnlockWithPassword {
        token: request.token,
        password: request.password,
        pairing: request.pairing,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubmittedLoginRequest {
    token: String,
    url: String,
    username: String,
    password: WirePassword,
    context: Option<crate::protocol::SubmittedLoginContext>,
    update_binding: Option<String>,
    pairing: Option<String>,
}

fn decode_submitted_login_request(frame: &[u8]) -> Option<Request> {
    if !is_json_object(frame) {
        return None;
    }
    let request: SubmittedLoginRequest = serde_json::from_slice(frame).ok()?;
    Some(Request::CheckSubmittedLogin {
        token: request.token,
        url: request.url,
        username: request.username,
        password: request.password,
        context: request.context,
        update_binding: request.update_binding,
        pairing: request.pairing,
    })
}

// A card number is a secret like the master password: `cardExists` and `saveCard` are decoded
// directly into their typed payloads, so the number goes into `WireCardNumber` without passing
// through the generic enum buffer (an escaped digit would otherwise leave a decoded copy there
// that nothing wipes). serde_json's own unescape scratch remains, as for passwords. The fields
// and their defaults mirror `Request::CardExists` and `Request::SaveCard`, which stay the typed
// and golden form; `card_decode_tests` pins that both decode every frame alike.
//
// A derived struct also accepts a JSON array in field order, which the tagged enum refuses, so
// only an object is decoded.
fn is_json_object(frame: &[u8]) -> bool {
    frame.trim_ascii_start().first() == Some(&b'{')
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardExistsRequest {
    token: String,
    number: WireCardNumber,
    checkout_url: String,
    url: String,
    #[serde(default)]
    pairing: Option<String>,
}

fn decode_card_exists_request(frame: &[u8]) -> Option<Request> {
    if !is_json_object(frame) {
        return None;
    }
    let request: CardExistsRequest = serde_json::from_slice(frame).ok()?;
    Some(Request::CardExists {
        token: request.token,
        number: request.number,
        checkout_url: request.checkout_url,
        url: request.url,
        pairing: request.pairing,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveCardRequest {
    token: String,
    number: WireCardNumber,
    #[serde(default)]
    holder: String,
    #[serde(default)]
    expiry: String,
    url: String,
    vault_binding: String,
    #[serde(default)]
    pairing: Option<String>,
}

fn decode_save_card_request(frame: &[u8]) -> Option<Request> {
    if !is_json_object(frame) {
        return None;
    }
    let request: SaveCardRequest = serde_json::from_slice(frame).ok()?;
    Some(Request::SaveCard {
        token: request.token,
        number: request.number,
        holder: request.holder,
        expiry: request.expiry,
        url: request.url,
        vault_binding: request.vault_binding,
        pairing: request.pairing,
    })
}

fn handle_frame(stream: &mut TcpStream, shared: &Shared, frame: &[u8], state: &mut State) -> Flow {
    let kind = message_type(frame);
    if matches!(kind.as_deref(), Some("hello" | "helloAck")) {
        match serde_json::from_slice::<Handshake>(frame) {
            Ok(Handshake::Hello { nonce }) => {
                // One proof per connection bounds the HMAC oracle.
                let valid = *state == State::New
                    && nonce.len() == NONCE_CHARS
                    && B64
                        .decode(nonce.as_bytes())
                        .is_ok_and(|b| b.len() == NONCE_BYTES);
                if !valid {
                    return Flow::Close;
                }
                let proof = hello_proof(&shared.token, &nonce);
                *state = State::HelloDone;
                return flow(send(
                    stream,
                    &HelloReply::Ack(Handshake::HelloAck { proof }),
                ));
            }
            // A client never sends the ack.
            Ok(Handshake::HelloAck { .. }) => return Flow::Close,
            Err(_) => {}
        }
    }
    if *state == State::New {
        send(stream, &error("hello required"));
        return Flow::Close;
    }
    let request = match kind.as_deref() {
        Some("unlockWithPassword") => decode_password_request(frame),
        Some("checkSubmittedLogin") => decode_submitted_login_request(frame),
        Some("cardExists") => decode_card_exists_request(frame),
        Some("saveCard") => decode_save_card_request(frame),
        Some(_) => serde_json::from_slice(frame).ok(),
        None => None,
    };
    let Some(request) = request else {
        if *state != State::Authenticated {
            return Flow::Close;
        }
        return flow(send(stream, &error("malformed request")));
    };
    if !tokens_equal(request.token(), &shared.token) {
        send(stream, &error("invalid token"));
        return Flow::Close;
    }
    *state = State::Authenticated;
    let handler = Arc::clone(&shared.handler);
    match catch_unwind(AssertUnwindSafe(|| handler(request))) {
        Ok(response) => flow(send(stream, &HelloReply::Resp(response))),
        Err(_) => Flow::Close,
    }
}

fn flow(ok: bool) -> Flow {
    if ok {
        Flow::Continue
    } else {
        Flow::Close
    }
}

fn error(message: &str) -> HelloReply {
    HelloReply::Resp(Response::Error {
        message: message.to_owned(),
    })
}

/// What the server writes: a handshake answer or a response.
enum HelloReply {
    Ack(Handshake),
    Resp(Response),
}

/// Frames and writes `reply`; `false` when the peer is gone or stalled. A response too large for
/// the outbound cap is replaced by an error instead of being dropped silently.
fn send(stream: &mut TcpStream, reply: &HelloReply) -> bool {
    let json = match reply {
        HelloReply::Ack(h) => serde_json::to_vec(h),
        HelloReply::Resp(r) => serde_json::to_vec(r),
    };
    // A response can carry passwords, so the serialised bytes and the frame are wiped on drop.
    let Ok(json) = json.map(Zeroizing::new) else {
        return false;
    };
    let framed = match encode_frame(&json) {
        Ok(f) => Zeroizing::new(f),
        Err(_) => {
            let Ok(small) = serde_json::to_vec(&Response::Error {
                message: "response too large".into(),
            }) else {
                return false;
            };
            match encode_frame(&small) {
                Ok(f) => Zeroizing::new(f),
                Err(_) => return false,
            }
        }
    };
    stream.write_all(&framed).is_ok() && stream.flush().is_ok()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod spawn_tests {
    use super::*;
    use mypass_platform::testing::InMemorySecretStore;

    #[test]
    fn a_failed_accept_thread_spawn_withdraws_the_record_and_is_a_worker_failure() {
        let endpoints = EndpointStore::new(InMemorySecretStore::new());
        let published = Endpoint {
            port: 40_000,
            token: generate_token(),
            pid: std::process::id(),
            started_at: 1,
        };
        endpoints.save(&published).unwrap();
        let error = accept_spawn_failed(
            &endpoints,
            &published,
            &std::io::Error::other("no threads left"),
        );
        assert!(matches!(error, ServerError::Worker(_)), "{error:?}");
        assert!(endpoints.load().unwrap().is_none(), "the record is gone");
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod card_decode_tests {
    use super::*;

    /// What the generic, internally tagged `Request` makes of the frame: the direct decoders
    /// must agree with it on every frame, accepted or refused.
    fn generic(frame: &str) -> Option<Request> {
        serde_json::from_str(frame).ok()
    }

    const CARD_EXISTS_FRAMES: &[&str] = &[
        r#"{"type":"cardExists","token":"t","number":"4111 1111 1111 1111","checkoutUrl":"https://shop.example.com/pay","url":"https://shop.example.com/done"}"#,
        // Escaped digits and every field before the tag.
        r#"{"number":"\u0034111\u00201111-1111 111\u0031","checkoutUrl":"https://a.example/p","url":"https://a.example/d","pairing":"proof","token":"t","type":"cardExists"}"#,
        r#"{"type":"cardExists","token":"t","number":"4111111111111111","checkoutUrl":"https://a.example/p","url":"https://a.example/d","pairing":null,"extra":1}"#,
        // Refused alike: a missing number, a missing URL, a number that is not a string.
        r#"{"type":"cardExists","token":"t","checkoutUrl":"https://a.example/p","url":"https://a.example/d"}"#,
        r#"{"type":"cardExists","token":"t","number":"4111111111111111","url":"https://a.example/d"}"#,
        r#"{"type":"cardExists","token":"t","number":4111111111111111,"checkoutUrl":"https://a.example/p","url":"https://a.example/d"}"#,
        r#"{"type":"cardExists","token":"t","number":"4111111111111111","number":"5555555555554444","checkoutUrl":"https://a.example/p","url":"https://a.example/d"}"#,
        // An array in field order: a derived struct would take it, the tagged enum does not.
        r#" ["t","4111111111111111","https://a.example/p","https://a.example/d"]"#,
    ];

    const SAVE_CARD_FRAMES: &[&str] = &[
        // Without holder and expiry: both default to empty.
        r#"{"type":"saveCard","token":"t","number":"4111111111111111","url":"https://a.example/d","vaultBinding":"b"}"#,
        r#"{"type":"saveCard","token":"t","number":"\u0034111111111111111","holder":"Jane \u0044oe","expiry":"12/30","url":"https://a.example/d","vaultBinding":"b","pairing":"proof"}"#,
        r#"{"holder":"Jane","url":"https://a.example/d","vaultBinding":"b","number":"4111 1111 1111 1111","token":"t","type":"saveCard"}"#,
        r#"{"type":"saveCard","token":"t","number":"4111111111111111","expiry":"","holder":"","url":"https://a.example/d","vaultBinding":"b","unknown":[1]}"#,
        // Refused alike: a missing binding, a missing number, a null holder.
        r#"{"type":"saveCard","token":"t","number":"4111111111111111","url":"https://a.example/d"}"#,
        r#"{"type":"saveCard","token":"t","url":"https://a.example/d","vaultBinding":"b"}"#,
        r#"{"type":"saveCard","token":"t","number":"4111111111111111","holder":null,"url":"https://a.example/d","vaultBinding":"b"}"#,
        r#"["t","4111111111111111","","","https://a.example/d","b"]"#,
    ];

    #[test]
    fn card_exists_decodes_like_the_generic_request() {
        for frame in CARD_EXISTS_FRAMES {
            assert_eq!(
                decode_card_exists_request(frame.as_bytes()),
                generic(frame),
                "{frame}"
            );
        }
        let Some(Request::CardExists {
            number, pairing, ..
        }) = decode_card_exists_request(CARD_EXISTS_FRAMES[1].as_bytes())
        else {
            panic!("expected cardExists");
        };
        assert_eq!(number.as_str(), "4111 1111-1111 1111");
        assert_eq!(pairing.as_deref(), Some("proof"));
        assert_eq!(
            CARD_EXISTS_FRAMES
                .iter()
                .filter(|f| decode_card_exists_request(f.as_bytes()).is_none())
                .count(),
            5
        );
    }

    #[test]
    fn save_card_decodes_like_the_generic_request() {
        for frame in SAVE_CARD_FRAMES {
            assert_eq!(
                decode_save_card_request(frame.as_bytes()),
                generic(frame),
                "{frame}"
            );
        }
        let Some(Request::SaveCard {
            number,
            holder,
            expiry,
            vault_binding,
            pairing,
            ..
        }) = decode_save_card_request(SAVE_CARD_FRAMES[0].as_bytes())
        else {
            panic!("expected saveCard");
        };
        assert_eq!(number.as_str(), "4111111111111111");
        assert_eq!((holder.as_str(), expiry.as_str()), ("", ""));
        assert_eq!((vault_binding.as_str(), pairing), ("b", None));
        let Some(Request::SaveCard {
            number,
            holder,
            expiry,
            ..
        }) = decode_save_card_request(SAVE_CARD_FRAMES[1].as_bytes())
        else {
            panic!("expected saveCard");
        };
        assert_eq!(number.as_str(), "4111111111111111");
        assert_eq!((holder.as_str(), expiry.as_str()), ("Jane Doe", "12/30"));
        assert_eq!(
            SAVE_CARD_FRAMES
                .iter()
                .filter(|f| decode_save_card_request(f.as_bytes()).is_none())
                .count(),
            4
        );
    }
}
