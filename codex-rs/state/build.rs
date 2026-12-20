fn main() {
    // The SQLx migration macros embed the files in these directories at compile time.
    for directory in [
        "migrations",
        "goals_migrations",
        "logs_migrations",
        "memory_migrations",
        "queue_migrations",
        "rollout_images_migrations",
        "thread_history_migrations",
    ] {
        println!("cargo:rerun-if-changed={directory}");
    }
}
