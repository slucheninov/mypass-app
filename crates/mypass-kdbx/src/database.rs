//! Authenticated KDBX open pipeline.
use crate::{
    format::{
        block_stream, cipher, compression, header_auth,
        inner_header::InnerHeader,
        inner_stream::InnerStream,
        kdf::{derive_keys, CompositeKey},
        limits::{MAX_VAULT_CONTENT_BYTES, MAX_VAULT_FILE_BYTES},
        outer_header::OuterHeader,
        reader::Reader,
        xml::decode,
    },
    *,
};
use secrecy::SecretString;
use std::fmt;
use zeroize::Zeroizing;
#[derive(Clone, Debug, PartialEq)]
pub struct SaveSettings {
    pub minor_version: u16,
    pub cipher: Cipher,
    pub compression: Compression,
    pub kdf: KdfParams,
}
#[derive(Clone)]
pub struct Database {
    pub root: Group,
    pub deleted_objects: Vec<DeletedObject>,
    pub meta: Meta,
    pub settings: SaveSettings,
    pub dropped_attachment_refs: usize,
    pub dropped_protected_unknown: usize,
}
impl PartialEq for Database {
    fn eq(&self, o: &Self) -> bool {
        self.root == o.root && self.deleted_objects == o.deleted_objects && self.meta == o.meta
    }
}
impl Database {
    pub fn new(name: &str) -> Database {
        Self {
            root: Group::new(name, Timestamp::now()),
            deleted_objects: vec![],
            meta: Meta {
                database_name: name.into(),
                ..Meta::default()
            },
            settings: SaveSettings {
                minor_version: 0,
                cipher: Cipher::Aes256Cbc,
                compression: Compression::Gzip,
                kdf: KdfParams::argon2id_default(),
            },
            dropped_attachment_refs: 0,
            dropped_protected_unknown: 0,
        }
    }

    pub fn save(&self, password: &SecretString) -> Result<Vec<u8>> {
        self.save_with_limits(password, u32::MAX as usize, MAX_VAULT_CONTENT_BYTES)
    }

    fn save_with_limits(
        &self,
        password: &SecretString,
        limit: usize,
        content_limit: u64,
    ) -> Result<Vec<u8>> {
        use crate::format::{kdf::fill_random, signature::Version};
        validate_model(&self.root, 3, limit)?;
        crate::format::xml::validate_extras(
            &self.meta.extra,
            2,
            crate::format::xml::ParentKind::Meta,
        )?;
        validate_times(
            self.deleted_objects
                .iter()
                .map(|d| d.deleted_at)
                .chain(self.meta.custom_data.iter().filter_map(|c| c.last_modified)),
        )?;
        check_field_len(self.kdf_dictionary_len(), limit)?;
        for len in [32, self.settings.cipher.iv_len(), 64] {
            check_field_len(len, limit)?;
        }
        let kdf = self.settings.kdf.try_with_fresh_randomness()?;
        let mut master_seed = vec![0; 32];
        fill_random(&mut master_seed)?;
        let mut iv = vec![0; self.settings.cipher.iv_len()];
        fill_random(&mut iv)?;
        let mut inner_key = Zeroizing::new(vec![0; 64]);
        fill_random(&mut inner_key)?;
        // Before the expensive KDF: never write what `open` would refuse.
        let plain = self.payload(inner_key, content_limit)?;
        let transformed = kdf.transform(&CompositeKey::from_password(password))?;
        let keys = derive_keys(&master_seed, &transformed);
        let header = OuterHeader {
            version: Version {
                major: 4,
                minor: self.settings.minor_version,
            },
            cipher: self.settings.cipher,
            compression: self.settings.compression,
            master_seed,
            encryption_iv: iv,
            kdf_parameters: kdf.to_variant(),
            public_custom_data: None,
        };
        let mut out = header.serialize();
        let sha = header_auth::header_sha256(&out);
        let mac = header_auth::header_hmac(&out, &keys.hmac_key_base);
        out.extend(sha);
        out.extend(mac);
        let compressed = match self.settings.compression {
            Compression::None => plain,
            Compression::Gzip => Zeroizing::new(compression::gzip(&plain)?),
        };
        let encrypted = cipher::encrypt(
            self.settings.cipher,
            &keys.master_key,
            &header.encryption_iv,
            &compressed,
        )?;
        out.extend(block_stream::write(&encrypted, &keys.hmac_key_base, 0));
        if out.len() as u64 > MAX_VAULT_FILE_BYTES {
            return Err(KdbxError::VaultTooLarge);
        }
        Ok(out)
    }

    pub(crate) fn kdf_dictionary_len(&self) -> usize {
        // Generated dictionaries have fixed names and scalar values.
        match &self.settings.kdf {
            KdfParams::Argon2 { salt, .. } => salt.len().saturating_add(107),
            KdfParams::AesKdf { seed, .. } => seed.len().saturating_add(61),
        }
    }

    pub fn open(data: &[u8], password: &SecretString) -> Result<Self> {
        Self::open_with_limits(data, password, KdfLimits::LOCAL)
    }

    /// Authenticate and decode a vault using the selected KDF limits.
    pub fn open_with_limits(
        data: &[u8],
        password: &SecretString,
        limits: KdfLimits,
    ) -> Result<Self> {
        if data.len() as u64 > MAX_VAULT_FILE_BYTES {
            return Err(KdbxError::VaultTooLarge);
        }
        let (header, offset) = OuterHeader::parse(data)?;
        let raw = data
            .get(..offset)
            .ok_or_else(|| KdbxError::Corrupt("header offset".into()))?;
        let mut reader = Reader::new(
            data.get(offset..)
                .ok_or_else(|| KdbxError::Corrupt("header offset".into()))?,
        );
        let sha = reader.bytes(32)?;
        let mac = reader.bytes(32)?;
        // Key-independent integrity and KDF limits precede any expensive derivation (R10).
        header_auth::verify_sha256(raw, sha)?;
        let kdf = KdfParams::from_variant(&header.kdf_parameters)?;
        limits.check(&kdf)?;
        let transformed = kdf.transform(&CompositeKey::from_password(password))?;
        let keys = derive_keys(&header.master_seed, &transformed);
        header_auth::verify_hmac(raw, &keys.hmac_key_base, mac)?;
        let blocks = reader.bytes(reader.remaining())?;
        // Authenticate every block before touching the outer cipher (no padding oracle).
        let encrypted = Zeroizing::new(block_stream::read(blocks, &keys.hmac_key_base)?);
        let decrypted = Zeroizing::new(cipher::decrypt(
            header.cipher,
            &keys.master_key,
            &header.encryption_iv,
            &encrypted,
        )?);
        let plain = match header.compression {
            Compression::None => decrypted,
            Compression::Gzip => Zeroizing::new(compression::gunzip(&decrypted)?),
        };
        let (inner, offset) = InnerHeader::parse(&plain)?;
        let mut stream = InnerStream::new(inner.stream, &inner.stream_key)?;
        let decoded = decode::decode(
            plain
                .get(offset..)
                .ok_or_else(|| KdbxError::Corrupt("inner offset".into()))?,
            &inner.binaries,
            &mut |v| stream.apply(v),
        )?;
        if stream.is_failed() {
            return Err(KdbxError::Corrupt("inner stream exhausted".into()));
        }
        Ok(Self {
            root: decoded.root,
            meta: decoded.meta,
            deleted_objects: decoded.deleted_objects,
            settings: SaveSettings {
                minor_version: header.version.minor,
                cipher: header.cipher,
                compression: header.compression,
                kdf,
            },
            dropped_attachment_refs: decoded.dropped_attachment_refs,
            dropped_protected_unknown: decoded.dropped_protected_unknown,
        })
    }
}
fn check_field_len(len: usize, limit: usize) -> Result<()> {
    if len > limit {
        return Err(KdbxError::InvalidOperation("header field size".into()));
    }
    Ok(())
}
fn validate_model(g: &Group, depth: usize, limit: usize) -> Result<()> {
    // Imported groups can be deeper than the editing policy allows. The XML parser's cap
    // applies to their actual serialized elements, including the Times children.
    if depth.saturating_add(2) > crate::format::limits::MAX_XML_DEPTH {
        return Err(KdbxError::InvalidOperation("XML depth".into()));
    }
    crate::format::xml::validate_extras(&g.extra, depth, crate::format::xml::ParentKind::Group)?;
    validate_times(
        [g.created, g.modified, g.accessed, g.location_changed]
            .into_iter()
            .chain(g.expiry_time)
            .chain(g.custom_data.iter().filter_map(|c| c.last_modified)),
    )?;
    for e in &g.entries {
        validate_entry(e, depth + 1, limit)?;
    }
    for g in &g.groups {
        validate_model(g, depth + 1, limit)?;
    }
    Ok(())
}
impl Database {
    /// Checks the depth of the XML this model would write, including preserved elements.
    pub fn check_xml_depth(&self) -> Result<()> {
        ensure_xml_depth(self.xml_depth())
    }

    /// Refuses an edit after which the XML elements would nest deeper than the reader accepts.
    /// Imported groups may leave no room for an entry or its history below them, and the save
    /// would only fail later, with the edit already live. A vault that is already too deep
    /// accepts edits that do not deepen it.
    pub fn check_edit_depth(&self, previous: &Self) -> Result<()> {
        let next = self.xml_depth();
        ensure_xml_depth(next).or_else(|error| {
            if next <= previous.xml_depth() {
                Ok(())
            } else {
                Err(error)
            }
        })
    }

    fn xml_depth(&self) -> usize {
        group_xml_depth(&self.root, ROOT_GROUP_DEPTH)
            .max(2 + crate::format::xml::extras_depth(&self.meta.extra))
    }
}
fn ensure_xml_depth(depth: usize) -> Result<()> {
    if depth > crate::format::limits::MAX_XML_DEPTH {
        return Err(KdbxError::InvalidOperation("XML depth".into()));
    }
    Ok(())
}
/// `KeePassFile/Root/Group`.
const ROOT_GROUP_DEPTH: usize = 3;
/// The deepest element the model writes for a node at `depth` itself: `Times` and `String` have
/// children, and custom data adds `CustomData/Item/Key`.
fn node_xml_depth(depth: usize, custom_data: &[CustomDataItem], extra: &[crate::RawXml]) -> usize {
    let known = if custom_data.is_empty() { 2 } else { 3 };
    depth.saturating_add(known.max(crate::format::xml::extras_depth(extra)))
}
fn group_xml_depth(g: &Group, depth: usize) -> usize {
    let entries = g.entries.iter().map(|e| entry_xml_depth(e, depth + 1));
    let groups = g.groups.iter().map(|g| group_xml_depth(g, depth + 1));
    entries
        .chain(groups)
        .fold(node_xml_depth(depth, &g.custom_data, &g.extra), usize::max)
}
fn entry_xml_depth(e: &Entry, depth: usize) -> usize {
    e.history
        .iter()
        .map(|h| entry_xml_depth(h, depth + 2))
        .fold(node_xml_depth(depth, &e.custom_data, &e.extra), usize::max)
}
fn validate_times(ts: impl Iterator<Item = Timestamp>) -> Result<()> {
    for t in ts {
        t.0.checked_add(Timestamp::EPOCH_OFFSET_SECS)
            .ok_or_else(|| KdbxError::InvalidOperation("timestamp overflow".into()))?;
    }
    Ok(())
}
fn validate_entry(e: &Entry, depth: usize, limit: usize) -> Result<()> {
    if depth > crate::format::limits::MAX_XML_DEPTH {
        return Err(KdbxError::InvalidOperation("XML depth".into()));
    }
    crate::format::xml::validate_extras(&e.extra, depth, crate::format::xml::ParentKind::Entry)?;
    validate_times(
        [e.created, e.modified, e.accessed, e.location_changed]
            .into_iter()
            .chain(e.expiry_time)
            .chain(e.custom_data.iter().filter_map(|c| c.last_modified)),
    )?;
    for a in &e.attachments {
        check_field_len(
            a.data
                .len()
                .checked_add(1)
                .ok_or_else(|| KdbxError::InvalidOperation("header field size".into()))?,
            limit,
        )?;
    }
    for e in &e.history {
        validate_entry(e, depth + 2, limit)?;
    }
    Ok(())
}
impl fmt::Debug for Database {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fn counts(g: &Group) -> (usize, usize) {
            g.groups.iter().fold((g.entries.len(), 1), |(e, n), g| {
                let (a, b) = counts(g);
                (e + a, n + b)
            })
        }
        let (e, g) = counts(&self.root);
        // KDF Debug currently contains salts: format the parameter set explicitly without them.
        let kdf = match &self.settings.kdf {
            KdfParams::AesKdf { rounds, .. } => format!("AES-KDF rounds={rounds}"),
            KdfParams::Argon2 {
                variant, memory_bytes, iterations, parallelism, version, ..
            } => format!(
                "{variant:?} memory={memory_bytes} iterations={iterations} parallelism={parallelism} version={version}"
            ),
        };
        f.debug_struct("Database")
            .field("entries", &e)
            .field("groups", &g)
            .field("deleted_objects", &self.deleted_objects.len())
            .field("kdf", &kdf)
            .field("cipher", &self.settings.cipher)
            .field("compression", &self.settings.compression)
            .finish()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::format::signature::Version;
    fn make_vector(rounds: u64, bad_sha: bool) -> Vec<u8> {
        let kdf = KdfParams::AesKdf {
            seed: vec![4; 32],
            rounds,
        };
        make_vector_for(&kdf, bad_sha, rounds == 1)
    }

    fn make_vector_for(kdf: &KdfParams, bad_sha: bool, authenticate: bool) -> Vec<u8> {
        let header = OuterHeader {
            version: Version { major: 4, minor: 1 },
            cipher: Cipher::Aes256Cbc,
            compression: Compression::None,
            master_seed: vec![5; 32],
            encryption_iv: vec![6; 16],
            kdf_parameters: kdf.to_variant(),
            public_custom_data: None,
        };
        let mut raw = header.serialize();
        let mut sha = header_auth::header_sha256(&raw);
        if bad_sha {
            sha[0] ^= 1;
        }
        let mac = if authenticate {
            let transformed = kdf
                .transform(&CompositeKey::from_password(&SecretString::from(
                    "password",
                )))
                .unwrap();
            header_auth::header_hmac(
                &raw,
                &derive_keys(&header.master_seed, &transformed).hmac_key_base,
            )
        } else {
            [0; 32]
        };
        raw.extend(sha);
        raw.extend(mac);
        // Bad MAC and one-byte ciphertext: decrypting this first would report outer-cipher failure.
        raw.extend([0; 32]);
        raw.extend(1_u32.to_le_bytes());
        raw.push(0);
        raw
    }
    #[test]
    fn block_authentication_precedes_decryption_and_wrong_password_stops_at_header() {
        let wire = make_vector(1, false);
        let err = Database::open(&wire, &SecretString::from("password")).unwrap_err();
        assert!(matches!(err,KdbxError::Corrupt(ref s) if s.contains("HMAC")));
        assert_eq!(
            Database::open(&wire, &SecretString::from("nope")),
            Err(KdbxError::WrongPassword)
        );
    }
    #[test]
    fn header_sha_and_kdf_limits_precede_transform() {
        let rounds = 1_000_000_001;
        let result = Database::open(&make_vector(rounds, true), &SecretString::from("x"));
        assert!(matches!(result, Err(KdbxError::Corrupt(ref s)) if s == "header checksum"));
        assert!(matches!(
            Database::open(&make_vector(rounds, false), &SecretString::from("x")),
            Err(KdbxError::InvalidKdfParameters(_))
        ));
    }
    #[test]
    fn remote_kdf_cost_boundaries_are_checked_before_derivation() {
        let gib = 1024 * 1024 * 1024;
        let argon2 = |memory_bytes, iterations| KdfParams::Argon2 {
            salt: vec![0; 32],
            version: 0x13,
            variant: Argon2Variant::Id,
            memory_bytes,
            iterations,
            parallelism: 16,
        };
        let aes = |rounds| KdfParams::AesKdf {
            seed: vec![0; 32],
            rounds,
        };
        let limits = KdfLimits::remote(None);
        let cases = [
            ("Argon2 memory", argon2(gib, 1), argon2(gib + 1024, 1)),
            ("Argon2 work", argon2(gib / 4, 16), argon2(gib / 4, 17)),
            ("AES-KDF rounds", aes(300_000_000), aes(300_000_001)),
        ];
        for (parameter, at_limit, above_limit) in cases {
            assert!(KdfParams::from_variant(&at_limit.to_variant()).is_ok());
            assert_eq!(limits.check(&at_limit), Ok(()), "{parameter}");
            assert!(KdfParams::from_variant(&above_limit.to_variant()).is_ok());
            let wire = make_vector_for(&above_limit, false, false);
            assert_eq!(
                Database::open_with_limits(&wire, &"pw".into(), limits),
                Err(KdbxError::RemoteKdfLimitExceeded(parameter)),
            );
        }

        // Weighted work allows high iteration counts at the costs used by KeePassXC.
        assert_eq!(limits.check(&argon2(64 * 1024 * 1024, 48)), Ok(()));
    }

    #[test]
    fn automatic_kdf_budget_uses_authenticated_cost_per_dimension() {
        let gib = 1024 * 1024 * 1024;
        let argon2 = |memory_bytes, iterations| KdfParams::Argon2 {
            salt: vec![0; 32],
            version: 0x13,
            variant: Argon2Variant::Id,
            memory_bytes,
            iterations,
            parallelism: 16,
        };
        let aes = |rounds| KdfParams::AesKdf {
            seed: vec![0; 32],
            rounds,
        };
        let authenticated = argon2(2 * gib, 3);
        let limits = KdfLimits::remote(Some(&authenticated));
        assert!(KdfLimits::remote(None).check(&authenticated).is_err());
        assert_eq!(limits.check(&authenticated), Ok(()));
        assert_eq!(limits.check(&argon2(gib, 6)), Ok(()));
        assert_eq!(
            limits.check(&argon2(2 * gib + 1024, 1)),
            Err(KdbxError::RemoteKdfLimitExceeded("Argon2 memory"))
        );
        assert_eq!(
            limits.check(&argon2(gib, 7)),
            Err(KdbxError::RemoteKdfLimitExceeded("Argon2 work"))
        );
        assert!(limits.check(&aes(300_000_001)).is_err());

        let authenticated = aes(500_000_000);
        let limits = KdfLimits::remote(Some(&authenticated));
        assert_eq!(limits.check(&authenticated), Ok(()));
        assert_eq!(
            limits.check(&aes(500_000_001)),
            Err(KdbxError::RemoteKdfLimitExceeded("AES-KDF rounds"))
        );
        assert!(limits.check(&argon2(2 * gib, 1)).is_err());
    }

    #[test]
    fn a_recorded_cost_raises_each_dimension_of_the_budget_independently() {
        use crate::KdfCost;
        let gib = 1024 * 1024 * 1024;
        let argon2 = |memory_bytes, iterations| KdfParams::Argon2 {
            salt: vec![0; 32],
            version: 0x13,
            variant: Argon2Variant::Id,
            memory_bytes,
            iterations,
            parallelism: 2,
        };
        let lowered = KdfCost::of(&argon2(64 * 1024 * 1024, 3));
        let recorded = KdfCost::of(&argon2(2 * gib, 3));
        let both = lowered.max(recorded);
        assert_eq!(both, recorded);
        let limits = KdfLimits::remote_cost(both);
        assert_eq!(limits.check(&argon2(2 * gib, 3)), Ok(()));
        assert!(KdfLimits::remote_cost(lowered)
            .check(&argon2(2 * gib, 3))
            .is_err());
        assert!(limits.check(&argon2(2 * gib + 1024, 3)).is_err());
        // The other family keeps the default ceiling.
        assert!(limits
            .check(&KdfParams::AesKdf {
                seed: vec![0; 32],
                rounds: 300_000_001,
            })
            .is_err());
        assert_eq!(
            KdfLimits::remote_cost(KdfCost::default()),
            KdfLimits::remote(None)
        );
        assert_eq!(
            KdfLimits::remote(Some(&argon2(2 * gib, 3))),
            KdfLimits::remote_cost(recorded)
        );
        // An exact ceiling below the defaults (what tests of automatic opens use).
        let tight = KdfLimits::within(KdfCost::of(&argon2(8 * 1024 * 1024, 1)));
        assert_eq!(tight.check(&argon2(8 * 1024 * 1024, 1)), Ok(()));
        assert!(tight.check(&argon2(16 * 1024 * 1024, 1)).is_err());
    }

    #[test]
    fn remote_profile_opens_a_vault_with_the_app_defaults() {
        let db = Database::new("default KDF");
        let password = SecretString::from("pw");
        let bytes = db.save(&password).unwrap();
        assert_eq!(
            Database::open_with_limits(&bytes, &password, KdfLimits::remote(None)),
            Ok(db),
        );
    }

    #[test]
    fn trailing_data_after_authenticated_terminator_is_corrupt() {
        let data = include_bytes!("../tests/fixtures/aeskdf-aes256-none.kdbx");
        let mut wire = data.to_vec();
        wire.push(0);
        let result = Database::open(&wire, &SecretString::from("TestMasterPass123"));
        assert!(matches!(result, Err(KdbxError::Corrupt(ref s)) if s == "trailing block data"));
    }
}

#[cfg(test)]
mod save_tests {
    use super::*;
    use crate::format::{inner_header::InnerHeader, signature::Version};
    fn make_db() -> Database {
        let mut db = Database::new("root");
        db.settings.kdf = KdfParams::AesKdf {
            seed: vec![0; 32],
            rounds: 1,
        };
        db
    }
    fn parse_headers(data: &[u8], p: &SecretString) -> (OuterHeader, InnerHeader) {
        let (h, n) = OuterHeader::parse(data).unwrap();
        let kdf = KdfParams::from_variant(&h.kdf_parameters).unwrap();
        let t = kdf.transform(&CompositeKey::from_password(p)).unwrap();
        let keys = derive_keys(&h.master_seed, &t);
        let encrypted = block_stream::read(&data[n + 64..], &keys.hmac_key_base).unwrap();
        let plain =
            cipher::decrypt(h.cipher, &keys.master_key, &h.encryption_iv, &encrypted).unwrap();
        let plain = match h.compression {
            Compression::None => plain,
            Compression::Gzip => compression::gunzip(&plain).unwrap(),
        };
        (h, InnerHeader::parse(&plain).unwrap().0)
    }
    #[test]
    fn every_save_uses_fresh_randomness() {
        let db = make_db();
        let p = SecretString::from("p");
        let (a, ai) = parse_headers(&db.save(&p).unwrap(), &p);
        let (b, bi) = parse_headers(&db.save(&p).unwrap(), &p);
        assert_ne!(a.master_seed, b.master_seed);
        assert_ne!(a.encryption_iv, b.encryption_iv);
        assert_ne!(a.kdf_parameters, b.kdf_parameters);
        assert_ne!(ai.stream_key, bi.stream_key);
    }
    #[test]
    fn new_database_writes_documented_kdf_defaults() {
        let db = Database::new("new");
        let p = SecretString::from("p");
        let data = db.save(&p).unwrap();
        // Independent wire scan: do not use the production header/dictionary parsers here.
        assert_eq!(&data[8..12], &[0, 0, 4, 0]);
        let mut fields = std::collections::HashMap::new();
        let mut offset = 12;
        loop {
            let id = data[offset];
            let len = u32::from_le_bytes(data[offset + 1..offset + 5].try_into().unwrap()) as usize;
            offset += 5;
            let value = &data[offset..offset + len];
            offset += len;
            fields.insert(id, value);
            if id == 0 {
                break;
            }
        }
        assert_eq!(
            fields[&2],
            &[
                0x31, 0xc1, 0xf2, 0xe6, 0xbf, 0x71, 0x43, 0x50, 0xbe, 0x58, 0x05, 0x21, 0x6a, 0xfc,
                0x5a, 0xff
            ]
        );
        assert_eq!(fields[&3], &1u32.to_le_bytes());
        let dict = fields[&11];
        assert_eq!(&dict[..2], &[0, 1]);
        let mut offset = 2;
        let mut entries = std::collections::HashMap::new();
        while dict[offset] != 0 {
            let tag = dict[offset];
            offset += 1;
            let key_len = u32::from_le_bytes(dict[offset..offset + 4].try_into().unwrap()) as usize;
            offset += 4;
            let key = &dict[offset..offset + key_len];
            offset += key_len;
            let len = u32::from_le_bytes(dict[offset..offset + 4].try_into().unwrap()) as usize;
            offset += 4;
            entries.insert(key, (tag, &dict[offset..offset + len]));
            offset += len;
        }
        assert_eq!(
            entries[b"$UUID".as_slice()],
            (
                0x42,
                [
                    0x9e, 0x29, 0x8b, 0x19, 0x56, 0xdb, 0x47, 0x73, 0xb2, 0x3d, 0xfc, 0x3e, 0xc6,
                    0xf0, 0xa1, 0xe6
                ]
                .as_slice()
            )
        );
        for (key, expected) in [(b"M", 64 * 1024 * 1024u64), (b"I", 3u64)] {
            assert_eq!(
                entries[key.as_slice()],
                (0x05, expected.to_le_bytes().as_slice())
            );
        }
        for (key, expected) in [(b"P", 2u32), (b"V", 0x13u32)] {
            assert_eq!(
                entries[key.as_slice()],
                (0x04, expected.to_le_bytes().as_slice())
            );
        }
        let (salt_tag, salt) = entries[b"S".as_slice()];
        assert_eq!(salt_tag, 0x42);
        assert_eq!(salt.len(), 32);
        let (h, _) = OuterHeader::parse(&data).unwrap();
        assert_eq!(h.version, Version { major: 4, minor: 0 });
        assert_eq!(h.cipher, Cipher::Aes256Cbc);
        assert_eq!(h.compression, Compression::Gzip);
        match KdfParams::from_variant(&h.kdf_parameters).unwrap() {
            KdfParams::Argon2 {
                variant,
                salt,
                memory_bytes,
                iterations,
                parallelism,
                version,
            } => {
                assert_eq!(variant, Argon2Variant::Id);
                assert_eq!(salt.len(), 32);
                assert_eq!(memory_bytes, 64 * 1024 * 1024);
                assert_eq!(iterations, 3);
                assert_eq!(parallelism, 2);
                assert_eq!(version, 0x13);
            }
            _ => panic!("not Argon2"),
        }
    }
    #[test]
    fn header_field_size_is_checked_before_serialization() {
        let mut db = make_db();
        let p = SecretString::from("p");
        let mut e = Entry::new(Timestamp(0));
        e.attachments.push(Attachment {
            name: "large".into(),
            data: vec![7; 128],
            protected: false,
        });
        db.root.entries.push(e);
        assert!(db
            .save_with_limits(&p, 129, MAX_VAULT_CONTENT_BYTES)
            .is_ok());
        assert!(
            matches!(db.save_with_limits(&p, 128, MAX_VAULT_CONTENT_BYTES),Err(KdbxError::InvalidOperation(ref s)) if s=="header field size")
        );
    }
    #[test]
    fn kdf_dictionary_container_size_is_checked() {
        let db = make_db();
        let p = SecretString::from("p");
        assert!(db.save_with_limits(&p, 93, MAX_VAULT_CONTENT_BYTES).is_ok());
        assert!(
            matches!(db.save_with_limits(&p, 92, MAX_VAULT_CONTENT_BYTES),Err(KdbxError::InvalidOperation(ref s)) if s=="header field size")
        );
    }
    /// Opening counts the bytes behind every reference, history included, so saving must too:
    /// the deduplicated pool alone would let a vault out that never opens again.
    #[test]
    fn save_refuses_exactly_what_open_would_refuse() {
        use crate::format::{
            inner_header::InnerStreamKind,
            xml::{decode::decode_with_limit, encode, pool::AttachmentPool},
        };
        let p = SecretString::from("p");
        let mut db = make_db();
        let mut e = Entry::new(Timestamp(0));
        e.attachments.push(Attachment {
            name: "a".into(),
            data: vec![7; 10_000],
            protected: false,
        });
        e.history.push(e.clone());
        db.root.entries.push(e.clone());
        e.uuid = uuid::Uuid::new_v4();
        db.root.entries.push(e);
        // Four references to one pooled binary.
        let key = [1; 64];
        let pool = AttachmentPool::collecting(&db.root);
        let mut out = InnerStream::new(InnerStreamKind::ChaCha20, &key).unwrap();
        let xml = encode::encode(&db, &pool, &mut out).unwrap();
        assert!(
            xml.len() + 10_000 < 39_999,
            "the stored payload itself fits"
        );
        for (limit, fits) in [(39_999, false), (40_000, true)] {
            let mut stream = InnerStream::new(InnerStreamKind::ChaCha20, &key).unwrap();
            let opens = decode_with_limit(
                xml.as_bytes(),
                &pool.binaries,
                &mut |v| stream.apply(v),
                limit,
            )
            .is_ok();
            assert_eq!(opens, fits, "open at {limit}");
            assert_eq!(
                db.check_size_within(limit).is_ok(),
                fits,
                "check at {limit}"
            );
            let saved = db.save_with_limits(&p, u32::MAX as usize, limit);
            if fits {
                assert_eq!(Database::open(&saved.unwrap(), &p).unwrap(), db);
            } else {
                assert_eq!(saved, Err(KdbxError::VaultTooLarge));
            }
        }
    }
    /// The stored payload (pool, inner header and XML) has the same cap, and the cheap bound in
    /// front of the exact measurement never lets an oversized one through.
    #[test]
    fn size_check_and_save_agree_on_the_exact_payload() {
        let p = SecretString::from("p");
        let mut db = make_db();
        let mut e = Entry::new(Timestamp(0));
        e.set_field("Notes", &"\"&<".repeat(500), false);
        e.set_field("Password", &"x".repeat(500), true);
        e.attachments.push(Attachment {
            name: "a".into(),
            data: vec![7; 300],
            protected: true,
        });
        db.root.entries.push(e);
        let exact = db
            .payload(Zeroizing::new(vec![0; 64]), u64::MAX)
            .unwrap()
            .len() as u64;
        for (limit, fits) in [(exact - 1, false), (exact, true)] {
            assert_eq!(db.check_size_within(limit).is_ok(), fits);
            assert_eq!(
                db.save_with_limits(&p, u32::MAX as usize, limit).is_ok(),
                fits
            );
        }
    }

    #[test]
    fn uncompressed_vault_over_the_gzip_limit_can_be_saved_again() {
        let password = SecretString::from("p");
        let mut original = make_db();
        original.settings.compression = Compression::None;
        original.root.name = "x".repeat(12_000);
        let wire = original.save(&password).unwrap();
        let mut opened = Database::open(&wire, &password).unwrap();
        opened.meta.database_name = "Edited".into();

        let gzip_limit = 10_000;
        assert_eq!(opened.check_size_within(gzip_limit), Ok(()));
        let edited = opened
            .save_with_limits(&password, u32::MAX as usize, gzip_limit)
            .unwrap();
        let payload = opened
            .payload(Zeroizing::new(vec![0; 64]), gzip_limit)
            .unwrap();
        assert_eq!(
            opened.uncompressed_file_len(payload.len() as u64),
            edited.len() as u64
        );
        assert_eq!(Database::open(&edited, &password).unwrap(), opened);

        opened.settings.compression = Compression::Gzip;
        assert_eq!(
            opened.check_size_within(gzip_limit),
            Err(KdbxError::VaultTooLarge)
        );
        assert_eq!(
            opened.save_with_limits(&password, u32::MAX as usize, gzip_limit),
            Err(KdbxError::VaultTooLarge)
        );
    }
    #[test]
    fn unrepresentable_time_fails_to_save() {
        let mut db = make_db();
        db.root.created = Timestamp(i64::MAX);
        assert!(
            matches!(db.save(&SecretString::from("p")),Err(KdbxError::InvalidOperation(ref s)) if s=="timestamp overflow")
        );
    }
    #[test]
    fn exact_xml_depth_round_trips_one_more_fails_to_save() {
        let p = SecretString::from("p");
        // KeePassFile/Root + 93 Groups + Entry/History/Entry/String/Value = 100.
        fn make_chain(count: usize) -> Group {
            let mut g = Group::new("leaf", Timestamp(0));
            let mut e = Entry::new(Timestamp(0));
            e.set_field("Title", "leaf", false);
            let mut outer = Entry::new(Timestamp(0));
            outer.history.push(e);
            g.entries.push(outer);
            for _ in 1..count {
                let mut parent = Group::new("parent", Timestamp(0));
                parent.groups.push(g);
                g = parent;
            }
            g
        }
        let mut db = make_db();
        db.root = make_chain(93);
        let wire = db.save(&p).unwrap();
        assert_eq!(Database::open(&wire, &p).unwrap(), db);
        db.root = make_chain(94);
        assert!(matches!(db.save(&p),Err(KdbxError::InvalidOperation(ref s)) if s=="XML depth"));
    }

    /// The groups of an imported vault may be deeper than new ones, which leaves no room for the
    /// elements of an entry below them. Such an edit must be refused when it is made: accepted,
    /// it would block every later save.
    #[test]
    fn an_edit_that_cannot_be_encoded_for_its_depth_is_refused() {
        let password = SecretString::from("p");
        for (groups, history, custom, fits) in [
            (93, true, false, true),
            (94, true, false, false),
            (94, false, true, true),
            (95, false, false, true),
            (95, false, true, false),
            (96, false, false, false),
        ] {
            let mut group = Group::new("leaf", Timestamp(0));
            let leaf = group.uuid;
            for _ in 1..groups {
                let mut parent = Group::new("parent", Timestamp(0));
                parent.groups.push(group);
                group = parent;
            }
            let mut before = make_db();
            before.root = group;
            let mut after = before.clone();
            let mut entry = Entry::new(Timestamp(0));
            entry.set_field("Title", "t", false);
            if history {
                entry.history.push(entry.clone());
            }
            if custom {
                entry.custom_data.push(CustomDataItem {
                    key: "k".into(),
                    value: "v".into(),
                    last_modified: None,
                });
            }
            after.add_entry(leaf, entry, Timestamp(0)).unwrap();
            let case = (groups, history, custom);
            assert_eq!(after.save(&password).is_ok(), fits, "{case:?}: save");
            assert_eq!(
                after.check_edit_depth(&before).is_ok(),
                fits,
                "{case:?}: edit"
            );
            // A vault that is already too deep still accepts edits that do not deepen it.
            assert!(
                after.check_edit_depth(&after).is_ok(),
                "{case:?}: unchanged"
            );
            assert!(before.check_edit_depth(&after).is_ok(), "{case:?}: repair");
        }
    }

    #[test]
    fn an_edit_that_moves_preserved_xml_past_the_depth_limit_is_refused() {
        let password = SecretString::from("p");
        let mut before = make_db();
        let root = before.root_id();
        let mut parent = root;
        for _ in 0..90 {
            let group = Group::new("parent", Timestamp(0));
            let id = group.uuid;
            before.add_group(parent, group, Timestamp(0)).unwrap();
            parent = id;
        }
        let mut entry = Entry::new(Timestamp(0));
        entry.extra.push(crate::RawXml(format!(
            "{}<Leaf/>{}",
            "<Extra>".repeat(6),
            "</Extra>".repeat(6)
        )));
        let id = entry.uuid;
        before.add_entry(root, entry, Timestamp(0)).unwrap();
        let before = Database::open(&before.save(&password).unwrap(), &password).unwrap();
        let mut after = before.clone();
        after.move_entry(id, parent, Timestamp(0)).unwrap();
        assert!(after.save(&password).is_err());
        assert!(after.check_edit_depth(&before).is_err());
        assert!(after.check_edit_depth(&after).is_ok());
        assert!(before.check_edit_depth(&after).is_ok());
    }

    #[test]
    fn a_deep_group_tree_that_fits_the_xml_depth_can_be_resaved() {
        let password = SecretString::from("p");
        let mut db = make_db();
        let mut group = Group::new("leaf", Timestamp(0));
        for _ in 1..96 {
            let mut parent = Group::new("parent", Timestamp(0));
            parent.groups.push(group);
            group = parent;
        }
        db.root = group;
        // A 96-group document with normal group times reaches the XML reader's depth limit.
        let plain = db
            .payload(Zeroizing::new(vec![0; 64]), MAX_VAULT_CONTENT_BYTES)
            .unwrap();
        let (header, offset) = InnerHeader::parse(&plain).unwrap();
        let decoded = decode::decode(&plain[offset..], &header.binaries, &mut |_| {}).unwrap();
        assert_eq!(decoded.root, db.root);

        assert_eq!(
            Database::open(&db.save(&password).unwrap(), &password),
            Ok(db)
        );
    }
    #[test]
    fn unsafe_raw_extras_are_rejected_before_encoding() {
        for fragment in [
            "<Foo Protected=\"True\">AAAAAAAAAAAAAAAAAAAAAA==</Foo>",
            "<Foo><Bar Protected='Tr&#117;e'/></Foo>",
            "</Meta><Meta>",
            "<A>",
            "</A>",
            "<A></B>",
            "text only",
            "<!DOCTYPE A><A/>",
            "<A/><B>",
        ] {
            for location in 0..3 {
                let mut db = make_db();
                let mut e = Entry::new(Timestamp(0));
                e.set_field("Password", "protected secret", true);
                db.root.entries.push(e);
                let extra = RawXml(fragment.into());
                match location {
                    0 => db.meta.extra.push(extra),
                    1 => db.root.extra.push(extra),
                    _ => db.root.entries[0].extra.push(extra),
                }
                assert_eq!(
                    db.save(&SecretString::from("p")),
                    Err(KdbxError::InvalidOperation("unsafe raw XML extra".into())),
                    "location {location}, fragment {fragment}"
                );
            }
        }
    }
    // Removing the parent-name check must let these corrupt or model-changing extras save.
    #[test]
    fn shadowing_raw_extras_are_rejected_for_each_parent() {
        let cases: &[(&str, &[&str])] = &[
            (
                "meta",
                &[
                    "<Generator>evil</Generator>",
                    "<DatabaseName>evil</DatabaseName>",
                    "<DatabaseDescription/>",
                    "<DefaultUserName/>",
                    "<HistoryMaxItems>x</HistoryMaxItems>",
                    "<HistoryMaxSize>x</HistoryMaxSize>",
                    "<RecycleBinEnabled>True</RecycleBinEnabled>",
                    "<RecycleBinUUID/>",
                    "<CustomData><Item><Key>x</Key><Value>evil</Value></Item></CustomData>",
                    "<Binary/>",
                ],
            ),
            (
                "group",
                &[
                    "<UUID>notbase64</UUID>",
                    "<Extension/><UUID>notbase64</UUID>",
                    "<UUID>AQAAAAAAAAAAAAAAAAAAAA==</UUID>",
                    "<Name>renamed</Name>",
                    "<IconID>x</IconID>",
                    "<Times><CreationTime>garbage</CreationTime></Times>",
                    "<Entry/>",
                    "<Group/>",
                    "<CustomData/>",
                    "<Binary/>",
                ],
            ),
            (
                "entry",
                &[
                    "<UUID>notbase64</UUID>",
                    "<Extension/><UUID>notbase64</UUID>",
                    "<UUID>AQAAAAAAAAAAAAAAAAAAAA==</UUID>",
                    "<IconID>x</IconID>",
                    "<String><Key>Password</Key><Value>evil</Value></String>",
                    "<StringArray><Key>x</Key><Value>evil</Value></StringArray>",
                    "<Binary><Key>x</Key><Value Ref='0'/></Binary>",
                    "<Times><CreationTime>garbage</CreationTime></Times>",
                    "<CustomData/>",
                    "<History><Entry/></History>",
                ],
            ),
        ];
        for (parent, fragments) in cases {
            for fragment in *fragments {
                for history in [false, true] {
                    let mut db = make_db();
                    let mut e = Entry::new(Timestamp(0));
                    e.set_field("Password", "secret", true);
                    let extra = RawXml((*fragment).into());
                    match *parent {
                        "meta" => db.meta.extra.push(extra),
                        "group" => db.root.extra.push(extra),
                        _ if history => {
                            let mut h = Entry::new(Timestamp(0));
                            h.extra.push(extra);
                            e.history.push(h);
                        }
                        _ => e.extra.push(extra),
                    }
                    db.root.entries.push(e);
                    assert_eq!(
                        db.save(&SecretString::from("p")),
                        Err(KdbxError::InvalidOperation("unsafe raw XML extra".into())),
                        "{parent}, history={history}, {fragment}"
                    );
                }
            }
        }
    }
    #[test]
    fn xml10_invalid_raw_extras_are_rejected() {
        for fragment in [
            "<A>\u{1}</A>",
            "<A>\u{fffe}</A>",
            "<A>\u{ffff}</A>",
            "<A>&#xFFFE;</A>",
            "<A>&#xFFFF;</A>",
            "<A>&#0;</A>",
            "<A>&#xD800;</A>",
            "<A>&#x1;</A>",
            "<A>&#x110000;</A>",
            "<A a='&#xFFFE;'/>",
            "<A><![CDATA[\u{1}]]></A>",
            "<A><!--\u{fffe}--></A>",
        ] {
            let mut db = make_db();
            db.root.extra.push(RawXml(fragment.into()));
            assert_eq!(
                db.save(&SecretString::from("p")),
                Err(KdbxError::InvalidOperation("unsafe raw XML extra".into())),
                "{fragment:?}"
            );
        }
    }
    #[test]
    fn similar_names_and_xml10_valid_raw_extras_round_trip_byte_equal() {
        let fragments = [
            "<Names/>",
            "<TimesX/>",
            "<tags/>",
            "<Extension><UUID>notbase64</UUID></Extension>",
            "<A>\t\n\r😀&#9;&#10;&#13;&#x1F600;&amp;</A>",
        ];
        let mut db = make_db();
        let mut e = Entry::new(Timestamp(0));
        let mut h = Entry::new(Timestamp(0));
        for fragment in fragments {
            let extra = RawXml(fragment.into());
            db.meta.extra.push(extra.clone());
            db.root.extra.push(extra.clone());
            e.extra.push(extra.clone());
            h.extra.push(extra);
        }
        db.meta.extra.extend([
            RawXml("<MemoryProtection/>".into()),
            RawXml("<CustomIcons/>".into()),
        ]);
        // Neither name is typed on Entry; Expires is handled only inside Times.
        e.extra
            .extend([RawXml("<Notes/>".into()), RawXml("<Expires/>".into())]);
        e.history.push(h);
        db.root.entries.push(e);
        let p = SecretString::from("p");
        assert_eq!(Database::open(&db.save(&p).unwrap(), &p).unwrap(), db);
    }
    #[test]
    fn benign_raw_extras_round_trip_byte_equal_in_all_locations() {
        let fragment = RawXml("<Extension a='a&amp;b'><![CDATA[<>&]]><!--ok--><Nested Protected=\"False\" /></Extension>".into());
        let mut db = make_db();
        db.meta.extra.push(fragment.clone());
        db.root.extra.push(fragment.clone());
        let mut e = Entry::new(Timestamp(0));
        e.extra.push(fragment);
        e.set_field("Password", "protected secret", true);
        db.root.entries.push(e);
        let p = SecretString::from("p");
        assert_eq!(Database::open(&db.save(&p).unwrap(), &p).unwrap(), db);
    }
    #[test]
    fn raw_extra_depth_includes_its_containing_element() {
        let mut db = make_db();
        db.root
            .extra
            .push(RawXml(format!("{}{}", "<X>".repeat(97), "</X>".repeat(97))));
        let p = SecretString::from("p");
        assert!(db.save(&p).is_ok());
        db.root.extra[0] = RawXml(format!("{}{}", "<X>".repeat(98), "</X>".repeat(98)));
        assert_eq!(
            db.save(&p),
            Err(KdbxError::InvalidOperation("unsafe raw XML extra".into()))
        );
    }
    #[test]
    fn unknown_keepassxc_elements_survive_round_trip() {
        let mut db = make_db();
        let mut e = Entry::new(Timestamp(0));
        db.meta.extra.push(RawXml(
            "<Extension attr = 'a&amp;b'><Nested /></Extension>".into(),
        ));
        e.extra.push(RawXml(
            "<AutoType><Enabled>True</Enabled></AutoType>".into(),
        ));
        db.root.entries.push(e);
        let xml = b"<KeePassFile><Meta><Extension attr = 'a&amp;b'><Nested /></Extension></Meta><Root><Group><UUID>AAAAAAAAAAAAAAAAAAAAAA==</UUID><Name>root</Name><Entry><UUID>AQAAAAAAAAAAAAAAAAAAAA==</UUID><AutoType><Enabled>True</Enabled></AutoType></Entry></Group></Root></KeePassFile>";
        let decoded = decode::decode(xml, &[], &mut |_| {}).unwrap();
        db.meta = decoded.meta;
        db.root = decoded.root;
        assert_eq!(
            db.meta.extra,
            vec![RawXml(
                "<Extension attr = 'a&amp;b'><Nested /></Extension>".into()
            )]
        );
        assert_eq!(
            db.root.entries[0].extra,
            vec![RawXml(
                "<AutoType><Enabled>True</Enabled></AutoType>".into()
            )]
        );
        let p = SecretString::from("p");
        assert_eq!(Database::open(&db.save(&p).unwrap(), &p).unwrap(), db);
    }
}
