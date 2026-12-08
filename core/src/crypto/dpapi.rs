use std::fs;
use std::path::Path;

use rand::RngCore;
use zeroize::Zeroizing;

use crate::crypto::secret::SecretKey;
use crate::error::{CoreError, CoreResult};

/// Seal arbitrary bytes using Windows DPAPI (`CryptProtectData` bound to the current user).
/// On non-Windows targets (used for cross-platform CI/testing), applies a clearly tagged
/// local envelope so unit/integration tests execute deterministically without Windows APIs.
#[cfg(windows)]
pub fn seal_bytes(plaintext: &[u8]) -> CoreResult<Vec<u8>> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData,
    };
    use windows::core::PCWSTR;

    let mut input_copy = Zeroizing::new(plaintext.to_vec());
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input_copy.len())
            .map_err(|_| CoreError::Crypto("DPAPI input exceeds u32::MAX".into()))?,
        pbData: input_copy.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    // SAFETY: `in_blob` points to a valid slice for the duration of `CryptProtectData`.
    // `out_blob.pbData` is allocated by Windows via LocalAlloc and freed below with `LocalFree`.
    unsafe {
        CryptProtectData(
            &in_blob,
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
        .map_err(|e| CoreError::Crypto(format!("CryptProtectData failed: {e}")))?;

        let sealed = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        let _ = LocalFree(HLOCAL(out_blob.pbData.cast()));
        Ok(sealed)
    }
}

/// Unseal bytes previously sealed with [`seal_bytes`] using Windows DPAPI (`CryptUnprotectData`).
#[cfg(windows)]
pub fn unseal_bytes(ciphertext: &[u8]) -> CoreResult<Zeroizing<Vec<u8>>> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData,
    };

    let mut input_copy = ciphertext.to_vec();
    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input_copy.len())
            .map_err(|_| CoreError::Crypto("DPAPI ciphertext exceeds u32::MAX".into()))?,
        pbData: input_copy.as_mut_ptr(),
    };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();

    // SAFETY: `in_blob` points to valid memory; `out_blob.pbData` is wiped before `LocalFree`.
    unsafe {
        CryptUnprotectData(
            &in_blob,
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
        .map_err(|e| CoreError::Crypto(format!("CryptUnprotectData failed: {e}")))?;

        let out_slice = std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize);
        let result = Zeroizing::new(out_slice.to_vec());
        // Wipe OS-allocated plaintext buffer before freeing.
        out_slice.fill(0);
        let _ = LocalFree(HLOCAL(out_blob.pbData.cast()));
        Ok(result)
    }
}

#[cfg(not(windows))]
const NON_WIN_DPAPI_MAGIC: &[u8; 8] = b"LPSV5DEV";

#[cfg(not(windows))]
pub fn seal_bytes(plaintext: &[u8]) -> CoreResult<Vec<u8>> {
    // Non-Windows test stub: XOR-obfuscated envelope with random 32-byte pad.
    // Production deployments strictly target Windows 11 DPAPI.
    let mut pad = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut pad);
    let mut out = Vec::with_capacity(8 + 32 + plaintext.len());
    out.extend_from_slice(NON_WIN_DPAPI_MAGIC);
    out.extend_from_slice(&pad);
    for (i, b) in plaintext.iter().enumerate() {
        out.push(b ^ pad[i % pad.len()]);
    }
    Ok(out)
}

#[cfg(not(windows))]
pub fn unseal_bytes(ciphertext: &[u8]) -> CoreResult<Zeroizing<Vec<u8>>> {
    if ciphertext.len() < 40 || &ciphertext[..8] != NON_WIN_DPAPI_MAGIC {
        return Err(CoreError::Crypto(
            "Invalid sealed key blob header on non-Windows target".into(),
        ));
    }
    let pad = &ciphertext[8..40];
    let body = &ciphertext[40..];
    let mut plain = Zeroizing::new(Vec::with_capacity(body.len()));
    for (i, b) in body.iter().enumerate() {
        plain.push(b ^ pad[i % pad.len()]);
    }
    Ok(plain)
}

/// Load the 256-bit SQLCipher key from `key_path` (e.g., `data/.vault_key.dpapi`),
/// or generate, seal, and persist a new CSPRNG 256-bit key if it does not yet exist.
pub fn load_or_create_vault_key(key_path: &Path) -> CoreResult<SecretKey> {
    if key_path.exists() {
        let sealed = fs::read(key_path)?;
        let raw = unseal_bytes(&sealed)?;
        if raw.len() != 32 {
            return Err(CoreError::Crypto(format!(
                "Unsealed vault key has unexpected length {} (expected 32)",
                raw.len()
            )));
        }
        let mut key_bytes = [0u8; 32];
        key_bytes.copy_from_slice(&raw);
        return Ok(SecretKey::new(key_bytes));
    }

    if let Some(parent) = key_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let mut key_bytes = Zeroizing::new([0u8; 32]);
    rand::thread_rng().fill_bytes(key_bytes.as_mut());
    let sealed = seal_bytes(key_bytes.as_ref())?;
    fs::write(key_path, sealed)?;

    Ok(SecretKey::new(*key_bytes))
}
