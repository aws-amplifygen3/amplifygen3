use wasm_bindgen::prelude::*;

/// Validates that a regex pattern compiles with Rust's fancy-regex engine.
/// Returns Ok(()) on success, or a JsError with the parse error message.
#[wasm_bindgen]
pub fn validate_regex(pattern: &str) -> Result<(), JsError> {
    fancy_regex::Regex::new(pattern)
        .map(|_| ())
        .map_err(|e| JsError::new(&e.to_string()))
}
