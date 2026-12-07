//! Decrypt credentials stored by upstream Open Notebook.
//! New values use `pbkdf2v1:` plus Fernet. Older values use unsalted SHA-256 Fernet.
//! Plaintext is returned only when the value is not a Fernet token.
use crate::{ApiError, Result};
use aes::Aes128;
use base64::{Engine, engine::general_purpose::URL_SAFE};
use cbc::Decryptor;
use cbc::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
#[cfg(test)]
use cbc::cipher::BlockEncryptMut;
#[cfg(test)]
use cbc::Encryptor;
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use sha2::{Digest, Sha256};

pub const PBKDF2_ITERATIONS: u32 = 600_000;
const SALT: &[u8] = b"open-notebook-credential-v1";
const MARKER: &str = "pbkdf2v1:";

#[cfg(test)]
type Aes128CbcEnc = Encryptor<Aes128>;
type Aes128CbcDec = Decryptor<Aes128>;
type HmacSha256 = Hmac<Sha256>;

pub fn decrypt_credential(passphrase: &str, value: &str) -> Result<String> {
    decrypt_with_iterations(passphrase, value, PBKDF2_ITERATIONS)
}

fn decrypt_with_iterations(passphrase: &str, value: &str, iterations: u32) -> Result<String> {
    if let Some(token) = value.strip_prefix(MARKER) {
        return decrypt_fernet(&derive_pbkdf2(passphrase, iterations), token)
            .map_err(|_| ApiError::validation("版本化凭据无法解密，请检查口令"));
    }
    match decrypt_fernet(&derive_legacy(passphrase), value) {
        Ok(plain) => Ok(plain),
        Err(_) if looks_like_fernet(value) => {
            Err(ApiError::validation("这段内容像是加密凭据，但口令不正确"))
        }
        Err(_) => Ok(value.to_owned()),
    }
}

fn derive_pbkdf2(passphrase: &str, iterations: u32) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), SALT, iterations, &mut key);
    key
}

fn derive_legacy(passphrase: &str) -> [u8; 32] {
    Sha256::digest(passphrase.as_bytes()).into()
}

fn looks_like_fernet(value: &str) -> bool {
    if value.len() < 100 {
        return false;
    }
    let Ok(decoded) = URL_SAFE.decode(value) else {
        return false;
    };
    if decoded.len() < 73 {
        return false;
    }
    let ciphertext_len = decoded.len() - 1 - 8 - 16 - 32;
    ciphertext_len > 0 && ciphertext_len.is_multiple_of(16)
}

fn decrypt_fernet(key: &[u8; 32], token: &str) -> std::result::Result<String, ()> {
    let decoded = URL_SAFE.decode(token).map_err(|_| ())?;
    let plain = open_fernet(key, &decoded)?;
    String::from_utf8(plain).map_err(|_| ())
}

fn open_fernet(key: &[u8; 32], token: &[u8]) -> std::result::Result<Vec<u8>, ()> {
    if token.len() < 73 || token[0] != 0x80 {
        return Err(());
    }
    let ciphertext_len = token.len() - 57;
    if !ciphertext_len.is_multiple_of(16) {
        return Err(());
    }
    let (signed, mac) = token.split_at(token.len() - 32);
    let mut hasher = HmacSha256::new_from_slice(&key[..16]).map_err(|_| ())?;
    hasher.update(signed);
    hasher.verify_slice(mac).map_err(|_| ())?;
    let iv: [u8; 16] = signed[9..25].try_into().map_err(|_| ())?;
    let mut buffer = signed[25..].to_vec();
    let plain = Aes128CbcDec::new((&key[16..]).into(), &iv.into())
        .decrypt_padded_mut::<Pkcs7>(&mut buffer)
        .map_err(|_| ())?;
    Ok(plain.to_vec())
}

#[cfg(test)]
fn seal_fernet(key: &[u8; 32], plaintext: &[u8], timestamp: u64, iv: [u8; 16]) -> String {
    let mut body = Vec::with_capacity(25 + plaintext.len() + 16);
    body.push(0x80);
    body.extend_from_slice(&timestamp.to_be_bytes());
    body.extend_from_slice(&iv);
    let mut buffer = vec![0u8; plaintext.len() + 16];
    buffer[..plaintext.len()].copy_from_slice(plaintext);
    let encrypted = Aes128CbcEnc::new((&key[16..]).into(), &iv.into())
        .encrypt_padded_mut::<Pkcs7>(&mut buffer, plaintext.len())
        .expect("padding buffer");
    body.extend_from_slice(encrypted);
    let mut hasher = HmacSha256::new_from_slice(&key[..16]).unwrap();
    hasher.update(&body);
    body.extend_from_slice(&hasher.finalize().into_bytes());
    URL_SAFE.encode(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_fernet_tokens_decrypt() {
        let passphrase = "test-passphrase";
        let marked = "pbkdf2v1:gAAAAABrFiGtaWFDoLNRNhQobGIzUR01c00Bt59leZBwCGSKlVa_TGPuPitZ3xMAWkK3gAiKUR7nUB0MWmLGNl_vfJcEBCUDsA==";
        let legacy = "gAAAAABrFiGtR3xIU4E5-eaAa0rIKfuXRLc2W7M6h7wAG2HLgOKQuKu6_18fH_K6WI-VgkJhrliVcasyHUjo_OlbgfGADix_GQ==";
        assert_eq!(decrypt_with_iterations(passphrase, marked, 1_000).unwrap(), "sk-live-secret");
        assert_eq!(decrypt_with_iterations(passphrase, legacy, 1_000).unwrap(), "sk-legacy");
    }

    #[test]
    fn marked_values_use_pbkdf2_and_legacy_values_keep_working() {
        let passphrase = "test-passphrase";
        let marked = format!(
            "{MARKER}{}",
            seal_fernet(&derive_pbkdf2(passphrase, 1_000), b"sk-live-secret", 1, [7; 16])
        );
        assert_eq!(
            decrypt_with_iterations(passphrase, &marked, 1_000).unwrap(),
            "sk-live-secret"
        );
        let legacy = seal_fernet(&derive_legacy(passphrase), b"sk-legacy", 2, [3; 16]);
        assert_eq!(
            decrypt_with_iterations(passphrase, &legacy, 1_000).unwrap(),
            "sk-legacy"
        );
        assert_eq!(
            decrypt_with_iterations(passphrase, "sk-plain-legacy", 1_000).unwrap(),
            "sk-plain-legacy"
        );
        assert!(decrypt_with_iterations("wrong-passphrase", &marked, 1_000).is_err());
        assert!(decrypt_with_iterations(passphrase, &format!("{MARKER}aGk="), 1_000).is_err());
        assert_eq!(PBKDF2_ITERATIONS, 600_000);
        assert_ne!(derive_pbkdf2(passphrase, 1_000).to_vec(), derive_legacy(passphrase));
    }
}
