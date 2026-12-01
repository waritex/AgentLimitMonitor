use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use rusqlite::{Connection, OpenFlags};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub enum ProtoVal {
    Varint(u64),
    Bits64,
    Bytes(Vec<u8>, Option<Vec<ProtoField>>),
    Float32(f32),
}

#[derive(Debug, Clone)]
pub struct ProtoField {
    pub field_num: u32,
    pub val: ProtoVal,
}

#[derive(Debug, Clone)]
pub struct AgyModelQuota {
    pub name: String,
    pub remaining_fraction: f64,
    pub used_percent: i64,
    pub remaining_percent: i64,
    pub reset_timestamp: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct AgyStateQuota {
    pub tier: String,
    pub models: Vec<AgyModelQuota>,
}

struct TempDbGuard {
    files: Vec<PathBuf>,
}

impl Drop for TempDbGuard {
    fn drop(&mut self) {
        for f in &self.files {
            let _ = fs::remove_file(f);
        }
    }
}

pub fn parse_proto(buf: &[u8], depth: u8) -> Vec<ProtoField> {
    let mut i = 0usize;
    let mut res = Vec::new();

    while i < buf.len() {
        let mut shift = 0u32;
        let mut tag: u64 = 0;
        loop {
            if i >= buf.len() {
                return res;
            }
            let b = buf[i];
            i += 1;
            tag |= ((b & 0x7f) as u64) << shift;
            if (b & 0x80) == 0 {
                break;
            }
            shift += 7;
            if shift >= 64 {
                return res;
            }
        }

        let field_num = (tag >> 3) as u32;
        let wire_type = (tag & 7) as u8;

        match wire_type {
            0 => {
                let mut val: u64 = 0;
                let mut v_shift = 0u32;
                while i < buf.len() {
                    let b = buf[i];
                    i += 1;
                    val |= ((b & 0x7f) as u64) << v_shift;
                    if (b & 0x80) == 0 {
                        break;
                    }
                    v_shift += 7;
                    if v_shift >= 64 {
                        break;
                    }
                }
                res.push(ProtoField {
                    field_num,
                    val: ProtoVal::Varint(val),
                });
            }
            1 => {
                let end = (i + 8).min(buf.len());
                i = end;
                res.push(ProtoField {
                    field_num,
                    val: ProtoVal::Bits64,
                });
            }
            2 => {
                let mut len: usize = 0;
                let mut l_shift = 0u32;
                while i < buf.len() {
                    let b = buf[i];
                    i += 1;
                    len |= ((b & 0x7f) as usize) << l_shift;
                    if (b & 0x80) == 0 {
                        break;
                    }
                    l_shift += 7;
                    if l_shift >= 32 {
                        return res;
                    }
                }
                let end = i.saturating_add(len).min(buf.len());
                let slice = buf[i..end].to_vec();
                i = end;
                let sub = if depth < 4 && slice.len() > 2 {
                    Some(parse_proto(&slice, depth + 1))
                } else {
                    None
                };
                res.push(ProtoField {
                    field_num,
                    val: ProtoVal::Bytes(slice, sub),
                });
            }
            5 => {
                let f = if i + 4 <= buf.len() {
                    f32::from_le_bytes([buf[i], buf[i + 1], buf[i + 2], buf[i + 3]])
                } else {
                    0.0
                };
                i = (i + 4).min(buf.len());
                res.push(ProtoField {
                    field_num,
                    val: ProtoVal::Float32(f),
                });
            }
            _ => break,
        }
    }

    res
}

fn is_b64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'='
}

pub fn read_agy_state_quota(vscdb_path: Option<&Path>) -> Result<Option<AgyStateQuota>, String> {
    let default_path = crate::paths::get_antigravity_vscdb_path();
    let target = vscdb_path.unwrap_or(&default_path);
    if !target.exists() {
        return Ok(None);
    }

    let unique = format!(
        "alm_vscdb_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let tmp_db = env::temp_dir().join(format!("{unique}.vscdb"));
    let mut guard = TempDbGuard {
        files: vec![tmp_db.clone()],
    };

    fs::copy(target, &tmp_db).map_err(|e| format!("Failed to snapshot state.vscdb: {e}"))?;

    for suffix in ["-wal", "-shm"] {
        let src_side = PathBuf::from(format!("{}{}", target.display(), suffix));
        if src_side.exists() {
            let dst_side = PathBuf::from(format!("{}{}", tmp_db.display(), suffix));
            if fs::copy(&src_side, &dst_side).is_ok() {
                guard.files.push(dst_side);
            }
        }
    }

    let conn = Connection::open_with_flags(&tmp_db, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("SQLite open failed: {e}"))?;

    let mut stmt = conn
        .prepare("SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync.userStatus';")
        .map_err(|e| format!("SQLite prepare failed: {e}"))?;

    let row_val: Option<String> = match stmt.query_row([], |row| row.get(0)) {
        Ok(v) => Some(v),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(e) => return Err(format!("SQLite query failed: {e}")),
    };

    let Some(row_str) = row_val else {
        return Ok(None);
    };

    let raw_bytes = STANDARD
        .decode(row_str.trim())
        .map_err(|e| format!("Outer base64 decode failed: {e}"))?;

    let mut target_bin: Option<Vec<u8>> = None;
    let mut start = None;
    for idx in 0..=raw_bytes.len() {
        let valid = idx < raw_bytes.len() && is_b64_char(raw_bytes[idx]);
        if valid && start.is_none() {
            start = Some(idx);
        } else if !valid {
            if let Some(s) = start.take() {
                if idx - s >= 40 {
                    if let Ok(chunk_str) = std::str::from_utf8(&raw_bytes[s..idx]) {
                        if let Ok(decoded) = STANDARD.decode(chunk_str) {
                            let latin = decoded.iter().map(|&b| b as char).collect::<String>();
                            if latin.contains("Google AI Pro") || latin.contains("g1-pro-tier") {
                                target_bin = Some(decoded);
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    let Some(bin) = target_bin else {
        return Ok(None);
    };

    let parsed = parse_proto(&bin, 0);
    let mut tier = "Google AI Pro".to_string();
    let mut models = Vec::new();

    for item in parsed {
        if item.field_num == 36 {
            if let ProtoVal::Bytes(_, Some(sub)) = item.val {
                for sf in sub {
                    if sf.field_num == 2 {
                        if let ProtoVal::Bytes(b, _) = sf.val {
                            if let Ok(t) = String::from_utf8(b) {
                                if !t.is_empty() {
                                    tier = t;
                                }
                            }
                        }
                    }
                }
            }
        } else if item.field_num == 33 {
            if let ProtoVal::Bytes(_, Some(sub)) = item.val {
                for s in sub {
                    if s.field_num == 1 {
                        if let ProtoVal::Bytes(_, Some(m_fields)) = s.val {
                            let mut m_name = String::new();
                            let mut m_frac: f64 = 1.0;
                            let mut m_reset: Option<i64> = None;

                            for mf in m_fields {
                                if mf.field_num == 1 {
                                    if let ProtoVal::Bytes(b, _) = mf.val {
                                        if let Ok(n) = String::from_utf8(b) {
                                            m_name = n;
                                        }
                                    }
                                } else if mf.field_num == 15 {
                                    if let ProtoVal::Bytes(_, Some(q_fields)) = mf.val {
                                        for qf in q_fields {
                                            if qf.field_num == 1 {
                                                if let ProtoVal::Float32(f) = qf.val {
                                                    m_frac = f as f64;
                                                }
                                            } else if qf.field_num == 2 {
                                                if let ProtoVal::Bytes(_, Some(t_fields)) = qf.val {
                                                    for tf in t_fields {
                                                        if tf.field_num == 1 {
                                                            if let ProtoVal::Varint(v) = tf.val {
                                                                m_reset = Some(v as i64);
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if !m_name.is_empty() && m_name.to_lowercase().contains("gemini") {
                                let used = ((1.0 - m_frac) * 100.0).round().clamp(0.0, 100.0) as i64;
                                let rem = (m_frac * 100.0).round().clamp(0.0, 100.0) as i64;
                                models.push(AgyModelQuota {
                                    name: m_name,
                                    remaining_fraction: m_frac,
                                    used_percent: used,
                                    remaining_percent: rem,
                                    reset_timestamp: m_reset,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(Some(AgyStateQuota { tier, models }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_missing_vscdb_returns_none() {
        let p = env::temp_dir().join("nonexistent-state-rust.vscdb");
        let res = read_agy_state_quota(Some(&p)).unwrap();
        assert!(res.is_none());
    }

    fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
        loop {
            let mut b = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                b |= 0x80;
            }
            out.push(b);
            if v == 0 {
                break;
            }
        }
    }

    fn encode_bytes_field(field_num: u32, data: &[u8], out: &mut Vec<u8>) {
        encode_varint(((field_num as u64) << 3) | 2, out);
        encode_varint(data.len() as u64, out);
        out.extend_from_slice(data);
    }

    #[test]
    fn test_sqlite_and_protobuf_decode() {
        let tmp = env::temp_dir().join(format!("alm-vscdb-test-{}.vscdb", std::process::id()));
        let _ = fs::remove_file(&tmp);
        let conn = Connection::open(&tmp).unwrap();
        conn.execute("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);", [])
            .unwrap();

        // Build inner protobuf matching fields 36 (tier) & 33 (gemini model)
        let mut tier_sub = Vec::new();
        encode_bytes_field(2, b"Google AI Pro", &mut tier_sub);

        let mut reset_sub = Vec::new();
        encode_varint((1 << 3) | 0, &mut reset_sub);
        encode_varint(1_800_000_000, &mut reset_sub);

        let mut quota_sub = Vec::new();
        encode_varint((1 << 3) | 5, &mut quota_sub);
        quota_sub.extend_from_slice(&0.75f32.to_le_bytes());
        encode_bytes_field(2, &reset_sub, &mut quota_sub);

        let mut model_sub = Vec::new();
        encode_bytes_field(1, b"Gemini 2.5 Pro", &mut model_sub);
        encode_bytes_field(15, &quota_sub, &mut model_sub);

        let mut f33_sub = Vec::new();
        encode_bytes_field(1, &model_sub, &mut f33_sub);

        let mut proto = Vec::new();
        encode_bytes_field(36, &tier_sub, &mut proto);
        encode_bytes_field(33, &f33_sub, &mut proto);

        let inner_b64 = STANDARD.encode(&proto);
        let outer_b64 = STANDARD.encode(inner_b64.as_bytes());

        conn.execute(
            "INSERT INTO ItemTable (key, value) VALUES (?1, ?2);",
            ["antigravityUnifiedStateSync.userStatus", &outer_b64],
        )
        .unwrap();
        drop(conn);

        let res = read_agy_state_quota(Some(&tmp)).unwrap().unwrap();
        assert_eq!(res.tier, "Google AI Pro");
        assert_eq!(res.models.len(), 1);
        assert_eq!(res.models[0].name, "Gemini 2.5 Pro");
        assert_eq!(res.models[0].remaining_percent, 75);
        assert_eq!(res.models[0].used_percent, 25);
        assert_eq!(res.models[0].reset_timestamp, Some(1_800_000_000));

        let _ = fs::remove_file(&tmp);
    }
}
