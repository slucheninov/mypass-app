//! How large a vault is once it is opened, measured before it is written.
//!
//! The file stores each attachment once, but opening expands every reference to it, history
//! included, and refuses more than [`MAX_VAULT_CONTENT_BYTES`] of that. The writer must use the
//! same accounting: a vault that only fits because of the deduplicated pool saves without an
//! error and never opens again. Gzip payloads also have a decompression limit. Uncompressed
//! vaults are bounded by the size of the file itself.
use crate::{
    format::{
        inner_header::{InnerHeader, InnerStreamKind},
        inner_stream::InnerStream,
        limits::{MAX_VAULT_CONTENT_BYTES, MAX_VAULT_FILE_BYTES},
        xml::{encode, pool::AttachmentPool, validate_document},
    },
    *,
};
use zeroize::Zeroizing;

/// Generous XML sizes for the parts that are not caller text, used by [`xml_bound`] only.
const NODE_BOUND: u64 = 1024;
const ITEM_BOUND: u64 = 160;
/// The longest escape of one byte (`&quot;`); base64 of a protected value is shorter.
const ESCAPE_BOUND: u64 = 6;

fn len(s: &str) -> u64 {
    (s.len() as u64)
        .saturating_mul(ESCAPE_BOUND)
        .saturating_add(ITEM_BOUND)
}

/// What a tree expands to: the attachment bytes the decoder counts, and an upper bound of the
/// XML around them.
#[derive(Clone, Copy, Default)]
struct Expanded {
    attachments: u64,
    xml: u64,
}

impl Expanded {
    fn text(&mut self, bytes: u64) {
        self.xml = self.xml.saturating_add(bytes);
    }
    fn custom(&mut self, items: &[CustomDataItem]) {
        for item in items {
            self.text(len(&item.key).saturating_add(len(&item.value)));
        }
    }
    fn extra(&mut self, extra: &[RawXml]) {
        for raw in extra {
            self.text(raw.0.len() as u64);
        }
    }
    fn group(&mut self, g: &Group) {
        self.text(NODE_BOUND.saturating_add(len(&g.name)));
        self.custom(&g.custom_data);
        self.extra(&g.extra);
        for e in &g.entries {
            self.entry(e);
        }
        for g in &g.groups {
            self.group(g);
        }
    }
    fn entry(&mut self, e: &Entry) {
        self.text(NODE_BOUND);
        for f in &e.fields {
            self.text(len(&f.key).saturating_add(len(f.value())));
        }
        for a in &e.string_arrays {
            self.text(len(&a.key));
            for v in &a.values {
                self.text(len(v));
            }
        }
        for a in &e.attachments {
            self.attachments = self.attachments.saturating_add(a.data.len() as u64);
            self.text(len(&a.name));
        }
        self.custom(&e.custom_data);
        self.extra(&e.extra);
        for h in &e.history {
            self.entry(h);
        }
    }
}

impl Database {
    /// Refuses a vault this engine would not open again (`KdbxError::VaultTooLarge`).
    pub fn check_size(&self) -> Result<()> {
        self.check_size_within(MAX_VAULT_CONTENT_BYTES)
    }

    /// [`Database::check_size`] against `limit`. Counting is linear in the number of entries and
    /// fields; only a vault close to the limit is encoded in memory to learn its exact size.
    pub fn check_size_within(&self, limit: u64) -> Result<()> {
        let size = self.expanded_size();
        if size.attachments > limit || self.payload_excess(size, limit)? > 0 {
            return Err(KdbxError::VaultTooLarge);
        }
        Ok(())
    }

    /// Validate an edit, allowing an already oversized vault to shrink in steps. Each edit must
    /// reduce an excess without increasing the other. The file writer still enforces both caps.
    pub fn check_edit_size_within(&self, previous: &Self, limit: u64) -> Result<()> {
        let next = self.expanded_size();
        let attachment_excess = next.attachments.saturating_sub(limit);
        let old = if attachment_excess > 0 {
            let old = previous.expanded_size();
            if old.attachments < next.attachments {
                return Err(KdbxError::VaultTooLarge);
            }
            Some(old)
        } else {
            None
        };
        let excess = self.payload_excess(next, limit)?;
        if attachment_excess == 0 && excess == 0 {
            return Ok(());
        }
        let old = old.unwrap_or_else(|| previous.expanded_size());
        let old_excess = previous.payload_excess(old, limit)?;
        let reduces_attachments = attachment_excess < old.attachments.saturating_sub(limit);
        if excess <= old_excess && (excess < old_excess || reduces_attachments) {
            return Ok(());
        }
        Err(KdbxError::VaultTooLarge)
    }

    fn expanded_size(&self) -> Expanded {
        let mut size = Expanded::default();
        size.group(&self.root);
        size.text(NODE_BOUND.saturating_mul(4));
        for text in [
            &self.meta.generator,
            &self.meta.database_name,
            &self.meta.database_description,
            &self.meta.default_username,
        ] {
            size.text(len(text));
        }
        size.custom(&self.meta.custom_data);
        size.extra(&self.meta.extra);
        size.text((self.deleted_objects.len() as u64).saturating_mul(ITEM_BOUND));
        size
    }

    fn payload_excess(&self, size: Expanded, limit: u64) -> Result<u64> {
        if self.wire_excess(size.attachments.saturating_add(size.xml), limit) == 0 {
            return Ok(0);
        }
        let (inner, xml) = self.encoded_payload(Zeroizing::new(vec![0; 64]))?;
        Ok(self.wire_excess(inner.encoded_len().saturating_add(xml.len()) as u64, limit))
    }

    /// The decrypted, uncompressed payload (inner header and XML), refused when opening it again
    /// would exceed `limit`.
    pub(crate) fn payload(
        &self,
        stream_key: Zeroizing<Vec<u8>>,
        limit: u64,
    ) -> Result<Zeroizing<Vec<u8>>> {
        if self.expanded_size().attachments > limit {
            return Err(KdbxError::VaultTooLarge);
        }
        let (inner, xml) = self.encoded_payload(stream_key)?;
        if self.wire_excess(inner.encoded_len().saturating_add(xml.len()) as u64, limit) > 0 {
            return Err(KdbxError::VaultTooLarge);
        }
        let mut plain = Zeroizing::new(inner.serialize());
        plain.extend_from_slice(xml.as_bytes());
        Ok(plain)
    }

    fn encoded_payload(
        &self,
        stream_key: Zeroizing<Vec<u8>>,
    ) -> Result<(InnerHeader, Zeroizing<String>)> {
        let pool = AttachmentPool::collecting(&self.root);
        let mut stream = InnerStream::new(InnerStreamKind::ChaCha20, &stream_key)?;
        let xml = Zeroizing::new(encode::encode(self, &pool, &mut stream)?);
        validate_document(xml.as_bytes())?;
        if stream.is_failed() {
            return Err(KdbxError::InvalidOperation("inner stream exhausted".into()));
        }
        let inner = InnerHeader {
            stream: InnerStreamKind::ChaCha20,
            stream_key,
            binaries: pool.binaries,
        };
        Ok((inner, xml))
    }

    fn wire_excess(&self, len: u64, limit: u64) -> u64 {
        match self.settings.compression {
            Compression::Gzip => len.saturating_sub(limit),
            Compression::None => self
                .uncompressed_file_len(len)
                .saturating_sub(MAX_VAULT_FILE_BYTES),
        }
    }

    pub(crate) fn uncompressed_file_len(&self, len: u64) -> u64 {
        // Signature, six outer field headers, cipher UUID, compression, seed, end marker,
        // header checksum and HMAC. The IV and KDF dictionary sizes depend on the settings.
        const FIXED_HEADER: u64 = 12 + 6 * 5 + 16 + 4 + 32 + 4 + 64;
        const BLOCK_HEADER: u64 = 36;
        let encrypted = match self.settings.cipher {
            Cipher::Aes256Cbc => len.saturating_add(16 - len % 16),
            Cipher::ChaCha20 => len,
        };
        let blocks = encrypted.div_ceil(crate::format::block_stream::DEFAULT_BLOCK_SIZE as u64);
        encrypted
            .saturating_add(blocks.saturating_add(1).saturating_mul(BLOCK_HEADER))
            .saturating_add(FIXED_HEADER)
            .saturating_add(self.settings.cipher.iv_len() as u64)
            .saturating_add(self.kdf_dictionary_len() as u64)
    }
}
