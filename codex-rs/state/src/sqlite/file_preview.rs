//! Literal saved-title search, including the displayed names of uploaded files.

use codex_protocol::queue_display::file_preview_alias;
use codex_protocol::queue_display::matches_session_label;
use libsqlite3_sys as ffi;
use memchr::memmem::Finder;
use sqlx::SqliteConnection;
use std::ffi::c_void;

pub(super) async fn register(connection: &mut SqliteConnection) -> Result<(), sqlx::Error> {
    let mut handle = connection.lock_handle().await?;
    type Function = unsafe extern "C" fn(
        *mut ffi::sqlite3_context,
        std::ffi::c_int,
        *mut *mut ffi::sqlite3_value,
    );
    for (name, argc, function) in [
        (c"ccx_title_matches", 4, title_matches as Function),
        (c"ccx_exact_label", 3, exact_label as Function),
    ] {
        // SAFETY: The guard keeps the connection open. Each callback accepts its declared arity.
        let code = unsafe {
            ffi::sqlite3_create_function_v2(
                handle.as_raw_handle().as_ptr(),
                name.as_ptr(),
                argc,
                ffi::SQLITE_UTF8 | ffi::SQLITE_DETERMINISTIC | ffi::SQLITE_DIRECTONLY,
                std::ptr::null_mut(),
                Some(function),
                None,
                None,
                None,
            )
        };
        if code != ffi::SQLITE_OK {
            return Err(sqlx::Error::Protocol(format!(
                "could not register {name:?}: SQLite code {code}"
            )));
        }
    }
    Ok(())
}

unsafe extern "C" fn title_matches(
    context: *mut ffi::sqlite3_context,
    _argc: std::ffi::c_int,
    argv: *mut *mut ffi::sqlite3_value,
) {
    // SAFETY: These four arguments live for this callback.
    let values = unsafe { &*argv.cast::<[*mut ffi::sqlite3_value; 4]>() };
    let Some([name, title, preview, Some(term)]) = (unsafe { text_arguments(context, values) })
    else {
        return;
    };
    // SAFETY: SQLite scopes this pointer to the current value of argument 3.
    let cached = unsafe { ffi::sqlite3_get_auxdata(context, 3) }.cast::<Finder<'static>>();
    let created = cached
        .is_null()
        .then(|| Box::new(Finder::new(term).into_owned()));
    // SAFETY: Only this callback installs auxiliary data for argument 3.
    let finder = created.as_deref().unwrap_or_else(|| unsafe { &*cached });
    let matches = [name, title, preview]
        .into_iter()
        .flatten()
        .any(|text| finder.find(text).is_some())
        || preview
            .filter(|text| text.starts_with(b"Attached file \""))
            .and_then(|text| std::str::from_utf8(text).ok())
            .and_then(file_preview_alias)
            .is_some_and(|alias| finder.find(alias.as_bytes()).is_some());
    // SAFETY: SQLite copies the result and takes ownership of the boxed matcher.
    unsafe {
        ffi::sqlite3_result_int(context, i32::from(matches));
        if let Some(finder) = created {
            ffi::sqlite3_set_auxdata(context, 3, Box::into_raw(finder).cast(), Some(drop_finder));
        }
    }
}

unsafe extern "C" fn exact_label(
    context: *mut ffi::sqlite3_context,
    _argc: std::ffi::c_int,
    argv: *mut *mut ffi::sqlite3_value,
) {
    // SAFETY: These three arguments live for this callback.
    let values = unsafe { &*argv.cast::<[*mut ffi::sqlite3_value; 3]>() };
    let Some([name, preview, Some(term)]) = (unsafe { text_arguments(context, values) }) else {
        return;
    };
    let text = |value| std::str::from_utf8(value).ok();
    let matches = text(term).is_some_and(|label| {
        matches_session_label(
            name.and_then(text),
            preview.and_then(text).unwrap_or_default(),
            label,
        )
    });
    // SAFETY: SQLite copies the scalar result.
    unsafe { ffi::sqlite3_result_int(context, i32::from(matches)) };
}

unsafe fn text_arguments<'a, const N: usize>(
    context: *mut ffi::sqlite3_context,
    values: &'a [*mut ffi::sqlite3_value; N],
) -> Option<[Option<&'a [u8]>; N]> {
    let mut fields = [None; N];
    for (field, value) in fields.iter_mut().zip(values) {
        // SAFETY: SQLite keeps the argument's UTF-8 bytes alive for this invocation.
        unsafe {
            if ffi::sqlite3_value_type(*value) == ffi::SQLITE_NULL {
                continue;
            }
            let text = ffi::sqlite3_value_text(*value);
            if text.is_null() {
                ffi::sqlite3_result_error_nomem(context);
                return None;
            }
            *field = Some(std::slice::from_raw_parts(
                text,
                ffi::sqlite3_value_bytes(*value) as usize,
            ));
        }
    }
    Some(fields)
}

unsafe extern "C" fn drop_finder(data: *mut c_void) {
    // SAFETY: sqlite3_set_auxdata invokes this once for its boxed Finder.
    unsafe {
        drop(Box::from_raw(data.cast::<Finder<'static>>()));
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
        for (query, expected) in [
            (r#"Q"4, 費用"#, true),
            ("missing", false),
            ("prompt-", true),
            ("independent", true),
            ("Independent", false),
            ("\0inside", true),
        ] {
            let matched: bool = sqlx::query_scalar("SELECT ccx_title_matches(NULL, ?, ?, ?)")
                .bind("independent\0inside")
                .bind(&preview)
                .bind(query)
                .fetch_one(&db)
                .await?;
            assert_eq!(matched, expected);
        }
        let matches: Vec<bool> = sqlx::query_scalar(
            "WITH inputs(name, title, preview, term) AS (VALUES
             ('Named', '', '', 'Named'), (NULL, 'label', NULL, 'gone'),
             (NULL, 'label', NULL, 'label'), (NULL, '', 'raw', ''),
             (NULL, NULL, ?, ?), (NULL, '', ?, 'Q4'))
             SELECT ccx_title_matches(name, title, preview, term) FROM inputs",
        )
        .bind(format!("Read {preview}"))
        .bind(r#"Q"4, 費用"#)
        .bind(&preview)
        .fetch_all(&db)
        .await?;
        assert_eq!(matches, [true, false, true, true, false, false]);
        Ok(())
    }
}
