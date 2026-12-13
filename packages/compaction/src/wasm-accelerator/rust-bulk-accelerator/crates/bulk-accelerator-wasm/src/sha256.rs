#![forbid(unsafe_code)]

use sha2::{Digest, Sha256};

/// `"DRP\0" + u32be(16) + "ts-drp/vertex/v3"` (24 bytes).
const VERTEX_DOMAIN_PREFIX: [u8; 24] = [
    0x44, 0x52, 0x50, 0x00, 0x00, 0x00, 0x00, 0x10, 0x74, 0x73, 0x2d, 0x64, 0x72, 0x70, 0x2f, 0x76,
    0x65, 0x72, 0x74, 0x65, 0x78, 0x2f, 0x76, 0x33,
];

/// Computes audited FIPS 180-4 SHA-256(`VERTEX_DOMAIN_PREFIX || u64be(preimage.len()) || preimage`).
#[inline]
pub fn hash_vertex_preimage32(preimage: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(VERTEX_DOMAIN_PREFIX);
    hasher.update((preimage.len() as u64).to_be_bytes());
    hasher.update(preimage);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_known_domain_separated_sha256() {
        // Known vector: SHA-256("DRP\0" || u32be(16) || "ts-drp/vertex/v3" || u64be(3) || [1, 2, 3])
        let mut h = Sha256::new();
        h.update(b"DRP\0");
        h.update(16u32.to_be_bytes());
        h.update(b"ts-drp/vertex/v3");
        h.update(3u64.to_be_bytes());
        h.update([1u8, 2, 3]);
        let expected: [u8; 32] = h.finalize().into();
        assert_eq!(hash_vertex_preimage32(&[1, 2, 3]), expected);
    }
}
