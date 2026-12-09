use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid hlc: {0}")]
    BadHlc(String),
    #[error("unknown entity: {0}")]
    UnknownEntity(String),
    #[error("unknown field {entity}.{field}")]
    UnknownField { entity: String, field: String },
    #[error("bad value for {entity}.{field}: {reason}")]
    BadValue { entity: String, field: String, reason: String },
    #[error("invalid op: {0}")]
    InvalidOp(String),
    #[error("transport: {0}")]
    Transport(String),
}

pub type Result<T> = std::result::Result<T, CoreError>;
