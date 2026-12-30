//! File-only prompt labels for saved title searches.

use codex_protocol::queue_display::file_preview_alias;
use libsqlite3_sys as ffi;
use sqlx::SqliteConnection;

pub(super) async fn register(connection: &mut SqliteConnection) -> Result<(), sqlx::Error> {
    let mut handle = connection.lock_handle().await?;
    // SAFETY: SQLx holds the connection guard. The callback has static lifetime and one argument.
    let code = unsafe {
        ffi::sqlite3_create_function_v2(
            handle.as_raw_handle().as_ptr(),
            c"ccx_file_preview".as_ptr(),
            1,
            ffi::SQLITE_UTF8 | ffi::SQLITE_DETERMINISTIC | ffi::SQLITE_DIRECTONLY,
            std::ptr::null_mut(),
            Some(file_preview),
            None,
            None,
            None,
        )
    };
    if code != ffi::SQLITE_OK {
        return Err(sqlx::Error::Protocol(format!(
            "could not register the file preview function: SQLite code {code}"
        )));
    }
    Ok(())
}

unsafe extern "C" fn file_preview(
    context: *mut ffi::sqlite3_context,
    _argc: std::ffi::c_int,
    argv: *mut *mut ffi::sqlite3_value,
) {
    // SAFETY: SQLite provides one argument and keeps its UTF-8 buffer alive during the call.
    let bytes = unsafe {
        let value = *argv;
        if ffi::sqlite3_value_type(value) == ffi::SQLITE_NULL {
            return;
        }
        let text = ffi::sqlite3_value_text(value);
        if text.is_null() {
            ffi::sqlite3_result_error_nomem(context);
            return;
        }
        std::slice::from_raw_parts(text, ffi::sqlite3_value_bytes(value) as usize)
    };
    if let Some(label) = std::str::from_utf8(bytes).ok().and_then(file_preview_alias) {
        // SAFETY: SQLITE_TRANSIENT copies the length-delimited label before its buffer is dropped.
        unsafe {
            ffi::sqlite3_result_text64(
                context,
                label.as_ptr().cast(),
                label.len() as u64,
                ffi::SQLITE_TRANSIENT(),
                ffi::SQLITE_UTF8 as u8,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use codex_utils_absolute_path::test_support::PathExt;
    use tempfile::tempdir;

    #[tokio::test]
    async fn file_preview_alias_is_available_on_state_database_connections() -> anyhow::Result<()> {
        let home = tempdir()?;
        let db = crate::SqliteConfig::new_for_testing(home.path().abs())
            .open_state_db(&crate::migrations::runtime_state_migrator(), None)
            .await?;
        let prefix = format!(r"C:\home\attachments\prompt-{}", "a".repeat(64));
        let path = |name: &str| serde_json::json!(format!(r"{prefix}\{name}"));
        let preview = format!(
            "Attached file {}Attached file {}",
            path(r#"Q"4"#),
            path("費用")
        );
        let labels: (Option<String>, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT ccx_file_preview(?), ccx_file_preview(?), ccx_file_preview(NULL)",
        )
        .bind(&preview)
        .bind(format!("Read {preview}"))
        .fetch_one(&db)
        .await?;
        assert_eq!(labels, (Some(r#"Q"4, 費用"#.into()), None, None));
        Ok(())
    }
}
