//! The single error type of the KDBX engine.
//!
//! Variants are deliberately coarse and carry no secret material: messages describe the
//! structural problem ("truncated header field"), never the bytes that were being parsed.

/// Everything that can go wrong while opening, editing or saving a vault.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KdbxError {
    /// The operating system could not supply cryptographic randomness.
    #[error("OS randomness unavailable")]
    Random,
    /// The input does not start with the KDBX magic (or is KDB1).
    #[error("not a KDBX file")]
    NotKdbx,
    /// A KDBX file whose major version this engine does not read (KDBX 2 and 3).
    #[error("unsupported KDBX version {major}.{minor}")]
    UnsupportedVersion { major: u16, minor: u16 },
    /// The composite key did not authenticate the header (HMAC mismatch).
    #[error("wrong password")]
    WrongPassword,
    /// The file is structurally damaged or violates a hostile-input limit.
    #[error("corrupt vault: {0}")]
    Corrupt(String),
    /// A valid KDBX feature that this engine deliberately does not implement.
    #[error("unsupported feature: {0}")]
    Unsupported(String),
    /// KDF parameters that are missing, malformed or outside the accepted limits.
    #[error("invalid KDF parameters: {0}")]
    InvalidKdfParameters(String),
    /// An otherwise valid parameter exceeds the tighter limits for a remote open.
    #[error("remote KDF limit exceeded: {0}")]
    RemoteKdfLimitExceeded(&'static str),
    /// A file-system failure, flattened so the error stays `Clone + Eq`.
    #[error("i/o error ({kind:?}): {message}")]
    Io {
        kind: std::io::ErrorKind,
        message: String,
    },
    /// A replacement failed, with a previous vault file retained at `path`.
    #[error("i/o error ({kind:?}): {message}; the previous vault is kept as {}", .path.file_name().unwrap_or_default().to_string_lossy())]
    VaultRetained {
        kind: std::io::ErrorKind,
        path: std::path::PathBuf,
        message: String,
    },
    /// A retained vault copy was not deleted: it no longer matches what was confirmed, or it
    /// cannot be proved to be a copy of this vault that is safe to drop. Nothing was deleted.
    #[error("retained copy not deleted: {0}")]
    RetainedCopyRefused(crate::RetainedRefusal),
    /// The vault would exceed the content limit every open enforces: it must not be written,
    /// because it could not be opened again.
    #[error("the vault would be too large to open again")]
    VaultTooLarge,
    /// The caller asked for something the data model forbids.
    #[error("invalid operation: {0}")]
    InvalidOperation(String),
}

/// Result alias used across the crate.
pub type Result<T> = std::result::Result<T, KdbxError>;
