use sqlx::{Sqlite, Transaction};

// Append only: the number of applied scripts is SQLite's user_version.
const SCRIPTS: &[&str] = &[
    include_str!("migrations/001_sources.sql"),
    include_str!("migrations/002_content.sql"),
    include_str!("migrations/003_sessions.sql"),
    include_str!("migrations/004_graph.sql"),
    include_str!("migrations/005_gateway.sql"),
    include_str!("migrations/006_models.sql"),
    include_str!("migrations/007_receipt.sql"),
    include_str!("migrations/008_usage.sql"),
    include_str!("migrations/009_projects.sql"),
    include_str!("migrations/010_settings.sql"),
    include_str!("migrations/011_activity.sql"),
];

pub(super) async fn apply(tx: &mut Transaction<'_, Sqlite>) -> sqlx::Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut **tx)
        .await?;
    let pending = SCRIPTS.get(version as usize..).ok_or_else(|| {
        sqlx::Error::Protocol("Database requires a newer TraceLocal release".into())
    })?;
    // Older databases need the original summary trigger replaced by the current definition.
    if version < 7 {
        sqlx::query("DROP TRIGGER IF EXISTS summarize")
            .execute(&mut **tx)
            .await?;
    }
    sqlx::raw_sql(include_str!("../schema.sql"))
        .execute(&mut **tx)
        .await?;
    for script in pending {
        sqlx::raw_sql(script).execute(&mut **tx).await?;
    }
    if !pending.is_empty() {
        sqlx::query(&format!("PRAGMA user_version={}", SCRIPTS.len()))
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn upgrades_existing_traces_without_replaying_applied_scripts() {
    let db = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(include_str!("../schema.sql"))
        .execute(&mut *tx)
        .await
        .unwrap();
    for script in &SCRIPTS[..9] {
        sqlx::raw_sql(script).execute(&mut *tx).await.unwrap();
    }
    sqlx::raw_sql(
        "PRAGMA user_version=9;
        INSERT INTO spans(trace_id,id,parent,name,kind,start,end,failed,input,output)
        VALUES ('active','one','','agent','agent',1,2,0,0,0);
        UPDATE traces SET received_at=0;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    apply(&mut tx).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO settings VALUES ('capture','on');
        INSERT INTO spans(trace_id,id,parent,name,kind,start,end,failed,input,output,error)
        VALUES ('active','two','one','step','tool',1,2,1,0,0,'Timeout');",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    apply(&mut tx).await.unwrap();
    let row: (i64, bool, String) = sqlx::query_as(
        "SELECT count,received_at>0,value FROM traces,settings WHERE trace_id='active' AND settings.name='capture'",
    ).fetch_one(&mut *tx).await.unwrap();
    assert_eq!(row, (2, true, "on".into()));
}
