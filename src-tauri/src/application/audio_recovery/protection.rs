//! One independently protected PCM chunk per transaction. Never fall back to
//! writing plaintext if the current Windows account cannot protect the data.
use super::store::{unavailable, Result};

#[cfg(windows)]
pub(super) fn transform(bytes: &[u8], protect: bool) -> Result<Vec<u8>> {
    use windows::Win32::{
        Foundation::{LocalFree, HLOCAL},
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(|_| unavailable())?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // The API borrows the input for this call and allocates the returned buffer
    // with LocalAlloc. No description, machine scope, prompts or key files.
    unsafe {
        if protect {
            CryptProtectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(|_| unavailable())?;
        if output.pbData.is_null() {
            return Err(unavailable());
        }
        let value = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        let _ = LocalFree(HLOCAL(output.pbData.cast()));
        Ok(value)
    }
}

#[cfg(not(windows))]
pub(super) fn transform(_: &[u8], _: bool) -> Result<Vec<u8>> {
    Err(unavailable())
}
